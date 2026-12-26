import JSZip from 'jszip';
import { marked } from 'marked';
import { hasAsciiControl } from './asciiControl';
import { parseRecordId } from './recordId';
import { extractWordImages, WORD_IMAGE_LIMIT, wordImagePart } from './wordEmbeddedImages';

const TEXT_LIMIT = 512 * 1024;
const ZIP_LIMIT = 24 * 1024 * 1024;
const XML_LIMIT = 2 * 1024 * 1024;
const OUTPUT_LIMIT = 1024 * 1024;
const ZIP_ENTRIES_LIMIT = 2048;
const ZIP_EXPANDED_LIMIT = 128 * 1024 * 1024;
const TREE_DEPTH_LIMIT = 96;
const TREE_NODES_LIMIT = 60000;

const WORD_NS = ['http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main'];
const REL_NS = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAWING_NS = ['http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'];
const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const VML_NS = 'urn:schemas-microsoft-com:vml';
const OFFICE_NS = 'urn:schemas-microsoft-com:office:office';
const wordImageRenderers = new WeakMap();

// NUL is forbidden in XML text, so an imported document cannot forge these slots.
const WORD_IMAGE_SLOT = /\0(\d+)\0/g;
function photoMarkdown(id, altText) {
  const label = altText.replace(/&/g, '&amp;').replace(/[\\[\]]/g, '\\$&');
  return `![${label}](PHOTO:${id})`;
}
const relAttr = (node, attr) => REL_NS.map(ns => node.getAttributeNS(ns, attr)).find(Boolean);

const invalidWord = () => new Error('Word 文件损坏或格式不受支持');
const tooLarge = () => new Error('稿件过大或结构过于复杂');
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const isWord = (node, name) => node?.localName === name && WORD_NS.includes(node.namespaceURI);
const wordChild = (node, name) => Array.from(node?.children || []).find(child => isWord(child, name));
const wordAttr = (node, name = 'val') => node?.getAttributeNS(node.namespaceURI, name) || '';
const wordNumber = (node, name) => {
  const value = wordAttr(node, name);
  return /^-?\d{1,9}$/.test(value) ? Number(value) : undefined;
};

function escapeMarkdown(text) {
  return text.replace(/[\\`*_[\]<>~|!]/g, '\\$&')
    .replace(/^(\s*)([#+>-])/gm, '$1\\$2')
    .replace(/^(\s*\d+)([.)])(?=\s)/gm, '$1\\$2');
}

function safeTarget(value) {
  const url = value.trim();
  if (!url || hasAsciiControl(url) || /[\u007f<>\\]/.test(url)) return '';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
  if (scheme && !['http', 'https', 'mailto', 'tel'].includes(scheme)) return '';
  return url.replace(/ /g, '%20');
}

function markdownLink(label, url) {
  const target = safeTarget(url);
  return target && label ? `[${label}](<${target}>)` : label;
}

function checkTree(root) {
  let nodes = 0;
  function visit(node, depth) {
    if (++nodes > TREE_NODES_LIMIT || depth > TREE_DEPTH_LIMIT) throw tooLarge();
    for (const child of node.childNodes) visit(child, depth + 1);
  }
  visit(root, 0);
}

// Validate the directory before JSZip allocates entry objects. Collect media sizes only on opt-in.
function checkZip(buffer, mediaSizes) {
  const view = new DataView(buffer);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  const minimum = Math.max(0, buffer.byteLength - 22 - 65535);
  let end = buffer.byteLength - 4;
  while (end >= minimum && u32(end) !== 0x06054b50) end--;
  // JSZip reads the last signature as well, including any inside the comment.
  if (end < minimum || end + 22 > buffer.byteLength || end + 22 + u16(end + 20) !== buffer.byteLength
    || u16(end + 4) || u16(end + 6)) throw invalidWord();
  const count = u16(end + 10);
  if (count > ZIP_ENTRIES_LIMIT) throw tooLarge();
  const start = u32(end + 16);
  if (!count || count !== u16(end + 8) || start + u32(end + 12) !== end) throw invalidWord();
  let cursor = start;
  let expanded = 0;
  const filenameDecoder = mediaSizes ? new TextDecoder() : null;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) throw invalidWord();
    const flags = u16(cursor + 8);
    const offset = u32(cursor + 42);
    const compressed = u32(cursor + 20);
    if (flags & 1 || u16(cursor + 34) || offset + 30 > start || u32(offset) !== 0x04034b50
      || offset + 30 + u16(offset + 26) + u16(offset + 28) + compressed > start) throw invalidWord();
    const size = u32(cursor + 24);
    expanded += size;
    if (expanded > ZIP_EXPANDED_LIMIT) throw tooLarge();
    const nameStart = cursor + 46;
    const nameLength = u16(cursor + 28);
    cursor = nameStart + nameLength + u16(cursor + 30) + u16(cursor + 32);
    if (cursor > end) throw invalidWord();
    if (mediaSizes) {
      // OPC part names use UTF-8. Ignore unsupported names while keeping the text import available.
      const name = filenameDecoder.decode(new Uint8Array(buffer, nameStart, nameLength));
      if (name.startsWith('word/media/')) mediaSizes.set(name, mediaSizes.has(name) ? null : size);
    }
  }
  if (cursor !== end) throw invalidWord();
}

async function readXml(zip, path) {
  const entry = zip.file(path);
  if (!entry) return null;
  if (entry.unsafeOriginalName !== path) throw invalidWord();
  const xml = await new Promise((resolve, reject) => {
    const stream = entry.internalStream('uint8array');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks = [];
    let length = 0;
    stream.on('data', chunk => {
      try {
        length += chunk.byteLength;
        if (length > XML_LIMIT) throw tooLarge();
        chunks.push(decoder.decode(chunk, { stream: true }));
      } catch (error) {
        stream.pause();
        reject(error);
      }
    }).on('error', () => reject(invalidWord())).on('end', () => {
      try { resolve(chunks.join('') + decoder.decode()); }
      catch { reject(invalidWord()); }
    }).resume();
  });
  if (/<!\s*(?:doctype|entity)\b/i.test(xml)) throw invalidWord();
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  if (!parsed.documentElement || parsed.getElementsByTagNameNS('*', 'parsererror').length) throw invalidWord();
  checkTree(parsed.documentElement);
  return parsed.documentElement;
}

function paragraphStyles(root) {
  return new Map(Array.from(root?.children || []).filter(node => isWord(node, 'style'))
    .map(node => [wordAttr(node, 'styleId'), node]));
}

function paragraphFormat(paragraph, styles) {
  const properties = wordChild(paragraph, 'pPr');
  const styleId = wordAttr(wordChild(properties, 'pStyle'));
  const inherited = [];
  const visited = new Set();
  let id = styleId;
  let semantic;
  while (id && !visited.has(id)) {
    if (visited.size >= TREE_DEPTH_LIMIT) throw tooLarge();
    visited.add(id);
    const style = styles.get(id);
    const labels = [id, wordAttr(wordChild(style, 'name'))].map(label => label.toLowerCase().replace(/[\s_-]/g, ''));
    if (semantic === undefined) {
      const heading = labels.find(label => /^heading[1-9]$/.test(label));
      if (labels.includes('title')) semantic = 'title';
      else if (heading) semantic = Math.min(Number(heading.at(-1)), 6);
    }
    inherited.push(wordChild(style, 'pPr'));
    id = wordAttr(wordChild(style, 'basedOn'));
  }
  const chain = [properties, ...inherited];
  const outline = chain.map(source => wordNumber(wordChild(source, 'outlineLvl'))).find(value => value !== undefined);
  const numbers = chain.map(source => wordChild(source, 'numPr'));
  return {
    heading: semantic === 'title' ? semantic : outline >= 0 && outline < 9 ? Math.min(outline + 1, 6) : semantic,
    numberId: numbers.map(source => wordAttr(wordChild(source, 'numId'))).find(Boolean),
    level: numbers.map(source => wordNumber(wordChild(source, 'ilvl'))).find(value => value !== undefined) ?? 0,
  };
}

function makeListNumberer(root) {
  const abstracts = new Map();
  const instances = new Map();
  for (const node of root?.children || []) {
    if (isWord(node, 'abstractNum')) {
      abstracts.set(wordAttr(node, 'abstractNumId'), new Map(Array.from(node.children)
        .filter(child => isWord(child, 'lvl')).map(child => [wordNumber(child, 'ilvl'), child])));
    }
    if (isWord(node, 'num')) instances.set(wordAttr(node, 'numId'), {
      abstractId: wordAttr(wordChild(node, 'abstractNumId')),
      overrides: new Map(Array.from(node.children).filter(child => isWord(child, 'lvlOverride'))
        .map(child => [wordNumber(child, 'ilvl'), child])),
      counts: new Map(),
    });
  }

  function formatLevel(instance, depth) {
    const override = instance?.overrides.get(depth);
    const level = wordChild(override, 'lvl') || abstracts.get(instance?.abstractId)?.get(depth);
    return {
      start: wordNumber(wordChild(override, 'startOverride')) ?? wordNumber(wordChild(level, 'start')) ?? 1,
      format: wordAttr(wordChild(level, 'numFmt')) || 'decimal',
      pattern: wordAttr(wordChild(level, 'lvlText')) || `%${depth + 1}.`,
      restart: wordNumber(wordChild(level, 'lvlRestart')) ?? depth,
    };
  }

  return (id, level) => {
    if (!id || id === '0') return '';
    const depth = Math.min(8, Math.max(level, 0));
    const indent = '    '.repeat(depth);
    const instance = instances.get(id);
    const current = formatLevel(instance, depth);
    if (current.format === 'bullet') return indent + '- ';
    if (current.format === 'none') return indent;
    if (!instance) return indent + '1. ';
    for (const child of instance.counts.keys()) {
      const restart = formatLevel(instance, child).restart;
      if (child > depth && restart > 0 && depth < restart) instance.counts.delete(child);
    }
    const count = (instance.counts.get(depth) ?? current.start - 1) + 1;
    instance.counts.set(depth, count);
    if (current.format === 'decimal' && current.pattern === `%${depth + 1}.` && count >= 0) {
      return `${indent}${count}. `;
    }
    const label = current.pattern.replace(/%([1-9])/g, (_, number) => {
      const index = Number(number) - 1;
      const other = formatLevel(instance, index);
      return displayNumber(instance.counts.get(index) ?? other.start, other.format);
    });
    return indent + escapeMarkdown(label) + ' ';
  };
}

function displayNumber(value, format) {
  if (format === 'decimalZero') return String(value).padStart(2, '0');
  if (format === 'decimalFullWidth' || format === 'decimalFullWidth2') {
    return String(value).replace(/\d/g, digit => String.fromCharCode(0xff10 + Number(digit)));
  }
  if (value >= 0 && value < 10000 && /^(?:chineseCounting(?:Thousand)?|taiwaneseCounting(?:Thousand)?)$/.test(format)) {
    const digits = '零一二三四五六七八九';
    const units = ['', '十', '百', '千'];
    let result = '';
    let zero = false;
    for (let place = 3; place >= 0; place--) {
      const digit = Math.floor(value / 10 ** place) % 10;
      if (digit === 0) { zero ||= Boolean(result); continue; }
      if (zero) result += digits[0];
      if (digit !== 1 || place !== 1 || result) result += digits[digit];
      result += units[place];
      zero = false;
    }
    return result || digits[0];
  }
  if (value > 0 && /^(?:lower|upper)Letter$/.test(format)) {
    const letter = String.fromCharCode(97 + (value - 1) % 26).repeat(Math.min(32, Math.ceil(value / 26)));
    return format === 'upperLetter' ? letter.toUpperCase() : letter;
  }
  if (value > 0 && value < 4000 && /^(?:lower|upper)Roman$/.test(format)) {
    let result = '';
    for (const [number, symbol] of [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],
      [50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']]) {
      result += symbol.repeat(Math.floor(value / number));
      value %= number;
    }
    return format === 'lowerRoman' ? result.toLowerCase() : result;
  }
  return String(value);
}

function alternate(node) {
  if (node.namespaceURI !== MC_NS || node.localName !== 'AlternateContent') return node.children;
  return [Array.from(node.children).find(child => child.localName === 'Choice') || node.firstElementChild].filter(Boolean);
}

function wordParagraph(node, links, onImage, inCell = false) {
  const fields = [];
  let text = '';
  let plain = '';
  function append(value, raw = value) {
    const field = fields.at(-1);
    if (field?.reading) return;
    if ((field?.text.length ?? text.length) + value.length > OUTPUT_LIMIT) throw tooLarge();
    if (field) { field.text += value; field.plain += raw; }
    else { text += value; plain += raw; }
  }
  function appendLink(label, target) {
    // Word can put an inline drawing inside the label of a hyperlink.
    const pieces = label.text.split(WORD_IMAGE_SLOT);
    append(pieces.map((piece, i) => i % 2 ? '\0' + piece + '\0' : markdownLink(piece, target)).join(''), label.plain);
  }
  function finishField() {
    const field = fields.pop();
    if (field) appendLink(field, fieldLink(field.instruction));
  }
  function visit(child) {
    if (isWord(child, 'pPr') || isWord(child, 'del') || isWord(child, 'moveFrom')) return;
    if (isWord(child, 't')) return append(escapeMarkdown(child.textContent), child.textContent);
    if (isWord(child, 'tab')) return append('    ', '\t');
    if (isWord(child, 'br') || isWord(child, 'cr')) return append(inCell ? '<br>' : '  \n', '\n');
    if (isWord(child, 'noBreakHyphen')) return append('‑');
    if (isWord(child, 'softHyphen')) return append('\u00ad');
    if ((child.localName === 'blip' && DRAWING_NS.includes(child.namespaceURI))
      || (child.localName === 'imagedata' && child.namespaceURI === VML_NS)) {
      const visible = !fields.at(-1)?.reading;
      const photoId = onImage(child, node, visible);
      if (visible && photoId) append('\0' + photoId + '\0', '');
    }
    if (isWord(child, 'instrText') && fields.at(-1)?.reading) {
      fields.at(-1).instruction += child.textContent;
      return;
    }
    if (isWord(child, 'fldChar')) {
      const type = wordAttr(child, 'fldCharType');
      if (type === 'begin') fields.push({ instruction: '', reading: true, text: '', plain: '' });
      if (type === 'separate' && fields.length) fields.at(-1).reading = false;
      if (type === 'end') finishField();
      return;
    }
    if (isWord(child, 'hyperlink') || isWord(child, 'fldSimple')) {
      const id = relAttr(child, 'id');
      const anchor = wordAttr(child, 'anchor');
      const target = isWord(child, 'fldSimple') ? fieldLink(wordAttr(child, 'instr'))
        : id ? links.get(id) || '' : anchor ? '#' + anchor : '';
      fields.push({ instruction: '', reading: false, text: '', plain: '' });
      for (const nested of alternate(child)) visit(nested);
      const label = fields.pop();
      appendLink(label, target);
      return;
    }
    if (isWord(child, 'p') && child !== node && fields.length === 0 && text && !text.endsWith('\n')) append('  \n', '\n');
    for (const nested of alternate(child)) visit(nested);
  }
  visit(node);
  while (fields.length) finishField();
  return { text: text.trim(), plain: plain.trim() };
}

function fieldLink(instruction) {
  const match = /^\s*HYPERLINK\s+(?:"([^"]+)"|([^\s\\]+)|\\l\s+"([^"]+)")/i.exec(instruction);
  return match?.[3] ? '#' + match[3] : match?.[1] || match?.[2] || '';
}

function isLegacyWordTitle(node) {
  // Older MaMage exports used this exact direct formatting for the first title.
  if (!isWord(node.parentElement, 'body')) return false;
  const properties = wordChild(node, 'pPr');
  if (wordChild(properties, 'pStyle') || wordAttr(wordChild(properties, 'jc')) !== 'center'
    || wordAttr(wordChild(properties, 'spacing'), 'after') !== '120') return false;
  const runs = Array.from(node.children).filter(child => !isWord(child, 'pPr'));
  if (runs.length !== 1 || !isWord(runs[0], 'r') || !wordChild(runs[0], 't')) return false;
  const style = wordChild(runs[0], 'rPr');
  const bold = wordChild(style, 'b');
  return bold && !/^(?:0|false|off)$/i.test(wordAttr(bold))
    && wordNumber(wordChild(style, 'sz')) === 44 && wordAttr(wordChild(style, 'rFonts'), 'eastAsia') === '黑体';
}

function tableChildren(node, ...properties) {
  return Array.from(node.children).filter(child => !properties.some(name => isWord(child, name)));
}

function wordTableRows(table) {
  const rows = [];
  for (const row of tableChildren(table, 'tblPr', 'tblGrid')) {
    if (!isWord(row, 'tr')) return null;
    const header = wordChild(wordChild(row, 'trPr'), 'tblHeader');
    const cells = tableChildren(row, 'trPr');
    if (!cells.every(cell => isWord(cell, 'tc'))) return null;
    rows.push({ row, header: Boolean(header && !/^(?:0|false|off)$/i.test(wordAttr(header))), cells });
  }
  return rows;
}

// A vertical continuation can carry edited text or a drawing. Keep it as a
// separate cell in that case, rather than hiding it or changing the reading order.
function emptyMergeContinuation(node) {
  if (['pPr', 'rPr', 'tcPr'].some(name => isWord(node, name))) return true;
  if (isWord(node, 't')) return !node.textContent.trim();
  return ['tc', 'p', 'r'].some(name => isWord(node, name))
    && Array.from(node.children).every(emptyMergeContinuation);
}

function wordTableLayout(rows) {
  let previous = new Map();
  const grid = [];
  for (const { row, header, cells } of rows) {
    const rowProperties = wordChild(row, 'trPr');
    if (['gridBefore', 'gridAfter'].some(name => wordNumber(wordChild(rowProperties, name)) > 0)) return null;
    const active = new Map();
    const placed = [];
    let column = 0;
    for (const node of cells) {
      const properties = wordChild(node, 'tcPr');
      const span = wordChild(properties, 'gridSpan');
      const colspan = span ? wordNumber(span) : 1;
      const vertical = wordChild(properties, 'vMerge');
      const merge = vertical ? wordAttr(vertical) || 'continue' : '';
      if (!(colspan >= 1 && colspan <= 1000) || wordChild(properties, 'hMerge')
        || !['', 'restart', 'continue'].includes(merge)) return null;
      if (merge === 'continue') {
        const origin = previous.get(column);
        if (origin?.colspan !== colspan || !emptyMergeContinuation(node)) return null;
        origin.rowspan++;
        active.set(column, origin);
      } else {
        const cell = { node, colspan, rowspan: 1 };
        placed.push(cell);
        if (merge === 'restart') active.set(column, cell);
      }
      column += colspan;
    }
    grid.push({ header, cells: placed });
    previous = active;
  }
  return grid;
}

function compactWordTable(rows) {
  if (!rows[0]?.header || !rows[0].cells.length) return false;
  return rows.every(({ header, cells }, index) => header === (index === 0) && cells.length === rows[0].cells.length
    && cells.every(({ node, colspan, rowspan }) => {
      if (colspan !== 1 || rowspan !== 1) return false;
      const content = tableChildren(node, 'tcPr');
      if (content.length !== 1 || !isWord(content[0], 'p')) return false;
      const format = wordChild(content[0], 'pPr');
      if (['numPr', 'pStyle', 'outlineLvl'].some(name => wordChild(format, name))) return false;
      return !['br', 'cr'].some(name => content[0].getElementsByTagNameNS(node.namespaceURI, name).length);
    }));
}

function markdownTable(rows, headerRules = rows[0].map(() => '---')) {
  const line = cells => '| ' + cells.join(' | ') + ' |';
  const cellText = value => value.trim().replace(/[ \t]*\n[ \t]*/g, ' ')
    .replace(/(?<!\\)((?:\\\\)*)\|/g, '$1\\|');
  const [header, ...body] = rows.map(row => row.map(cellText));
  return [line(header), line(headerRules), ...body.map(line)].join('\n');
}

function renderWordBody(body, styles, numbering, links, onImage, imageMarkdown) {
  const listPrefix = makeListNumberer(numbering);
  let title = '';
  let omittedImages = 0;
  let firstParagraph = true;
  let tableLayoutWarnings = 0;
  const blocks = [];
  const placeImage = (node, paragraph, visible) => {
    omittedImages++;
    return onImage?.(node, paragraph, omittedImages, visible);
  };
  let matchedImages = 0;
  const inlineImage = (_slot, number) => {
    matchedImages++;
    return imageMarkdown(Number(number));
  };
  function blockWriter(target) {
    let previousList = '';
    let length = 0;
    return (block, list = '') => {
      length += block.length + 3;
      if (length > OUTPUT_LIMIT) throw tooLarge();
      if (target.length) {
        if (!previousList || !list) target.push('\n\n');
        else target.push(previousList === 'literal' || list === 'literal' ? '  \n' : '\n');
      }
      target.push(block);
      previousList = list;
    };
  }

  function renderCell(node) {
    const parts = [];
    const append = blockWriter(parts);
    for (const child of tableChildren(node, 'tcPr')) visit(child, append, true);
    return parts.join('');
  }

  function renderTable(node, append) {
    const rows = wordTableRows(node);
    if (!rows) {
      tableLayoutWarnings++;
      return false;
    }
    let layout = wordTableLayout(rows);
    if (!layout) {
      tableLayoutWarnings++;
      layout = rows.map(({ header, cells }) => ({ header, cells: cells.map(node => ({ node, colspan: 1, rowspan: 1 })) }));
    }
    if (!layout.some(row => row.cells.length)) return true;
    firstParagraph = false;
    if (compactWordTable(layout)) {
      let length = 0;
      const values = layout.map(row => row.cells.map(({ node }) => {
        const value = wordParagraph(wordChild(node, 'p'), links, placeImage).text.replace(WORD_IMAGE_SLOT, inlineImage);
        length += value.length + 4;
        if (length > OUTPUT_LIMIT) throw tooLarge();
        return value;
      }));
      append(markdownTable(values));
      return true;
    }
    // Blank lines let Marked parse the Markdown inside each cell, including
    // normal links and PHOTO slots, while the table tags carry the layout.
    let table = '<table>\n<tbody>';
    for (const { header, cells } of layout) {
      const tag = header ? 'th' : 'td';
      table += '\n<tr>';
      for (const { node, colspan, rowspan } of cells) {
        const span = (colspan > 1 ? ` colspan="${colspan}"` : '') + (rowspan > 1 ? ` rowspan="${rowspan}"` : '');
        const value = renderCell(node);
        table += `<${tag}${span}>${value ? '\n\n' + value + '\n\n' : ''}</${tag}>`;
        if (table.length > OUTPUT_LIMIT) throw tooLarge();
      }
      table += '</tr>';
    }
    append(table + '\n</tbody>\n</table>');
    return true;
  }

  function visit(node, append, inCell = false) {
    if (isWord(node, 'del') || isWord(node, 'moveFrom')) return;
    if (isWord(node, 'tbl') && renderTable(node, append)) return;
    if (!isWord(node, 'p')) {
      for (const child of alternate(node)) visit(child, append, inCell);
      return;
    }
    const imagesBefore = omittedImages;
    const { text, plain } = wordParagraph(node, links, placeImage, inCell);
    if (!text) {
      if (inCell && omittedImages === imagesBefore) append('<p><br></p>');
      return;
    }
    const { heading: paragraphHeading, numberId, level } = paragraphFormat(node, styles);
    const heading = inCell ? undefined : paragraphHeading;
    const asTitle = !inCell && firstParagraph && plain && (!numberId || numberId === '0')
      && (heading === 'title' || heading === 1 || (!heading && isLegacyWordTitle(node)));
    if (plain) firstParagraph = false;
    const prefix = plain ? listPrefix(numberId, level) : '';
    if (!inCell && text.includes('\0') && (!prefix || heading)) {
      const pieces = text.split(WORD_IMAGE_SLOT);
      if (asTitle) title = plain;
      else if (heading && plain) {
        append(`${'#'.repeat(heading === 'title' ? 1 : heading)} ${prefix}${pieces.filter((_, i) => i % 2 === 0).join('').trim()}`);
      }
      for (const [i, piece] of pieces.entries()) {
        if (i % 2) append(inlineImage(null, piece));
        else if (!asTitle && !heading && piece.trim()) append(piece.trim());
      }
      return;
    }
    if (asTitle) { title = plain; return; }
    const rendered = text.replace(WORD_IMAGE_SLOT, inlineImage);
    const block = heading ? `${'#'.repeat(heading === 'title' ? 1 : heading)} ${prefix}${rendered}`
      : prefix + (prefix ? rendered.replace(/\n/g, '\n' + ' '.repeat(prefix.length)) : rendered);
    const list = !heading && prefix.trim() ? (/^ *(?:-|\d+\.) $/.test(prefix) ? 'markdown' : 'literal') : '';
    append(block, list);
  }
  visit(body, blockWriter(blocks));
  return { title, markdown: blocks.join(''), omittedImages: omittedImages - matchedImages,
    ...(tableLayoutWarnings > 0 && { tableLayoutWarnings }) };
}

async function readWord(buffer, extractImages) {
  const mediaSizes = extractImages ? new Map() : null;
  checkZip(buffer, mediaSizes);
  let zip;
  try { zip = await JSZip.loadAsync(buffer); }
  catch { throw invalidWord(); }
  const document = await readXml(zip, 'word/document.xml');
  const body = wordChild(document, 'body');
  if (!isWord(document, 'document') || !body) throw invalidWord();
  const styles = paragraphStyles(await readXml(zip, 'word/styles.xml'));
  const numbering = await readXml(zip, 'word/numbering.xml');
  const relationships = await readXml(zip, 'word/_rels/document.xml.rels');
  const relations = Array.from(relationships?.children || []).filter(node =>
    node.namespaceURI === PACKAGE_REL_NS && node.localName === 'Relationship');
  const links = new Map(relations.filter(node => REL_NS.some(ns => node.getAttribute('Type') === ns + '/hyperlink'))
    .map(node => [node.getAttribute('Id'), node.getAttribute('Target') || '']));
  const render = (onImage, imageMarkdown) => separateBodyHeadings(renderWordBody(body, styles, numbering, links, onImage, imageMarkdown));
  if (!extractImages) return render();

  const imageParts = new Map();
  const relationshipIds = new Set();
  for (const node of relations) {
    const id = node.getAttribute('Id');
    if (relationshipIds.has(id)) { imageParts.delete(id); continue; }
    relationshipIds.add(id);
    if (!REL_NS.some(ns => node.getAttribute('Type') === ns + '/image')) continue;
    const mode = node.getAttribute('TargetMode');
    if (mode && mode !== 'Internal') continue;
    const part = wordImagePart(node.getAttribute('Target'));
    if (part && mediaSizes.has(part)) imageParts.set(id, part);
  }

  const occurrences = [];
  const result = render((node, paragraph, number, visible) => {
    if (!visible || occurrences.length >= WORD_IMAGE_LIMIT) return;
    const id = node.namespaceURI === VML_NS
      ? relAttr(node, 'id') || node.getAttributeNS(OFFICE_NS, 'relid') : relAttr(node, 'embed');
    const path = imageParts.get(id);
    if (path) occurrences.push({ number, node, paragraph, path });
  });
  const plainParagraphs = new WeakMap();
  const images = await extractWordImages(zip, mediaSizes, occurrences, node => {
    if (!isWord(node, 'p')) return '';
    if (!plainParagraphs.has(node)) plainParagraphs.set(node, wordParagraph(node, links, () => {}).plain);
    return plainParagraphs.get(node);
  });
  const descriptions = new Map(images.map(image => [image.number, image.altText]));
  const imageNumbers = new Map(occurrences.filter(({ number }) => descriptions.has(number))
    .map(({ node, number }) => [node, number]));
  result.images = images;
  if (images.length) wordImageRenderers.set(result, { render, imageNumbers, descriptions });
  return result;
}

/**
 * Apply explicitly confirmed matches to the original readManuscript result.
 * Use a Map of image number to positive library photo ID. The return value
 * contains only text and PHOTO references for the normal authorized photo resolver.
 */
export function applyManuscriptImageMatches(result, matches) {
  const source = wordImageRenderers.get(result);
  if (!source || !(matches instanceof Map) || !matches.size) {
    const { title, markdown, omittedImages, tableLayoutWarnings } = result;
    return { title, markdown, omittedImages, ...(tableLayoutWarnings > 0 && { tableLayoutWarnings }) };
  }
  return source.render(node => {
    const number = source.imageNumbers.get(node);
    return parseRecordId(matches.get(number)) ? number : null;
  }, number => photoMarkdown(parseRecordId(matches.get(number)), source.descriptions.get(number)));
}

function codeSpan(text) {
  const longest = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(longest + 1);
  const padding = /^`|`$|^ .* $/s.test(text) ? ' ' : '';
  return fence + padding + text + padding + fence;
}

// Marked resolves reference images and links. A detached template keeps all HTML inert,
// including img/srcset, iframe and object, while gathering the text and image count.
function cleanMarkdownHtml(template, onImage) {
  function inline(node) {
    if (node.nodeType === 3) return escapeMarkdown(node.data);
    if (node.nodeType !== 1) return '';
    if (node.tagName === 'IMG' || node.localName === 'svg') {
      onImage();
      return escapeMarkdown(node.getAttribute('alt') || (node.localName === 'svg' ? node.textContent : ''));
    }
    if (node.tagName === 'BR') return '  \n';
    if (node.tagName === 'CODE') return codeSpan(node.textContent);
    const text = Array.from(node.childNodes, inline).join('');
    if (node.tagName === 'A') return markdownLink(text, node.getAttribute('href') || '');
    if (node.tagName === 'STRONG' || node.tagName === 'B') return text ? '**' + text + '**' : '';
    if (node.tagName === 'EM' || node.tagName === 'I') return text ? '*' + text + '*' : '';
    if (node.tagName === 'DEL' || node.tagName === 'S') return text ? '~~' + text + '~~' : '';
    return text;
  }

  function block(node) {
    if (node.nodeType !== 1) return inline(node);
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag)) return '#'.repeat(Number(tag[1])) + ' ' + Array.from(node.childNodes, inline).join('').trim() + '\n\n';
    if (tag === 'P') return Array.from(node.childNodes, inline).join('').trim() + '\n\n';
    if (tag === 'HR') return '---\n\n';
    if (tag === 'PRE') {
      const text = node.textContent;
      const longest = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
      const fence = '`'.repeat(Math.max(3, longest + 1));
      const language = /^language-([\w+-]+)$/.exec(node.firstElementChild?.className)?.[1] || '';
      return fence + language + '\n' + text.replace(/\n$/, '') + '\n' + fence + '\n\n';
    }
    if (tag === 'BLOCKQUOTE') return renderChildren(node).trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
    if (tag === 'UL' || tag === 'OL') {
      const start = tag === 'OL' ? node.start : 1;
      return Array.from(node.children).map((item, index) => {
        const prefix = tag === 'OL' ? `${start + index}. ` : '- ';
        const content = renderChildren(item).trim().replace(/\n/g, '\n' + ' '.repeat(prefix.length));
        return prefix + content;
      }).join('\n') + '\n\n';
    }
    if (tag === 'TABLE') {
      const rows = Array.from(node.rows, row => Array.from(row.cells));
      const header = rows[0];
      if (!node.caption && header?.length && header.every(cell => cell.tagName === 'TH')
        && rows.every(row => row.length === header.length && row.every(cell => cell.colSpan === 1 && cell.rowSpan === 1))) {
        const rules = header.map(cell => ({ left: ':---', center: ':---:', right: '---:' })[cell.getAttribute('align')] || '---');
        return markdownTable(rows.map(row => row.map(renderChildren)), rules) + '\n\n';
      }
    }
    if (tag === 'TR') return Array.from(node.children, cell => renderChildren(cell).trim()).join(' | ') + '\n';
    if (/^(?:DIV|SECTION|ARTICLE|FIGURE|FIGCAPTION|TABLE|THEAD|TBODY|TFOOT|DD|DT|DL)$/.test(tag)) {
      return renderChildren(node).trim() + '\n\n';
    }
    return inline(node);
  }

  const renderChildren = node => Array.from(node.childNodes, block).join('');
  return renderChildren(template.content).trim();
}

function readMarkdown(source, { title: textTitle = null, gfm = true } = {}) {
  const options = { gfm };
  const tokens = marked.lexer(source, options);
  const first = tokens.find(token => token.type !== 'space');
  const heading = textTitle === null && first?.type === 'heading' && first.depth === 1 ? first : null;
  const needsLinkCheck = ({ href }) => !safeTarget(href) || /&(?:#|colon;|tab;|newline;)/i.test(href);
  let needsCleaning = Object.values(tokens.links).some(needsLinkCheck);
  marked.walkTokens(tokens, token => {
    if (token.type === 'html' || token.type === 'image' || (token.type === 'link' && needsLinkCheck(token))) needsCleaning = true;
  });
  let title = textTitle || '';
  let omittedImages = 0;
  const omitted = () => { omittedImages++; };
  const template = document.createElement('template');
  if (heading) {
    template.innerHTML = marked.parser([{ ...heading, depth: 1 }], options);
    checkTree(template.content);
    // Count any images in a title as well, and keep their alt text in the plain title.
    for (const image of template.content.querySelectorAll('img, svg')) {
      omitted();
      image.replaceWith(image.getAttribute('alt') || image.textContent || '');
    }
    title = template.content.textContent.trim();
  }
  let markdown = source;
  if (needsCleaning) {
    template.innerHTML = marked.parser(heading ? tokens.slice(tokens.indexOf(heading) + 1) : tokens, options);
    checkTree(template.content);
    markdown = cleanMarkdownHtml(template, omitted);
  } else if (heading) {
    const offset = source.indexOf(heading.raw);
    if (offset !== -1) markdown = source.slice(0, offset) + source.slice(offset + heading.raw.length);
  }
  return { title, markdown, omittedImages };
}

function separateBodyHeadings(result) {
  if (!result.title) return result;
  const { markdown } = result;
  const tokens = marked.lexer(markdown);
  if (!tokens.some(token => token.type === 'heading' && token.depth === 1)) return result;

  // The writer uses the first body H1 as its title. Shift the whole outline
  // together, leaving fenced code and already subordinate outlines alone.
  const chunks = [];
  let cursor = 0;
  let copied = 0;
  for (const token of tokens) {
    const start = markdown.indexOf(token.raw, cursor);
    if (start < 0) continue;
    cursor = start + token.raw.length;
    if (token.type !== 'heading' || token.depth === 6) continue;
    const prefix = '#'.repeat(token.depth + 1);
    const atx = /^( {0,3})#{1,6}(?=[ \t\n]|$)/;
    const value = atx.test(token.raw) ? token.raw.replace(atx, '$1' + prefix)
      : prefix + ' ' + token.text.replace(/\n/g, ' ') + /\n*$/.exec(token.raw)[0];
    chunks.push(markdown.slice(copied, start), value);
    copied = cursor;
  }
  chunks.push(markdown.slice(copied));
  return { ...result, markdown: chunks.join('') };
}

function readPlainText(source) {
  const escapeText = text => text.replace(/[\\<>]/g, '\\$&').replace(/!\[/g, '\\!\\[');
  const label = /^[ \t\n]*(?:标题|Title)[ \t]*[:：][ \t]*([^\n]+)(?:\n|$)/i.exec(source);
  if (label?.[1].trim()) {
    return readMarkdown(escapeText(source.slice(label[0].length).replace(/^\n+/, '')), { title: label[1].trim(), gfm: false });
  }
  const hasTitleMarker = /^[ \t\n]*#(?:[ \t]|$)/.test(source)
    || /^[ \t\n]*[^\n]+\n {0,3}=+[ \t]*(?:\n|$)/.test(source);
  return readMarkdown(escapeText(source), { title: hasTitleMarker ? null : '', gfm: false });
}

function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return encoding === 'utf-8' ? decode(bytes) : new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

/**
 * Extract numbered DOCX image occurrences as local Blobs on request.
 * Keep the original result in memory until applying a confirmation map.
 */
export async function readManuscript(file, { extractImages = false } = {}) {
  const extension = /\.(docx|md|txt)$/i.exec(file?.name || '')?.[1].toLowerCase();
  if (!extension || typeof file?.arrayBuffer !== 'function') throw new Error('请选择 .docx、.md 或 .txt 稿件');
  const limit = extension === 'docx' ? ZIP_LIMIT : TEXT_LIMIT;
  if (file.size > limit) throw tooLarge();
  let bytes;
  try { bytes = await file.arrayBuffer(); }
  catch { throw new Error('无法读取本地稿件，请重新选择文件'); }
  if (bytes.byteLength > limit) throw tooLarge();
  if (extension === 'docx') return readWord(bytes, extractImages === true);
  let source;
  try { source = decodeText(bytes); }
  catch { throw new Error('无法读取文本编码，请另存为 UTF-8 或带 BOM 的 UTF-16'); }
  source = source.replace(/\r\n?/g, '\n');
  if (source.includes('\0')) throw new Error('稿件包含无效文本');
  try {
    return separateBodyHeadings(extension === 'md' ? readMarkdown(source) : readPlainText(source));
  } catch (error) {
    if (error instanceof RangeError) throw tooLarge();
    throw error;
  }
}
