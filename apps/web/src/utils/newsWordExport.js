import { getToken, assertCurrentSession, sessionHeaders, tabWorkspaceHeaders } from '../services/sessionToken.js';
import { requestDeadline } from '../services/requestDeadline';
import { parseRecordId } from './recordId.js';
import { hasAsciiControl } from './asciiControl';
import { downloadBlob } from './downloadBlob.js';
import { readImageFile } from './imageFile.js';
import { parseNewsMarkdown } from './newsMarkdown.js';
// src/utils/newsWordExport.js
// 「AI 创作矩阵」把渠道生成结果（title/subtitle/markdown）导出为 Word (.docx) 的独立工具模块。
//
// WebP 和 AVIF 等可解码素材转为 PNG。取图失败时保留图题，并向调用方报告缺图数量。

import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ExternalHyperlink,
  LevelFormat,
  ImageRun,
  HeadingLevel,
  AlignmentType,
  LineRuleType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  WidthType,
} from 'docx';

// ---------- 中文印刷字号 → docx half-point 换算（docx size 单位是半磅） ----------
const pt = (p) => Math.round(p * 2);

const FONT_HEI = '黑体'; // 标题
const FONT_SONG = '宋体'; // 正文 / 图说 / 署名

const SIZE_TITLE = pt(22); // 二号
const SIZE_SUBTITLE = pt(15); // 小三——契约未指定副标题字号，取标题与正文之间的层级
const SIZE_BODY = pt(12); // 小四
const SIZE_CAPTION = pt(9); // 小五

const ORDERED_LIST_FORMATS = new Map([
  ['a', LevelFormat.LOWER_LETTER],
  ['A', LevelFormat.UPPER_LETTER],
  ['i', LevelFormat.LOWER_ROMAN],
  ['I', LevelFormat.UPPER_ROMAN],
]);

const GRAY = '808080';

// docx ImageRun 的 transformation.width/height 单位是像素（内部按 9525 EMU/px 换算，对应
// 96dpi），所以把契约里的“宽度 ≤550pt”换算成像素上限再传给 docx。
const PX_PER_PT = 96 / 72;
const MAX_IMAGE_WIDTH_PX = Math.round(550 * PX_PER_PT);
const PAGE_CONTENT_WIDTH = 11906 - 2 * 1440; // docx 默认 A4 页面，单位为 twip
const CELL_PADDING = 120;
const PHOTO_SOURCE_BATCH = 30;
const PHOTO_SOURCE_ERRORS = new Set(['PHOTO_NOT_FOUND', 'PHOTO_ORIGINAL_UNAVAILABLE', 'PHOTOS_ONLY']);
const ORIGINAL_FETCH = { mode: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' };

// ============================================================
// 1. 纯解析逻辑：markdown → blocks（DOM 无关，selfcheck 直接验证）
// ============================================================

/**
 * 把 AI 生成的 markdown 逐行解析成结构化 block 数组。只覆盖契约要求的四种形态，
 * 不支持内联加粗/链接等语法（避免引入重型解析器）；整行被 * 或 ** 包裹的强调文本
 * （常见于历史逻辑追加的 *摄影：xxx* 行）会被去除包裹符号后当普通段落处理，
 * 避免星号原样出现在 Word 正文里。
 * @param {string} markdown
 * @returns {Array<
 *   {type:'heading', level:number, text:string} |
 *   {type:'image', alt:string, photoId:string|null, url:string|null} |
 *   {type:'listItem', text:string} |
 *   {type:'paragraph', text:string}
 * >}
 */
function parseMarkdownBlocks(markdown) {
  const text = String(markdown == null ? '' : markdown);
  const lines = text.split(/\r\n|\r|\n/);
  const blocks = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue; // 空行只作分隔，不产生独立 block

    const headingMatch = line.match(/^(#{1,3})\s+(.*)$/);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, text: headingMatch[2].trim() });
      continue;
    }

    // 图片占位符协议：![alt](PHOTO:id) 未注入态 / ![alt](http...) 已被前端注入真实 URL 的形态都要兼容
    const imageMatch = line.match(/^!\[([^\]]*)\]\(([^)]+)\)(.*)$/);
    if (imageMatch) {
      const alt = imageMatch[1].trim();
      const src = imageMatch[2].trim();
      const trailing = imageMatch[3].trim();
      if (src.startsWith('PHOTO:')) {
        blocks.push({ type: 'image', alt, photoId: src.slice('PHOTO:'.length).trim(), url: null });
      } else {
        blocks.push({ type: 'image', alt, photoId: null, url: src });
      }
      if (trailing) blocks.push({ type: 'paragraph', text: trailing });
      continue;
    }

    const listMatch = line.match(/^-\s+(.*)$/);
    if (listMatch) {
      blocks.push({ type: 'listItem', text: listMatch[1].trim() });
      continue;
    }

    const emphasisMatch = line.match(/^\*{1,2}(.+?)\*{1,2}$/);
    blocks.push({ type: 'paragraph', text: emphasisMatch ? emphasisMatch[1].trim() : line });
  }

  return blocks;
}

function wordLink(href) {
  if (!href?.trim()) return undefined;
  try {
    const url = new URL(href, typeof window === 'undefined' ? undefined : window.location.href);
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Read the prepared article in publication order, including inline images and imported figures.
function articleWordBlocks(html) {
  const root = new DOMParser().parseFromString(html, 'text/html').body;
  const numbering = [];
  return { blocks: readWordBlocks(root, numbering), numbering };
}

function readWordBlocks(root, numbering, inheritedLink, inCell = false) {
  const blocks = [];
  const paragraph = { type: 'paragraph' };
  let pending = [];

  function flush(style, includeMarker = false) {
    const runs = pending;
    pending = [];
    while (runs.length && !runs[0].lineBreak && !runs[0].text.trim()) runs.shift();
    while (runs.length && !runs.at(-1).lineBreak && !runs.at(-1).text.trim()) runs.pop();
    if (runs[0]?.text) runs[0].text = runs[0].text.trimStart();
    if (runs.at(-1)?.text) runs.at(-1).text = runs.at(-1).text.trimEnd();
    const { item, ...blockStyle } = style;
    if (!runs.length && !(includeMarker && item && !item.emitted)) return;
    const reference = item && !item.emitted ? item.reference : undefined;
    blocks.push({ ...blockStyle, runs, reference, indent: item?.indent });
    if (item) item.emitted = true;
  }

  function visit(node, style, list, href) {
    if (node.nodeType === 3) {
      const text = node.textContent;
      if (pending.length && !pending.at(-1).lineBreak && pending.at(-1).href === href) pending.at(-1).text += text;
      else pending.push({ text, href });
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (['SCRIPT', 'STYLE', 'TEMPLATE'].includes(tag)) return;
    if (tag === 'A') {
      const target = wordLink(node.getAttribute('href'));
      for (const child of node.childNodes) visit(child, style, list, target);
      return;
    }
    if (tag === 'OL' || tag === 'UL') {
      flush(style, true);
      const ordered = tag === 'OL';
      const reversed = ordered && node.reversed;
      let next = ordered ? node.start : 1;
      if (reversed && !node.hasAttribute('start')) {
        next = Array.from(node.children).filter(child => child.tagName === 'LI').length;
      }
      const format = ordered ? ORDERED_LIST_FORMATS.get(node.getAttribute('type')) ?? LevelFormat.DECIMAL : LevelFormat.BULLET;
      const nested = { ordered, reversed, format, next, indent: (list?.indent || 0) + 480 };
      for (const child of node.children) visit(child, paragraph, nested, href);
      return;
    }
    if (tag === 'LI' && list) {
      const value = list.ordered && node.hasAttribute('value') ? node.value : list.next;
      if (!list.reference || value !== list.next || list.reversed) {
        list.reference = `article-list-${numbering.length}`;
        numbering.push({ reference: list.reference, levels: [{
          level: 0, start: value, format: list.format,
          text: list.ordered ? '%1.' : '•', alignment: AlignmentType.LEFT,
          style: { paragraph: { indent: { left: list.indent, hanging: 240 } } },
        }] });
      }
      list.next = value + (list.reversed ? -1 : 1);
      const itemStyle = { type: 'listItem', item: { reference: list.reference, indent: list.indent } };
      for (const child of node.childNodes) visit(child, itemStyle, list, href);
      flush(itemStyle, true);
      return;
    }
    if (tag === 'TABLE') {
      flush(style, true);
      if (node.caption) blocks.push(...readWordBlocks(node.caption, numbering, href, inCell));
      const table = readWordTable(node, numbering, href);
      if (table.columnCount) blocks.push(table);
      return;
    }
    if (tag === 'IMG') {
      flush(style, true);
      const figure = node.closest('figure');
      const caption = figure?.querySelectorAll('img').length === 1 && figure.querySelector(':scope > figcaption');
      const src = node.getAttribute('src') || '';
      const photoId = /^PHOTO:(.+)$/i.exec(src)?.[1] ?? null;
      const address = photoAddress(src);
      const placementId = address && photoPlacementId(address);
      // Imported placements carry their own description as the figure caption.
      // The article preview can replace the img alt with one gallery-wide value.
      const label = caption?.textContent;
      const alt = placementId && label ? label : node.getAttribute('alt') || '';
      blocks.push({ type: 'image', alt, caption: figure ? label || '' : undefined,
        photoId, url: photoId ? null : src || null });
      return;
    }
    if (tag === 'FIGCAPTION' && node.parentElement?.querySelectorAll('img').length === 1) return;
    if (tag === 'BR') {
      if (inCell) pending.push({ lineBreak: true });
      else flush(style);
      return;
    }
    if (tag === 'PRE') {
      flush(style, true);
      for (const text of node.textContent.trimEnd().split('\n')) blocks.push({ type: 'paragraph', text });
      return;
    }
    const isBlock = /^(?:H[1-6]|P|DIV|SECTION|BLOCKQUOTE|FIGURE|FIGCAPTION)$/.test(tag);
    if (isBlock) flush(style);
    const blockStyle = /^H[1-6]$/.test(tag) && !style.item ? { type: 'heading', level: Number(tag[1]) } : style;
    for (const child of node.childNodes) visit(child, blockStyle, list, href);
    if (isBlock) flush(blockStyle);
  }

  for (const child of root.childNodes) visit(child, paragraph, undefined, inheritedLink);
  flush(paragraph);
  return blocks;
}

function readWordTable(table, numbering, href) {
  const occupiedUntil = [];
  let columnCount = 0;
  let leadingHeader = true;
  const rows = Array.from(table.rows, (row, rowIndex) => {
    const header = row.parentElement.tagName === 'THEAD'
      || (row.cells.length > 0 && Array.from(row.cells).every(cell => cell.tagName === 'TH'));
    leadingHeader &&= header;
    const sectionRows = row.parentElement.rows;
    const rowsLeft = sectionRows.length - (rowIndex - sectionRows[0].rowIndex);
    let column = 0;
    const cells = Array.from(row.cells, cell => {
      while (occupiedUntil[column] > rowIndex) column++;
      const columnSpan = cell.colSpan;
      const rowSpan = Math.min(cell.rowSpan || rowsLeft, rowsLeft);
      if (rowSpan > 1) {
        for (let index = column; index < column + columnSpan; index++) occupiedUntil[index] = rowIndex + rowSpan;
      }
      const align = (cell.style.textAlign || cell.getAttribute('align') || '').toLowerCase();
      const result = {
        column, columnSpan, rowSpan, header: cell.tagName === 'TH',
        alignment: ['left', 'center', 'right'].includes(align) ? align : undefined,
        blocks: readWordBlocks(cell, numbering, href, true),
      };
      column += columnSpan;
      return result;
    });
    columnCount = Math.max(columnCount, column);
    return { cells, header: leadingHeader };
  });
  return { type: 'table', rows, columnCount };
}

// ============================================================
// 2. 浏览器专属：图片抓取 / 尺寸测量 / 触发下载（依赖 fetch/Image/document）
// ============================================================

function photoAddress(value) {
  if (typeof value !== 'string' || !value || hasAsciiControl(value) || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value, window.location.origin);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function photoPlacementId(url) {
  const ids = new URLSearchParams(url.hash.slice(1)).getAll('mamage-photo');
  return ids.length === 1 ? parseRecordId(ids[0]) : null;
}

function isManagedOriginal(url) {
  return url?.origin === window.location.origin && url.pathname.startsWith('/api/image/')
    && url.pathname !== '/api/image/' && url.searchParams.getAll('ma').length === 1 && Boolean(url.searchParams.get('ma'));
}

function refreshPhotoId(block, photosMap) {
  const source = resolveImageSource(block, photosMap);
  const address = photoAddress(source);
  // An explicit PHOTO token can be resolved even when the legacy caller has no URL.
  if (block.photoId && (!source || isManagedOriginal(address))) return parseRecordId(block.photoId);
  return isManagedOriginal(address) ? photoPlacementId(address) : null;
}

function galleryIds(blocks, photosMap) {
  const ids = new Set();
  function visit(items) {
    for (const block of items) {
      if (block.type === 'table') {
        for (const row of block.rows) for (const cell of row.cells) visit(cell.blocks);
      } else if (block.type === 'image') {
        const id = refreshPhotoId(block, photosMap);
        if (id) ids.add(id);
      }
    }
  }
  visit(blocks);
  return [...ids];
}

async function loadOriginals(ids, session, checkScope) {
  const sources = new Map();
  if (!session) return sources;
  const headers = sessionHeaders(session, { 'Content-Type': 'application/json' });
  async function readBatch(batch) {
    checkScope();
    const deadline = requestDeadline(undefined, 10000);
    let result, ok;
    try {
      const response = await fetch('/api/photos/delivery-sources', {
        ...ORIGINAL_FETCH, method: 'POST', credentials: 'same-origin', headers,
        signal: deadline.signal, body: JSON.stringify({ photoIds: batch }),
      });
      ok = response.ok;
      result = await response.json();
    } catch { /* Unavailable photos retain their text placeholders. */ }
    finally { deadline.close(); }
    checkScope();
    if (!ok) {
      // The original manifest is all-or-nothing. Isolate unavailable IDs
      // without replaying a failed workspace/session request.
      if (batch.length > 1 && PHOTO_SOURCE_ERRORS.has(result?.error)) {
        const middle = Math.ceil(batch.length / 2);
        await readBatch(batch.slice(0, middle));
        await readBatch(batch.slice(middle));
      }
      return;
    }
    if (!Array.isArray(result?.items) || result.items.length !== batch.length ||
      result.items.some((item, index) => parseRecordId(item?.id) !== batch[index])) return;
    for (const item of result.items) {
      const url = photoAddress(item?.url);
      if (isManagedOriginal(url) && !url.hash && url.searchParams.getAll('original').length === 1 &&
        url.searchParams.get('original') === '1') sources.set(parseRecordId(item.id), url.pathname + url.search);
    }
  }
  for (let start = 0; start < ids.length; start += PHOTO_SOURCE_BATCH) {
    await readBatch(ids.slice(start, start + PHOTO_SOURCE_BATCH));
  }
  return sources;
}

async function fetchDocxImage(url, original) {
  const { blob, format } = await readImageFile(url, original ? { ...ORIGINAL_FETCH, credentials: 'omit' } : {});
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const width = image.naturalWidth, height = image.naturalHeight;
    if (['jpg', 'png', 'gif', 'bmp'].includes(format)) {
      return { type: format, data: await blob.arrayBuffer(), width, height };
    }
    // Preserve transparency in formats that Word cannot embed directly.
    const scale = Math.min(1, 2048 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    try {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('无法转换配图');
      return { type: 'png', data: await png.arrayBuffer(), width: canvas.width, height: canvas.height };
    } finally { canvas.width = canvas.height = 0; }
  } finally { URL.revokeObjectURL(objectUrl); }
}

function scaleToMaxWidth(width, height, maxWidth) {
  if (!width || !height) return { width: maxWidth, height: Math.round(maxWidth * 0.6) };
  if (width <= maxWidth) return { width, height };
  const ratio = maxWidth / width;
  return { width: maxWidth, height: Math.max(1, Math.round(height * ratio)) };
}

function resolveImageSource(block, photosMap) {
  if (block.url) return block.url; // 前端已注入真实 URL 的形态优先
  if (block.photoId != null && photosMap && Object.prototype.hasOwnProperty.call(photosMap, block.photoId)) {
    return photosMap[block.photoId];
  }
  return null;
}


function sanitizeFileName(name) {
  const cleaned = String(name || '未命名文档')
    .replace(/[\\/:*?"<>|\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '未命名文档').slice(0, 80);
}

// ============================================================
// 3. docx 段落构建
// ============================================================

function wordRuns(block, style) {
  return (block.runs || [{ text: block.text }]).map(({ text, href, lineBreak }) => {
    if (lineBreak) return new TextRun({ break: 1, ...style });
    if (!href) return new TextRun({ text, ...style });
    return new ExternalHyperlink({ link: href, children: [new TextRun({ text, ...style, style: 'Hyperlink' })] });
  });
}

function headingParagraph(block, { alignment } = {}) {
  const levelMap = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 };
  const sizeMap = { 1: pt(18), 2: pt(16), 3: pt(14) };
  return new Paragraph({
    heading: levelMap[block.level] || HeadingLevel.HEADING_3,
    alignment,
    spacing: { before: 240, after: 120 },
    children: wordRuns(block, { bold: true, font: FONT_HEI, size: sizeMap[block.level] || pt(14) }),
  });
}

function bodyParagraph(block, { alignment, header, inCell } = {}) {
  return new Paragraph({
    alignment,
    spacing: { line: 360, lineRule: LineRuleType.AUTO, after: inCell || block.type === 'listItem' ? 60 : 120 },
    numbering: block.reference ? { reference: block.reference, level: 0 } : undefined,
    indent: !block.reference && block.indent ? { left: block.indent } : undefined,
    children: wordRuns(block, { font: FONT_SONG, size: SIZE_BODY, bold: header }),
  });
}

function captionParagraph(text) {
  return new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { after: 200 },
    children: [new TextRun({ text, font: FONT_SONG, size: SIZE_CAPTION, color: GRAY })],
  });
}

async function buildImageParagraphs(block, { photosMap, captions, onImageUnavailable, originals, images }, maxWidth = MAX_IMAGE_WIDTH_PX) {
  const id = refreshPhotoId(block, photosMap);
  const src = id ? originals.get(id) : resolveImageSource(block, photosMap);
  const captionText = (block.photoId != null && captions && captions[block.photoId]) || (block.caption ?? block.alt ?? '');

  try {
    if (!src) throw new Error('找不到对应配图');
    if (!images.has(src)) images.set(src, fetchDocxImage(src, Boolean(id)));
    const img = await images.get(src);
    const { width, height } = scaleToMaxWidth(img.width, img.height, maxWidth);
    const imageParagraph = new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 60 },
      children: [new ImageRun({ type: img.type, data: img.data, transformation: { width, height },
        ...(block.alt ? { altText: { name: '配图', description: block.alt } } : {}) })],
    });
    const paragraphs = [imageParagraph];
    if (captionText) paragraphs.push(captionParagraph(captionText));
    return paragraphs;
  } catch {
    onImageUnavailable?.();
    return [bodyParagraph({ text: '【配图待补：' + (captionText || block.photoId || '未命名') + '】' })];
  }
}

async function buildWordChildren(blocks, options, cell) {
  const children = [];
  for (const block of blocks) {
    if (block.type === 'table') {
      children.push(await buildWordTable(block, options, cell?.contentWidth || PAGE_CONTENT_WIDTH));
    } else if (block.type === 'heading') {
      children.push(headingParagraph(block, cell));
    } else if (block.type === 'image') {
      options.checkScope();
      const maxWidth = cell && Math.max(1, Math.floor(cell.contentWidth * PX_PER_PT / 20));
      children.push(...await buildImageParagraphs(block, options, maxWidth));
    } else {
      children.push(bodyParagraph(block, cell));
    }
  }
  return children;
}

async function buildWordTable(block, options, width) {
  const columnWidths = Array.from({ length: block.columnCount }, (_, index) =>
    Math.round(width * (index + 1) / block.columnCount) - Math.round(width * index / block.columnCount));
  const rows = [];
  for (const row of block.rows) {
    const cells = [];
    for (const cell of row.cells) {
      const cellWidth = columnWidths.slice(cell.column, cell.column + cell.columnSpan).reduce((total, value) => total + value, 0);
      const contentWidth = Math.max(1, cellWidth - 2 * CELL_PADDING);
      const alignment = cell.alignment || (cell.header ? AlignmentType.CENTER : undefined);
      const children = await buildWordChildren(cell.blocks, options, { contentWidth, alignment, header: cell.header, inCell: true });
      cells.push(new TableCell({
        children,
        width: { size: cellWidth, type: WidthType.DXA },
        columnSpan: cell.columnSpan > 1 ? cell.columnSpan : undefined,
        rowSpan: cell.rowSpan > 1 ? cell.rowSpan : undefined,
      }));
    }
    rows.push(new TableRow({ children: cells, tableHeader: row.header || undefined }));
  }
  return new Table({
    rows, columnWidths, width: { size: width, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    margins: { top: 80, bottom: 80, left: CELL_PADDING, right: CELL_PADDING },
  });
}

// ============================================================
// 4. 对外主入口
// ============================================================

/**
 * 把渠道生成结果导出为 .docx 并触发浏览器下载。
 * @param {object} params
 * @param {string} params.title 标题（黑体加粗二号居中）
 * @param {string} [params.subtitle] 副标题（居中灰）
 * @param {string} [params.html] 与页面预览一致的已清洗正文
 * @param {string} [params.markdown] 旧版调用方提交的正文 Markdown
 * @param {Record<string,string>} [params.photosMap] 图片 id → 可访问 URL，用于解析未被前端预先注入的 PHOTO:id 占位符
 * @param {Record<string,string>} [params.captions] 图片 id → 图说文案，缺省则用 markdown 里的 alt
 * @param {string} [params.photographerLine] 文末摄影师署名整行文案（右对齐）
 * @param {Function} [params.onImageUnavailable] 某张配图只能保留文字占位时调用
 * @returns {Promise<Blob>} 已交给浏览器下载的 Word 文档
 */
async function exportNewsDocx({ title, subtitle, html, markdown, photosMap = {}, captions = {}, photographerLine, onImageUnavailable } = {}) {
  if (typeof html !== 'string' && typeof markdown !== 'string') {
    throw new Error('缺少可导出的正文');
  }

  const session = getToken();
  const workspace = tabWorkspaceHeaders(session);
  const checkScope = () => {
    assertCurrentSession(session);
    if (workspace !== tabWorkspaceHeaders(session)) throw new Error('工作空间已切换，请重新导出');
  };
  const { blocks, numbering } = articleWordBlocks(typeof html === 'string' ? html : parseNewsMarkdown(markdown));
  const originals = await loadOriginals(galleryIds(blocks, photosMap), session, checkScope);
  const children = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
      spacing: { after: 120 },
      children: [new TextRun({ text: title || '未命名文档', bold: true, font: FONT_HEI, size: SIZE_TITLE })],
    }),
  ];

  if (subtitle) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 240 },
        children: [new TextRun({ text: subtitle, font: FONT_SONG, size: SIZE_SUBTITLE, color: GRAY })],
      }),
    );
  }

  children.push(...await buildWordChildren(blocks, { photosMap, captions, onImageUnavailable, originals, images: new Map(), checkScope }));

  if (photographerLine) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        spacing: { before: 240 },
        children: [new TextRun({ text: photographerLine, font: FONT_SONG, size: SIZE_BODY })],
      }),
    );
  }

  const doc = new Document({
    // Use the semantic Title style without its default 28 pt size on the paragraph mark.
    styles: { default: { title: { run: {} } } },
    numbering: { config: numbering },
    sections: [{ children }],
  });
  const blob = await Packer.toBlob(doc);
  checkScope();
  downloadBlob(blob, `${sanitizeFileName(title)}.docx`);
  return blob;
}

export { exportNewsDocx, parseMarkdownBlocks };
