import { indexArticleDescriptions, indexArticlePhotoReferences, newsPhotoUrls } from './newsPhotoSelection';
import { markdownToDoc, sanitizeParaHtml } from '../wechat/docModel';
import { articleBodyMarkdown, hasReviewCredits, normalizeReviewCredits } from './newsArticle';
import { BUILTIN_BLOCKS_BY_ID, THEME_PRESETS } from '../wechat/themes';
import { arrangeImageGroups, imageRuns, normalizeImageGroup } from '../wechat/imageGroups';
import { withDraftImageGroups, imageGroupMetadata } from './newsImageGroups';

export function workflowKey(userId, workspaceId) {
  return userId ? `mamage.wechat.workflow.v1:${userId}:${workspaceId || 'legacy'}` : null;
}
export function contentSignature(article) {
  // 归一化换行/尾随空白，避免编辑器 blur 或草稿回写产生的等义差异把内容稿判成“已修改”。
  const title = String(article?.title || '').trim();
  const markdown = String(article?.markdown || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '').replace(/\s+$/, '');
  const descriptions = (article?.photos || []).filter(photo => typeof photo.altText === 'string').map(photo => [String(photo.id), photo.altText])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(descriptions.length ? [title, markdown, descriptions] : [title, markdown]);
}
export function freezeContent(article) {
  if (!article?.markdown?.trim()) throw Error('请先完成内容稿');
  const photos = article.photos || [];
  const idFor = indexArticlePhotoReferences(photos);
  const altFor = indexArticleDescriptions(photos, idFor);
  const markdown = articleBodyMarkdown(normalizeReviewCredits(article.markdown), article.title);
  const blocks = markdownToDoc(markdown, { photosMap: Object.fromEntries(newsPhotoUrls(photos)) });
  const doc = withDraftImageGroups(blocks.map(block => {
    if (block.kind === 'para') return { uid: block.uid, kind: 'para', type: 'body',
      html: sanitizeParaHtml(block.html).replace(/<\/?(?:span|u)\b[^>]*>/gi, '') };
    const photoId = block.type === 'imageCard' && (block.photoId || idFor(block.src));
    const altText = photoId ? altFor('PHOTO:' + photoId) : undefined;
    return { uid: block.uid, kind: 'styled', type: block.type, content: block.content || '',
      ...(photoId ? { photoId } : {}),
      ...(altText !== undefined ? { altText } : {}),
      ...(block.headingLevel ? { headingLevel: block.headingLevel } : {}),
      ...(block.type === 'imageCard' ? { src: block.src, caption: block.caption || '', ...imageGroupMetadata(block) } : {}) };
  }), block => block.type === 'imageCard');
  if (!doc.length || doc.length > 120) throw Error('请将内容稿控制在 1 至 120 个内容块以内');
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
  const imageGroup = normalizeImageGroup(plan.imageGroup) || doc.filter(block => block.type === 'imageCard')
    .map(block => normalizeImageGroup(library[block.blockId]?.imageGroup)).find(Boolean) || null;
  return { title: source.title, doc: arrangeImageGroups(doc, plan.imageLayout || 'auto', imageGroup), themeKey: 'minimal',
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

function brandAssetId(block) {
  return block?.kind === 'styled' && block.type === 'imageCard'
    ? /^brand-([a-f0-9]{16})(?:-\d+)?$/.exec(block.uid)?.[1] : undefined;
}

// 排版稿 → 内容稿文字的轻量回写：只处理可可靠解析的段落/标题/图片/分隔线；
// 含整文导入（raw）块时返回 null，由界面提示"暂不支持自动回写"，避免破坏复杂原文。
export function layoutToMarkdown(doc) {
  if (!Array.isArray(doc) || !doc.length) return '';
  if (doc.some(block => block?.kind === 'raw')) return null;
  const parts = doc.map(block => {
    if (!block || brandAssetId(block)) return '';
    if (block.type === 'divider') return '---';
    if (block.type === 'imageCard') {
      const src = String(block.src || '').trim();
      if (!src) return '';
      const caption = String(block.caption || '').replace(/[[\]]/g, ' ').replace(/\s+/g, ' ').trim();
      return `![${caption}](${src})`;
    }
    const text = block.kind === 'para' ? layoutHtmlToText(block.html) : layoutHtmlToText(block.content);
    if (!text) return '';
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
const samePhoto = (a, b) => photoSource(a) === photoSource(b) && !(a.photoId && b.photoId && a.photoId !== b.photoId);
const blockText = block => layoutHtmlToText(block.html ?? block.content);
const sharedTypes = new Set(['body', 'h2', 'h3', 'quote', 'imageCard', 'divider']);
const sharedBlock = block => block?.kind !== 'raw' && !brandAssetId(block) && sharedTypes.has(blockType(block));

// Exact matches give surviving content its original ID even if nearby text is inserted or deleted.
// Pair edited blocks only between those anchors, so a new photo cannot displace an unrelated crop.
function matchContent(incoming, previous) {
  const key = block => `${blockType(block)}:${isPhoto(block) ? photoSource(block) : blockText(block)}`;
  const oldKeys = previous.map(key), used = new Set();
  const matches = incoming.map(block => {
    const at = oldKeys.findIndex((value, index) => value === key(block) && !used.has(index));
    if (at >= 0) used.add(at);
    return at;
  });
  for (let first = 0, left = -1; first < incoming.length;) {
    if (matches[first] >= 0) { left = matches[first++]; continue; }
    let end = first + 1;
    while (end < matches.length && matches[end] < 0) end++;
    const right = end < matches.length ? matches[end] : previous.length;
    for (let i = first; i < end; i++) {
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

export function mergeContentIntoLayout(snapshot, layout, useIncoming = false) {
  if (!layout?.sourceDocument?.markdown?.trim()) throw Error('这份排版稿没有可对照的内容稿，请重新选样式并试排');
  const previous = layoutContent(layout);
  const incoming = snapshot.source.doc;
  const byUid = new Map(layout.doc.map(block => [block.uid, block]));
  const matches = matchContent(incoming, previous.doc);
  const ids = matches.map(index => index >= 0 ? previous.order[index] : null);
  const deleted = new Set(previous.order.filter(id => id && !ids.includes(id)));
  const updates = new Map();
  incoming.forEach((block, index) => {
    const prior = previous.doc[matches[index]], existing = byUid.get(ids[index]);
    if (!existing) return;
    if (isPhoto(block)) {
      const replaced = !samePhoto(prior, block);
      const recaptioned = prior.caption !== block.caption;
      if (!useIncoming && ((replaced && !samePhoto(existing, prior) && !samePhoto(existing, block))
        || (recaptioned && existing.caption !== prior.caption && existing.caption !== block.caption))) {
        throw Object.assign(Error('内容稿和排版稿都修改了同一张图片或图题'), { code: 'PHOTO_EDIT_CONFLICT' });
      }
      const regrouped = prior.galleryId !== block.galleryId || prior.galleryColumns !== block.galleryColumns;
      updates.set(existing.uid, { ...existing,
        ...(recaptioned ? { caption: block.caption } : {}),
        ...(regrouped ? { galleryId: block.galleryId, galleryColumns: block.galleryColumns } : {}),
        ...(replaced ? { src: block.src, photoId: block.photoId, originalImageSrc: undefined, altText: block.altText }
          : block.altText !== prior.altText && existing.altText === prior.altText ? { altText: block.altText } : {}) });
    } else if ((prior.html ?? prior.content) !== (block.html ?? block.content)) {
      updates.set(existing.uid, { ...existing, ...(existing.kind === 'para' ? { html: block.html }
        : { content: block.content ?? blockText(block) }) });
    }
  });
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
    if (matches[i] >= 0 && layout.sourceDocument?.markdown && !previous.order[matches[i]]) continue;
    const block = incoming[i];
    const near = doc.find(item => !item.manualStyle && !brandAssetId(item) && blockType(item) === blockType(block) && item.blockId);
    const newBlock = block;
    ids[i] = newBlock.uid;
    insertBeside(doc, { ...newBlock, ...(newBlock.kind !== 'para' || near?.blockId
      ? { blockId: near?.blockId || layout.blockConfig?.[blockType(block)] || THEME_PRESETS.minimal[blockType(block)] } : {}) },
    ids.slice(0, i).reverse().find(id => id && doc.some(item => item.uid === id)),
    ids.slice(i + 1).find(id => id && doc.some(item => item.uid === id)) || footer?.uid, true);
  }
  if (doc.length > 120) throw Error('同步后内容块超过 120 个，请减少内容块');
  return { ...layout, title: snapshot.source.title, doc,
    sourceDocument: { ...layout.sourceDocument, ...snapshot.article, contentOrder: ids, confirmedAt: snapshot.confirmedAt } };
}

export function captureStyleSource(doc, title, forAi = false) {
  return { title: String(title || '').slice(0, 255), doc: doc.filter(sharedBlock).flatMap(block => {
    const type = blockType(block);
    if (isPhoto(block) && forAi && !/^(https?:\/\/|\/[^/])/.test(photoSource(block))) return [];
    const body = type === 'body';
    return [{ uid: block.uid, kind: body ? 'para' : block.kind, type, ...(body
      ? { html: sanitizeParaHtml(block.html ?? String(block.content || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')) }
      : { content: block.content || '' }),
    ...(block.headingLevel ? { headingLevel: block.headingLevel } : {}),
    ...(isPhoto(block) ? { ...(block.altText !== undefined ? { altText: block.altText } : {}), src: photoSource(block), caption: block.caption || '', ...imageGroupMetadata(block) } : {}) }];
  }) };
}

export function buildStyleTrial(layout, { source, plan, library = {}, selectionId }, force = false) {
  const candidate = materializeLayout({ source, article: {} }, plan, library);
  const styles = new Map(candidate.doc.map(block => [block.uid, block]));
  const snapshots = layout.sourceDocument?.styleBlocks || {};
  const isLegacyManual = block => !layout.sourceDocument?.styleTracking && (block.accent || block.spacing
    || (block.blockId && !snapshots[block.blockId] && !Object.values(THEME_PRESETS).some(preset => preset[blockType(block)] === block.blockId)));
  const preserve = block => !force && (block.manualStyle || isLegacyManual(block));
  const groupStyle = normalizeImageGroup(plan.imageGroup);
  const restyledImages = new Set(groupStyle ? imageRuns(layout.doc).flatMap(run => run.items.length > 1 && !run.styleId
    && (force || run.insetPercent == null)
    && run.items.every(({ block }) => styles.has(block.uid) && !preserve(block)) ? run.items.map(({ block }) => block.uid) : []) : []);
  const doc = layout.doc.map(block => {
    const assignment = styles.get(block.uid);
    if (!assignment || blockType(block) !== blockType(assignment)) return block;
    if (preserve(block)) return block.manualStyle ? block : { ...block, manualStyle: true };
    const { manualStyle, ...next } = block;
    return { ...next, blockId: assignment.blockId, accent: null, ...(force ? { spacing: null } : {}),
      ...(restyledImages.has(block.uid) ? { galleryInsetPercent: groupStyle.insetPercent } : {}) };
  });
  const mergedBlocks = { ...snapshots, ...candidate.sourceDocument.styleBlocks };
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
  if (layout.doc.length + assets.length > 120) throw Error('加入固定图后内容块超过 120 个，请减少所选图片');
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
