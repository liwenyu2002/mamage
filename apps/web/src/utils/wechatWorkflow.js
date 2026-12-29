import { galleryOriginalId, withGalleryPhotoId } from './galleryOriginals.js';
import { indexArticleDescriptions, indexArticleGallerySources, indexArticlePhotoReferences, newsPhotoUrls } from './newsPhotoSelection';
import { markdownToDoc, sanitizeParaHtml } from '../wechat/docModel';
import { articleBodyMarkdown, contentSignature, changeArticleBlock, hasReviewCredits, normalizeReviewCredits } from './newsArticle';
import { BUILTIN_BLOCKS_BY_ID, escapeHtml, THEME_PRESETS } from '../wechat/themes';
import { arrangeImageGroups, imageRuns, normalizeImageGroup } from '../wechat/imageGroups';
import { withDraftImageGroups, imageGroupMetadata } from './newsImageGroups';
import { versionedStyle } from '../wechat/styleReplacement';
import { layoutPhotoCropRecovery } from '../wechat/imagePlaceholders';

export { workflowKey } from './wechatDraftState';
export function hasLargeInlineImage(value) {
  if (typeof value === 'string') return value.length > 64 * 1024 && /data:image\//i.test(value);
  return value != null && typeof value === 'object' && Object.values(value).some(hasLargeInlineImage);
}
export function workflowDraftForStorage({ mode, stage, confirmed, styled }) {
  // The composer owns the editable layout. The workflow cache does not need its embedded pixels.
  return { mode, stage, confirmed: hasLargeInlineImage(confirmed) ? null : confirmed,
    styled: hasLargeInlineImage(styled) ? null : styled };
}
export { contentSignature };
export function freezeContent(article) {
  if (!article?.markdown?.trim()) throw Error('请先完成内容稿');
  const photos = article.photos || [];
  const idFor = indexArticlePhotoReferences(photos);
  const gallerySource = indexArticleGallerySources(photos);
  const altFor = indexArticleDescriptions(photos, idFor);
  const markdown = articleBodyMarkdown(normalizeReviewCredits(article.markdown), article.title);
  const photoUrls = newsPhotoUrls(photos);
  const blocks = markdownToDoc(markdown, { photosMap: Object.fromEntries(photoUrls) });
  const doc = withDraftImageGroups(blocks.map(block => {
    if (block.kind === 'para') return { uid: block.uid, kind: 'para', type: 'body',
      html: sanitizeParaHtml(block.html).replace(/<\/?(?:span|u)\b[^>]*>/gi, '') };
    const fresh = block.type === 'imageCard' ? gallerySource(withGalleryPhotoId(block.src, block.photoId)) : null;
    const photoId = block.type === 'imageCard' && (block.photoId || fresh?.id || idFor(block.src));
    const altText = photoId ? altFor('PHOTO:' + photoId) : undefined;
    const url = photoUrls.get(String(photoId));
    const href = fresh && (galleryOriginalId(block.src) ? withGalleryPhotoId(fresh.url, fresh.id) : fresh.url);
    const src = href ?? (url && block.src === photoWritebackUrl(url, photoId) ? url : block.src);
    return { uid: block.uid, kind: 'styled', type: block.type, content: block.content || '',
      ...(photoId ? { photoId } : {}),
      ...(altText !== undefined ? { altText } : {}),
      ...(block.kind === 'styled' && block.html != null ? { html: sanitizeParaHtml(block.html) } : {}),
      ...(block.headingLevel ? { headingLevel: block.headingLevel } : {}),
      ...(block.type === 'imageCard' ? { src, caption: block.caption || '', ...imageGroupMetadata(block),
        ...(block.linkHref ? { linkHref: block.linkHref } : {}) } : {}) };
  }), block => block.type === 'imageCard').map((block, index) => block.galleryId && !blocks[index].galleryId
    ? { ...block, galleryColumnsAutomatic: true } : block);
  if (!doc.length) throw Error('内容稿没有可排版的段落或配图，请先补充正文。');
  return { article: JSON.parse(JSON.stringify(article)), source: { title: article.title || '', doc },
    signature: contentSignature(article), confirmedAt: Date.now() };
}
export function normalizeLayoutLibrary(rows = []) {
  return Object.fromEntries(rows.map(row => {
    const id = String(row.id).startsWith('db-') ? String(row.id) : `db-${row.id}`;
    return [id, { id, type: row.type, name: row.name, htmlTemplate: row.htmlTemplate || row.html_template || '',
      ...(row.inheritBody === true ? { inheritBody: true } : {}), accentEditable: Boolean(row.accentEditable ?? row.accent_editable),
      imageGroup: normalizeImageGroup(row.imageGroup) }];
  }));
}
export function templateLayout(source, config) {
  const review = block => block.kind === 'para' && hasReviewCredits(layoutHtmlToText(block.html));
  const firstSection = source.doc.findIndex(block => block.headingLevel >= 2);
  const intro = config.intro && source.doc.slice(0, firstSection < 0 ? source.doc.length : firstSection)
    .find(block => block.kind === 'para' && !review(block));
  return { blocks: source.doc.map(block => ({ uid: block.uid,
    styleId: block.kind === 'para'
      ? (config.review && review(block) ? config.review : block === intro ? config.intro : config.bodyStyleId || 'builtin-body-plain')
      : block.headingLevel === 1 ? config.h1 || 'builtin-h2-minimal-large' : config[block.type] })),
    accent: config.accent, body: config.body, page: { paddingX: config.page?.paddingX ?? 20 }, imageGroup: normalizeImageGroup(config.imageGroup) };
}
export function materializeLayout(confirmed, plan, customBlocks = {}) {
  const library = { ...BUILTIN_BLOCKS_BY_ID, ...customBlocks };
  const source = confirmed.source;
  if (!plan || !Array.isArray(plan.blocks) || plan.blocks.length !== source.doc.length || !/^#[a-f0-9]{6}$/i.test(plan.accent)) throw Error('排版方案无效，原稿已保留');
  const assigned = new Map(plan.blocks.map(item => [item.uid, item.styleId]));
  if (assigned.size !== source.doc.length) throw Error('排版方案内容块不完整');
  const doc = source.doc.map(block => {
    const id = assigned.get(block.uid), style = library[id];
    if (!style || style.type !== block.type) throw Error('样式库已变化，原稿已保留，请重新排版');
    return { ...block, blockId: id, accent: null };
  });
  const styleBlocks = Object.fromEntries([...new Set(doc.map(block => block.blockId))]
    .filter(id => id.startsWith('db-')).map(id => [id, library[id]]));
  const templateGroup = normalizeImageGroup(plan.imageGroup);
  const imageGroup = templateGroup || doc.filter(block => block.type === 'imageCard')
    .map(block => normalizeImageGroup(library[block.blockId]?.imageGroup)).find(Boolean) || null;
  return { title: source.title, doc: arrangeImageGroups(doc, plan.imageLayout || 'auto', imageGroup, Boolean(templateGroup)), themeKey: 'minimal',
    blockConfig: { ...THEME_PRESETS.minimal, signoff: null, accent: plan.accent, body: plan.body, page: plan.page },
    sourceDocument: { ...confirmed.article, styleBlocks, confirmedAt: confirmed.confirmedAt,
      contentOrder: source.doc.map(block => block.uid),
      ...(imageGroup && (!plan.imageLayout || plan.imageLayout === 'auto') ? { imageGroupReference: imageGroup } : {}) } };
}

function layoutHtmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function paragraphMarkdown(html) {
  const clean = sanitizeParaHtml(html);
  // markdownToDoc keeps fenced examples as a single verbatim paragraph.
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(clean) && !/<(?!br>)/.test(clean)) return layoutHtmlToText(clean);
  const inline = clean
    // Escape text before generating markup. Skip tag attributes and inline code.
    .replace(/<[^>]+>|`[^`<]+`|&(?:amp|lt|gt);|[\\*_[\]!>]/g,
      part => part[0] === '<' || part[0] === '`' ? part : '\\' + part)
    .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (_, href, label) =>
      `[${label}](${href
        .replace(/&(?:amp;)+/g, '&').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, encodeURIComponent)})`)
    .replace(/<strong>([\s\S]*?)<\/strong>/g, (_, text) => markEmphasis(text, '**'))
    .replace(/<em>([\s\S]*?)<\/em>/g, (_, text) => markEmphasis(text, '*'));
  // Check each line after <br>. Lists have no separate canvas block type.
  return layoutHtmlToText(inline)
    .replace(/^([ \t]*)\\\*(?=[ \t])/gm, '$1*')
    .replace(/^([ \t]*)(#|-{3,}$)/gm, '$1\\$2');
}

function blockMarkdown(block) {
  if (!block) return null;
  return paragraphMarkdown(block.html ?? blockText(block).split('<br>').map(escapeHtml).join('<br>'));
}

function markEmphasis(text, delimiter) {
  return text.replace(/^(\s*)(\S[\s\S]*?)(\s*)$/, (_, before, value, after) => before + delimiter + value + delimiter + after);
}

function brandAssetId(block) {
  return block?.kind === 'styled' && block.type === 'imageCard'
    ? /^brand-([a-f0-9]{16})(?:-\d+)?$/.exec(block.uid)?.[1] : undefined;
}

// 排版稿 → 内容稿文字的轻量回写：只处理可可靠解析的段落/标题/图片/分隔线；
// 含整文导入（raw）块时返回 null，由界面提示"暂不支持自动回写"，避免破坏复杂原文。
export function layoutToMarkdown(doc, formatPhoto) {
  if (!Array.isArray(doc) || !doc.length) return '';
  if (doc.some(block => block?.kind === 'raw')) return null;
  const parts = doc.map(block => {
    if (!block || brandAssetId(block)) return '';
    if (block.type === 'divider') return '---';
    if (block.type === 'imageCard') {
      const src = String(block.src || '').trim();
      if (!formatPhoto && !src) return '';
      const caption = String(block.caption || '').replace(/[[\]]/g, ' ').replace(/\s+/g, ' ').trim();
      const image = formatPhoto ? formatPhoto(block) : `![${caption}](${src.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
      return block.linkHref ? image.replace(/(^|\n)(!\[[\s\S]*)$/, (_, newline, markup) =>
        `${newline}[${markup}](<${block.linkHref.replace(/[<>\s]/g, encodeURIComponent)}>)`) : image;
    }
    const text = blockMarkdown(block);
    if (!text) return '';
    if (block.headingLevel === 1) return `# ${text.replace(/\n+/g, ' ')}`;
    if (block.type === 'h2' || block.headingLevel === 2) return `## ${text.replace(/\n+/g, ' ')}`;
    if (block.type === 'h3' || block.headingLevel === 3) return `### ${text.replace(/\n+/g, ' ')}`;
    if (block.type === 'quote') return text.split('\n').map(line => `> ${line}`).join('\n');
    return text;
  }).filter(Boolean);
  return parts.join('\n\n').trim();
}

const blockType = block => block?.kind === 'para' ? 'body' : block?.type;
const isPhoto = block => blockType(block) === 'imageCard';
const photoSource = block => block.originalImageSrc || block.src || '';
const samePhoto = (a, b) => a.photoId && b.photoId
  ? String(a.photoId) === String(b.photoId) : photoSource(a) === photoSource(b);
const blockText = block => block.kind === 'para' ? layoutHtmlToText(block.html) : String(block.content || '').trim();
const sharedTypes = new Set(['body', 'h2', 'h3', 'quote', 'imageCard', 'divider']);
const sharedBlock = block => block?.kind !== 'raw' && !brandAssetId(block) && sharedTypes.has(blockType(block));
const textBlock = block => sharedBlock(block) && !isPhoto(block) && blockType(block) !== 'divider';
const stablePhotoUrl = src => /^(?:https?:\/\/|\/[^/])/.test(src || '');
function photoWritebackUrl(src, id) {
  const url = src.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `${url}${url.includes('#') ? '&' : '#'}mamage-photo=${id}`;
}

export function writeLayoutToContent(article, layout, resolutions) {
  if (layout.doc.some(block => block.kind === 'raw')) throw Error('排版稿含整文复制的复杂块，暂不支持自动回写');
  const hasContent = Boolean(article?.markdown?.trim());
  if (hasContent && !layout.sourceDocument?.markdown?.trim()) {
    throw Error('这份排版稿缺少共同底稿，无法安全回写到现有内容稿');
  }
  const merged = hasContent ? mergeContentIntoLayout(freezeContent(article), layout, resolutions) : layout;
  const records = hasContent || article?.photos?.length ? article.photos || [] : layout.sourceDocument?.photos || [];
  const idFor = indexArticlePhotoReferences(records);
  const photos = new Map(records.map(photo => [String(photo.id), photo]));
  const writtenDescriptions = new Map();
  const photoUrls = newsPhotoUrls(records);
  // Older backups may only carry the URL. Resolve against the original records before writing any placement.
  const doc = merged.doc.map((block, index) => {
    if (!sharedBlock(block) || !isPhoto(block)) return block;
    const recovery = layoutPhotoCropRecovery(block);
    if (recovery) throw Error(`第 ${index + 1} 块的排版裁切版本无法回写。本次未更新内容稿，排版稿仍保留。${recovery}`);
    const photoId = block.photoId || idFor(block.src);
    if (!photoId) return block;
    const altText = block.altText !== undefined || resolutions?.photos?.[block.uid] === 'layout'
      ? block.altText : photos.get(String(photoId))?.altText;
    return photoId === block.photoId && altText === block.altText ? block : { ...block, photoId, altText };
  });
  const markdown = layoutToMarkdown(doc, block => {
    const id = block.photoId;
    const key = String(id);
    const photo = photos.get(key);
    const src = [block.src, block.originalImageSrc, photoUrls.get(key)].find(stablePhotoUrl);
    if (!src) throw Error('排版稿有图片缺少可复用的原图地址，请先换成相册图片再回写');
    // The rich editor needs a renderable URL. A fragment distinguishes records sharing one URL.
    const href = id ? photoWritebackUrl(src, id) : src;
    if (id) {
      // Unset and explicitly empty descriptions are distinct in the editor.
      if (writtenDescriptions.has(key) && writtenDescriptions.get(key) !== block.altText) {
        throw Error('同一张照片在不同图位的替代文本不一致，内容稿只能保存一份。请统一替代文本后再回写');
      }
      writtenDescriptions.set(key, block.altText);
      photos.set(key, { ...photo, id, url: src, src: href, altText: block.altText });
    } else if (block.altText !== undefined) {
      throw Error('无法确定图片对应的相册照片，回写会丢失替代文本。请先在排版稿中重新选择照片');
    }
    return changeArticleBlock({ ...block, type: 'image', href }, String(block.caption || '')).raw;
  });
  const title = hasContent ? merged.title : article?.title || layout.title || '';
  const snapshot = freezeContent({ ...article, title, markdown, photos: [...photos.values()] });
  const shared = doc.filter(sharedBlock);
  // Different renditions of one ID can lose their association when the editor reopens the Markdown.
  const reopened = snapshot.source.doc.filter(isPhoto);
  shared.filter(isPhoto).forEach((block, index) => {
    if (block.altText !== reopened[index]?.altText) {
      throw Error(`第 ${index + 1} 张图片的替代文本无法完整回写，请核对照片及其裁切版本。两份原稿均已保留`);
    }
  });
  const contentOrder = matchContent(snapshot.source.doc, shared).map(index => shared[index]?.uid || null);
  return { snapshot, layout: { ...merged, title, doc,
    sourceDocument: { ...merged.sourceDocument, ...snapshot.article, contentOrder, confirmedAt: snapshot.confirmedAt } } };
}

// Exact matches give surviving content its original ID even if nearby text is inserted or deleted.
// Pair edited blocks only between those anchors, so a new photo cannot displace an unrelated crop.
function matchContent(incoming, previous) {
  const key = block => `${blockType(block)}:${isPhoto(block) ? (block.photoId ? 'PHOTO:' + block.photoId : photoSource(block)) : blockText(block)}`;
  const indexesByKey = blocks => {
    const groups = new Map();
    blocks.forEach((block, index) => {
      const value = key(block);
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(index);
    });
    return groups;
  };
  const oldGroups = indexesByKey(previous), newGroups = indexesByKey(incoming);
  const newKeys = incoming.map(key), used = new Set();
  const matches = incoming.map((block, index) => {
    const value = newKeys[index], old = oldGroups.get(value) || [];
    if (isPhoto(block) && (old.length > 1 || newGroups.get(value).length > 1)) return -1;
    const at = old.find(candidate => !used.has(candidate)) ?? -1;
    if (at >= 0) used.add(at);
    return at;
  });

  // Reused source photos represent separate placements. Match their neighbouring text before falling back to captions.
  const bounds = [];
  let leftText = -1, rightText = previous.length;
  incoming.forEach((block, i) => {
    bounds.push([leftText, previous.length]);
    if (!isPhoto(block) && matches[i] >= 0) leftText = matches[i];
  });
  for (let i = incoming.length - 1; i >= 0; i--) {
    bounds[i][1] = rightText;
    if (!isPhoto(incoming[i]) && matches[i] >= 0) rightText = matches[i];
  }
  const within = (i, at) => bounds[i][0] < at && at < bounds[i][1];
  for (const [value, next] of newGroups) {
    const old = oldGroups.get(value);
    if (!old?.length || !isPhoto(incoming[next[0]]) || Math.max(old.length, next.length) < 2) continue;
    const captionMatches = (i, at) => incoming[i].caption === previous[at].caption;
    const pair = (i, at) => { matches[i] = at; used.add(at); };
    const matchUnique = choose => {
      const proposals = new Map();
      for (const i of next.filter(i => matches[i] < 0)) {
        const candidates = choose(i, old.filter(at => !used.has(at)));
        if (candidates.length !== 1) continue;
        const at = candidates[0];
        proposals.set(at, proposals.has(at) ? null : i);
      }
      for (const [at, i] of proposals) if (i !== null) pair(i, at);
    };
    matchUnique((i, available) => {
      const nearby = available.filter(at => within(i, at));
      const captioned = available.filter(at => captionMatches(i, at));
      if (!nearby.length) return captioned;
      return captioned.length ? captioned.filter(at => within(i, at)) : nearby;
    });
    const remaining = next.filter(i => matches[i] < 0);
    const available = old.filter(at => !used.has(at));
    if (remaining.length && available.length) {
      if (remaining.length !== available.length || !remaining.every((i, offset) =>
        within(i, available[offset]) && captionMatches(i, available[offset]))) {
        throw Error('同一原图出现多次，无法确认对应图位。请核对配图所在环节和图题后再同步，原稿已保留');
      }
      remaining.forEach((i, offset) => pair(i, available[offset]));
    }
  }
  for (let first = 0, left = -1; first < incoming.length;) {
    if (matches[first] >= 0) { left = matches[first++]; continue; }
    let end = first + 1;
    while (end < matches.length && matches[end] < 0) end++;
    const right = end < matches.length ? matches[end] : previous.length;
    for (let i = first; i < end; i++) {
      if (isPhoto(incoming[i]) && oldGroups.has(newKeys[i])) continue;
      for (let at = left + 1; at < right; at++) {
        if (!used.has(at) && blockType(incoming[i]) === blockType(previous[at])) {
          matches[i] = at; used.add(at); break;
        }
      }
    }
    first = end;
  }
  return matches;
}

function layoutContent(layout) {
  const doc = layout.sourceDocument?.markdown?.trim() ? freezeContent(layout.sourceDocument).source.doc : [];
  const existing = layout.doc.filter(sharedBlock);
  const savedOrder = layout.sourceDocument?.contentOrder;
  const order = Array.isArray(savedOrder) && savedOrder.length === doc.length ? savedOrder
    : matchContent(doc, existing).map(index => existing[index]?.uid || null);
  return { doc, order };
}

// Insert beside a surviving neighbour without moving it or splitting an existing gallery.
function insertBeside(doc, entry, before, after, keepGallery = false) {
  let at = before ? doc.findIndex(block => block.uid === before) : -1;
  if (at >= 0) {
    if (keepGallery && doc[at].galleryId) {
      const group = doc[at].galleryId;
      while (doc[at + 1]?.galleryId === group) at++;
    }
    doc.splice(at + 1, 0, entry);
    return;
  }
  at = after ? doc.findIndex(block => block.uid === after) : -1;
  if (at >= 0 && keepGallery && doc[at].galleryId) {
    const group = doc[at].galleryId;
    while (doc[at - 1]?.galleryId === group) at--;
  }
  doc.splice(at < 0 ? doc.length : at, 0, entry);
}

export function mergeContentIntoLayout(snapshot, layout, resolutions = {}) {
  if (!layout?.sourceDocument?.markdown?.trim()) throw Error('这份排版稿没有可对照的内容稿，请重新选样式并试排');
  const previous = layoutContent(layout);
  const incoming = snapshot.source.doc;
  const byUid = new Map(layout.doc.map(block => [block.uid, block]));
  const matches = matchContent(incoming, previous.doc);
  const ids = matches.map(index => index >= 0 ? previous.order[index] : null);
  const deleted = new Set(previous.order.filter(Boolean));
  for (const id of ids) deleted.delete(id);
  const conflicts = [];
  const chooseContent = (uid, content, canvas) => {
    const choice = resolutions.text?.[uid];
    if (choice === 'content' || choice === 'layout') return choice === 'content';
    conflicts.push({ uid, content, layout: canvas });
    return false;
  };
  const originalTitle = layout.sourceDocument.title ?? '';
  const canvasTitle = layout.title ?? originalTitle;
  const draftTitle = snapshot.source.title;
  let title = canvasTitle;
  if (draftTitle !== originalTitle && draftTitle !== canvasTitle &&
      (canvasTitle === originalTitle || chooseContent('$title', '标题：' + draftTitle, '标题：' + canvasTitle))) {
    title = draftTitle;
  }
  const photoConflicts = [];
  const photoChoice = (uid, next, existing) => {
    const choice = resolutions === true || resolutions.useIncomingPhotos ? 'content' : resolutions.photos?.[uid];
    if (choice) return choice;
    const label = block => {
      if (!block) return null;
      const src = block.src || '';
      const file = /^(?:data:|blob:)/i.test(src) ? '' : src.split(/[?#]/, 1)[0].split('/').at(-1);
      const description = next?.altText !== existing?.altText && (block.altText == null
        ? '未设置替代文本' : `替代文本「${block.altText}」`);
      return [block.caption || '（无图题）', file && file.slice(-80), block.linkHref, description].filter(Boolean).join(' · ');
    };
    photoConflicts.push({ uid, content: label(next), layout: label(existing) });
    return null;
  };
  const canApplyText = (prior, next, existing, uid) => {
    if (!textBlock(prior)) return true;
    const original = blockText(prior);
    const draft = next ? blockText(next) : null;
    const canvas = existing ? blockText(existing) : null;
    // Visible text alone cannot distinguish a corrected destination from an unchanged link.
    const sameWords = original === draft && original === canvas;
    const linked = [prior, next, existing].some(block => /<a\b/i.test(block?.html || ''));
    if (sameWords || linked) {
      const before = blockMarkdown(prior), draftMarkup = blockMarkdown(next), canvasMarkup = blockMarkdown(existing);
      if (draftMarkup === before || draftMarkup === canvasMarkup) return false;
      return canvasMarkup === before || chooseContent(uid, draftMarkup, canvasMarkup);
    }
    const deletedEditedMarkup = !next && existing && prior.html !== existing.html;
    if (original === draft || draft === canvas) return false;
    if (!deletedEditedMarkup && original === canvas) return true;
    return chooseContent(uid, draft, deletedEditedMarkup ? blockMarkdown(existing) : canvas);
  };
  for (const [index, uid] of previous.order.entries()) {
    if (!deleted.has(uid)) continue;
    const prior = previous.doc[index], existing = byUid.get(uid);
    if (isPhoto(prior) && existing && (!samePhoto(prior, existing) || prior.caption !== existing.caption ||
      prior.altText !== existing.altText || prior.linkHref !== existing.linkHref
      || (existing.originalImageSrc && existing.src !== existing.originalImageSrc) ||
      existing.imgStyle?.aspect)) {
      if (photoChoice(uid, null, existing) !== 'content') deleted.delete(uid);
    } else if (!canApplyText(prior, null, existing, uid)) deleted.delete(uid);
  }
  const restore = new Set();
  const textUpdates = new Set();
  incoming.forEach((block, index) => {
    const uid = ids[index];
    if (!uid) return;
    const prior = previous.doc[matches[index]], existing = byUid.get(uid);
    if (isPhoto(block)) {
      if (!existing && (!samePhoto(prior, block) || prior.caption !== block.caption || prior.altText !== block.altText
        || prior.linkHref !== block.linkHref) &&
          photoChoice(uid, block, null) === 'content') { restore.add(index); ids[index] = null; }
      return;
    }
    if (!textBlock(block)) return;
    const changed = (prior.html ?? prior.content) !== (block.html ?? block.content);
    if (!changed || !canApplyText(prior, block, existing, uid)) return;
    if (!existing) { restore.add(index); ids[index] = null; }
    else textUpdates.add(index);
  });
  if (conflicts.length) throw Object.assign(Error('同一段文字在两份稿件中都有改动'), { code: 'TEXT_EDIT_CONFLICT', conflicts });
  const updates = new Map();
  incoming.forEach((block, index) => {
    const prior = previous.doc[matches[index]], existing = byUid.get(ids[index]);
    if (!existing) return;
    if (isPhoto(block)) {
      const replaced = !samePhoto(prior, block);
      const recaptioned = prior.caption !== block.caption;
      const cropped = existing.originalImageSrc && existing.src !== existing.originalImageSrc;
      const layoutReplaced = !samePhoto(existing, prior);
      const differentPhotos = !samePhoto(existing, block);
      // Keep a replacement photo together with its own caption, link and description.
      const linkChanged = prior.linkHref !== block.linkHref;
      const altChanged = prior.altText !== block.altText;
      const layoutAltChanged = prior.altText !== existing.altText;
      const sourceConflict = differentPhotos && (
        (replaced && (layoutReplaced || cropped || existing.caption !== prior.caption || existing.linkHref !== prior.linkHref || layoutAltChanged)) ||
        (layoutReplaced && (recaptioned || linkChanged || altChanged)));
      const captionConflict = recaptioned && existing.caption !== prior.caption && existing.caption !== block.caption;
      const linkConflict = linkChanged && existing.linkHref !== prior.linkHref && existing.linkHref !== block.linkHref;
      const altConflict = altChanged && layoutAltChanged && existing.altText !== block.altText;
      const choice = sourceConflict || captionConflict || linkConflict || altConflict ? photoChoice(existing.uid, block, existing) : 'content';
      const takePhoto = sourceConflict ? choice === 'content' : replaced;
      const takeCaption = sourceConflict || captionConflict ? choice === 'content' : recaptioned;
      const takeLink = sourceConflict || linkConflict ? choice === 'content' : linkChanged;
      const takeAlt = sourceConflict || altConflict ? choice === 'content' : altChanged;
      const regrouped = prior.galleryId !== block.galleryId || prior.galleryColumns !== block.galleryColumns;
      updates.set(existing.uid, { ...existing,
        ...(takeCaption ? { caption: block.caption } : {}),
        ...(regrouped ? { galleryId: block.galleryId, galleryColumns: block.galleryColumns,
          galleryColumnsAutomatic: block.galleryColumnsAutomatic } : {}),
        ...(takeLink ? { linkHref: block.linkHref } : {}),
        ...(takePhoto ? { src: block.src, photoId: block.photoId, originalImageSrc: undefined } : {}),
        ...(takeAlt ? { altText: block.altText } : {}) });
    } else if (textUpdates.has(index)) {
      updates.set(existing.uid, { ...existing, ...(existing.kind === 'para' ? { html: block.html }
        : { content: block.content ?? blockText(block), html: block.html }) });
    }
  });
  if (photoConflicts.length) throw Object.assign(Error('同一图位在两份稿件中都有改动'), { code: 'PHOTO_EDIT_CONFLICT', conflicts: photoConflicts });
  const doc = layout.doc.filter(block => !deleted.has(block.uid)).map(block => updates.get(block.uid) || block);
  const surviving = ids.filter(id => id && byUid.has(id));
  const members = new Set(surviving);
  if (previous.order.filter(id => members.has(id)).some((id, index) => surviving[index] !== id)) {
    const ordered = surviving.map(id => updates.get(id) || byUid.get(id));
    let cursor = 0;
    doc.forEach((block, index) => { if (members.has(block.uid)) doc[index] = ordered[cursor++]; });
  }
  const footer = doc.find(block => layout.sourceDocument?.brandAssets?.some(asset => asset.position === 'bottom' && asset.id === brandAssetId(block)));
  for (let i = 0; i < incoming.length; i++) {
    if (ids[i]) continue;
    // A legacy canvas may have already deleted this source item before two-way sync existed.
    if (matches[i] >= 0 && !restore.has(i) && !previous.order[matches[i]]) continue;
    const block = incoming[i];
    const near = doc.find(item => !item.manualStyle && !brandAssetId(item) && blockType(item) === blockType(block) && item.blockId);
    const newBlock = block;
    ids[i] = newBlock.uid;
    insertBeside(doc, { ...newBlock, ...(newBlock.kind !== 'para' || near?.blockId
      ? { blockId: near?.blockId || layout.blockConfig?.[blockType(block)] || THEME_PRESETS.minimal[blockType(block)] } : {}) },
    ids.slice(0, i).reverse().find(id => id && doc.some(item => item.uid === id)),
    ids.slice(i + 1).find(id => id && doc.some(item => item.uid === id)) || footer?.uid, true);
  }
  return { ...layout, title, doc,
    sourceDocument: { ...layout.sourceDocument, ...snapshot.article, title: draftTitle, contentOrder: ids, confirmedAt: snapshot.confirmedAt } };
}

export function captureStyleSource(doc, title, forAi = false) {
  return { title: String(title || '').slice(0, 255), doc: doc.filter(sharedBlock).flatMap(block => {
    const type = blockType(block);
    if (isPhoto(block) && forAi && !/^(https?:\/\/|\/[^/])/.test(photoSource(block))) return [];
    const body = type === 'body';
    return [{ uid: block.uid, kind: body ? 'para' : block.kind, type, ...(body
      ? { html: sanitizeParaHtml(block.html ?? String(block.content || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')) }
      : { content: block.content || '', ...(block.html != null ? { html: block.html } : {}) }),
    ...(block.headingLevel ? { headingLevel: block.headingLevel } : {}),
    ...(isPhoto(block) ? { ...(block.altText !== undefined ? { altText: block.altText } : {}), src: photoSource(block), caption: block.caption || '',
      ...imageGroupMetadata(block), ...(block.galleryColumnsAutomatic ? { galleryColumnsAutomatic: true } : {}) } : {}) }];
  }) };
}

export function buildStyleTrial(layout, { source, plan, library = {}, selectionId }, force = false) {
  const candidate = materializeLayout({ source, article: {} }, plan, library);
  const styles = new Map(candidate.doc.map(block => [block.uid, block]));
  const snapshots = layout.sourceDocument?.styleBlocks || {};
  const adopted = new Map(Object.entries(candidate.sourceDocument.styleBlocks)
    .map(([id, style]) => [id, versionedStyle(style, snapshots)]));
  const isLegacyManual = block => !layout.sourceDocument?.styleTracking && (block.accent || block.spacing
    || (block.blockId && !snapshots[block.blockId] && !Object.values(THEME_PRESETS).some(preset => preset[blockType(block)] === block.blockId)));
  const preserve = block => !force && (block.manualStyle || isLegacyManual(block));
  const groupStyle = normalizeImageGroup(plan.imageGroup);
  const restyledImages = new Set(groupStyle ? imageRuns(layout.doc).flatMap(run => run.items.length > 1 && !run.styleId
    && (force || run.insetPercent == null || run.items.every(({ block }) => block.galleryColumnsAutomatic))
    && run.items.every(({ block }) => styles.has(block.uid) && !preserve(block)) ? run.items.map(({ block }) => block.uid) : []) : []);
  const doc = layout.doc.map(block => {
    const assignment = styles.get(block.uid);
    if (!assignment || blockType(block) !== blockType(assignment)) return block;
    if (preserve(block)) return block.manualStyle ? block : { ...block, manualStyle: true };
    const { manualStyle, ...next } = block;
    return { ...next, blockId: adopted.get(assignment.blockId)?.id ?? assignment.blockId, accent: null, ...(force ? { spacing: null } : {}),
      ...(restyledImages.has(block.uid) ? { galleryInsetPercent: groupStyle.insetPercent,
        ...(block.galleryColumnsAutomatic ? { galleryColumns: assignment.galleryColumns } : {}) } : {}) };
  });
  const mergedBlocks = { ...snapshots, ...Object.fromEntries([...adopted.values()].map(style => [style.id, style])) };
  const usedBlocks = new Set(doc.map(block => block.blockId));
  return { ...layout, doc, blockConfig: { ...layout.blockConfig, accent: plan.accent, body: plan.body, page: plan.page },
    sourceDocument: { ...layout.sourceDocument, styleTracking: true, styleSelectionId: selectionId,
      styleBlocks: Object.fromEntries(Object.entries(mergedBlocks).filter(([id]) => usedBlocks.has(id))),
 } };
}

export function layoutArtwork(layout, assets, brandSetId) {
  const current = new Map(layout.doc.filter(brandAssetId).map(block => [brandAssetId(block), block]));
  const next = addObservedBrandAssets({ ...layout, doc: layout.doc.filter(block => !brandAssetId(block)) }, assets);
  return { ...next, doc: next.doc.map(block => current.get(brandAssetId(block)) || block),
    sourceDocument: { ...next.sourceDocument, brandAssets: assets, brandSetId } };
}

export function addObservedBrandAssets(layout, assets) {
  if (!Array.isArray(assets) || !assets.length) return layout;
  const used = new Set(layout.doc.map(block => block.uid));
  const top = [], bottom = [];
  for (const asset of assets) {
    if (!/^[a-f0-9]{16}$/.test(asset.id || '') || !/^\/api\/wx-img\?url=/.test(asset.src || '')
      || !['top', 'bottom'].includes(asset.position)) throw Error('固定图信息无效，请重新选择');
    let uid = `brand-${asset.id}`, suffix = 1;
    while (used.has(uid)) uid = `brand-${asset.id}-${suffix++}`;
    used.add(uid);
    const block = { uid, kind: 'styled', type: 'imageCard', src: asset.src, caption: '', content: '',
      blockId: THEME_PRESETS.minimal.imageCard, accent: null };
    (asset.position === 'top' ? top : bottom).push(block);
  }
  return { ...layout, doc: [...top, ...layout.doc, ...bottom],
    sourceDocument: { ...layout.sourceDocument,
      brandAssets: assets.map(({ id, src, position }) => ({ id, src, position })) } };
}
