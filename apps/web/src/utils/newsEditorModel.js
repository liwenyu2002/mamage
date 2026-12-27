import { Schema } from 'prosemirror-model';
import { articleBlocks, changeArticleBlock, editedBlockReferences, normalizeReviewCredits } from './newsArticle';
import { appendArticleBlock } from '../../../server/lib/editor_shared/markdownLines.mjs';
import { sourceRanges } from './newsEditorSelection';
import { MAX_WECHAT_GROUP_PHOTOS, withDraftImageGroups } from './newsImageGroups';

const attrs = { original: { default: null } };
export const newEditorGalleryId = () => `group-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
export const newsEditorSchema = new Schema({ nodes: {
  doc: { content: 'block+', attrs: { definitions: { default: null } } },
  paragraph: { content: 'text*', group: 'block', attrs, toDOM: () => ['div', { class: 'news-edit-block news-edit-paragraph' }, 0], parseDOM: [{ tag: 'p' }, { tag: 'div' }] },
  heading: { content: 'text*', group: 'block', defining: true, attrs: { ...attrs, depth: { default: 1 } },
    toDOM: node => [`h${node.attrs.depth}`, { class: node.attrs.depth === 1 ? 'news-edit-title' : 'news-edit-subtitle' }, 0],
    parseDOM: [1, 2, 3, 4, 5, 6].map(depth => ({ tag: `h${depth}`, attrs: { depth } })) },
  photo: { content: 'text*', group: 'block', defining: true, isolating: true, attrs: { ...attrs, href: {}, displaySrc: { default: null }, altText: { default: null }, galleryId: { default: null }, galleryColumns: { default: 1 } },
    toDOM: node => ['figure', { class: 'news-edit-block news-edit-photo' },
      // Glass backdrops must not fetch a second copy of a pending or unavailable draft photo.
      ['img', { src: node.attrs.displaySrc || node.attrs.href, alt: node.attrs.altText ?? node.textContent, contenteditable: 'false', draggable: 'false', loading: 'lazy', 'data-glass-skip': '' }],
      ['figcaption', { class: 'news-edit-caption', role: 'textbox', 'aria-label': '图片说明', 'aria-multiline': 'true' }, 0]] },
  text: { group: 'inline' },
} });

export function editorDocument(markdown, altFor, displayFor) {
  const nodes = []; let gap = '', hasBlock = false;
  const empty = count => { for (let i = 0; i < count; i++) nodes.push(newsEditorSchema.nodes.paragraph.create()); };
  const blocks = articleBlocks(normalizeReviewCredits(markdown), { keepDefinitions: true });
  const definitions = [], imageTags = new Set();
  for (const block of blocks) {
    if (block.type === 'def') { definitions.push(block); continue; }
    if (block.type === 'space') { gap += block.raw; continue; }
    block.references?.forEach(ref => { if (ref.image) imageTags.add(ref.tag); });
    // Two newlines separate blocks; each additional pair represents an empty paragraph.
    empty(Math.max(0, Math.floor((gap.match(/\n/g) || []).length / 2) - (hasBlock ? 1 : 0)));
    const type = block.type === 'image' && /^(https?:\/\/|\/[^/])/.test(block.href) ? 'photo' : block.type === 'heading' ? 'heading' : 'paragraph';
    // A non-previewable image must round-trip as literal Markdown, not just its label.
    const text = block.type === 'image' && type === 'paragraph' ? block.raw.trimEnd() : block.text;
    nodes.push(newsEditorSchema.nodes[type].create({ original: block, depth: block.depth, href: block.href, altText: altFor?.(block.href) ?? null, displaySrc: displayFor?.(block.href) ?? null,
      galleryId: block.galleryId || null, galleryColumns: block.galleryColumns || 1 }, text ? newsEditorSchema.text(text) : null));
    gap = block.tail; hasBlock = true;
  }
  // The separator before a definition footer is not a blank editable paragraph.
  if (blocks.at(-1)?.type === 'def') gap = gap.replace(/\n\n$/, '');
  empty(Math.floor((gap.match(/\n/g) || []).length / 2) + (hasBlock ? 0 : 1));
  // A footnote can refer to an image even after its last visible placement is gone.
  for (const def of definitions) def.references?.forEach(ref => imageTags.delete(ref.tag));
  const docAttrs = definitions.length ? { definitions: definitions.map(def => ({
    ...def, pruneWhenUnused: imageTags.has(def.tag) && !def.tag.startsWith('^'),
  })) } : null;
  const grouped = withDraftImageGroups(nodes.map(node => ({ ...node.attrs, type: node.type.name })), block => block.type === 'photo');
  return newsEditorSchema.nodes.doc.create(docAttrs, nodes.length ? nodes.map((node, i) => node.type.name === 'photo'
    ? node.type.create({ ...node.attrs, galleryId: grouped[i].galleryId, galleryColumns: grouped[i].galleryColumns }, node.content) : node) : newsEditorSchema.nodes.paragraph.create());
}

export function editorPhotoGroups(doc) {
  const groups = []; let previousPhoto = false;
  doc.forEach((node, pos, index) => {
    if (node.type.name !== 'photo') { previousPhoto = false; return; }
    const previous = groups.at(-1);
    if (previousPhoto && node.attrs.galleryId && previous.id === node.attrs.galleryId && previous.columns === node.attrs.galleryColumns) {
      previous.items.push({ node, pos, index });
    } else groups.push({ id: node.attrs.galleryId, columns: node.attrs.galleryColumns || 1, items: [{ node, pos, index }] });
    previousPhoto = true;
  });
  return groups;
}

export function changeEditorImageGroup(state, pos, action, value) {
  const groups = editorPhotoGroups(state.doc), groupIndex = groups.findIndex(group => group.items.some(item => item.pos === pos));
  const group = groups[groupIndex];
  if (!group) return null;
  const transaction = state.tr;
  const assign = (items, id, columns) => items.forEach(item => transaction.setNodeMarkup(item.pos, null, { ...item.node.attrs, galleryId: id, galleryColumns: columns }));
  if (action === 'columns' && [1, 2, 3].includes(value)) assign(group.items, group.id || newEditorGalleryId(), value);
  else if (action === 'splitBefore' || action === 'splitAfter') {
    const at = group.items.findIndex(item => item.pos === pos) + (action === 'splitAfter' ? 1 : 0);
    if (at <= 0 || at >= group.items.length) return null;
    assign(group.items.slice(0, at), group.id || newEditorGalleryId(), group.columns);
    assign(group.items.slice(at), newEditorGalleryId(), group.columns);
  } else if (action === 'mergeNext') {
    const next = groups[groupIndex + 1], last = group.items.at(-1);
    if (!next || next.items[0].pos !== last.pos + last.node.nodeSize
      || group.items.length + next.items.length > MAX_WECHAT_GROUP_PHOTOS) return null;
    assign([...group.items, ...next.items], group.id || newEditorGalleryId(), group.columns);
  } else return null;
  return transaction.setMeta('newsEditBoundary', true);
}

export function moveEditorPhoto(state, sourceIndex, target) {
  const groups = editorPhotoGroups(state.doc);
  const groupAt = index => groups.find(group => group.items.some(item => item.index === index));
  const sourceGroup = groupAt(sourceIndex);
  if (!sourceGroup || !['move', 'group'].includes(target.mode)
    || !Number.isInteger(target.index) || target.index < 0 || target.index > state.doc.childCount) return null;
  const source = sourceGroup.items.find(item => item.index === sourceIndex);
  const destination = target.mode === 'group' ? groupAt(target.index) : null;
  if (target.mode === 'group' && (!destination || target.index === sourceIndex)) return null;
  if (destination && destination !== sourceGroup && destination.items.length >= MAX_WECHAT_GROUP_PHOTOS) return null;
  const index = target.index + (destination && target.after ? 1 : 0);
  const inPlace = index === sourceIndex || index === sourceIndex + 1;
  if (inPlace && (destination ? destination === sourceGroup : sourceGroup.items.length === 1)) return null;
  let insertPos = state.doc.content.size;
  state.doc.forEach((_, pos, i) => { if (i === index) insertPos = pos; });

  // A standalone marker stops adjacent images being automatically grouped when the draft is reopened.
  const galleryId = destination?.id || newEditorGalleryId();
  const galleryColumns = destination ? (destination.items.length > 1 ? destination.columns : 2) : 1;
  const attrs = node => ({ ...node.attrs, galleryId, galleryColumns });
  const transaction = state.tr;
  destination?.items.forEach(item => {
    if (item.index !== sourceIndex && (item.node.attrs.galleryId !== galleryId || item.node.attrs.galleryColumns !== galleryColumns)) {
      transaction.setNodeMarkup(item.pos, null, attrs(item.node));
    }
  });
  if (!inPlace && sourceIndex > 0 && sourceIndex + 1 < state.doc.childCount) {
    const left = transaction.doc.child(sourceIndex - 1), right = transaction.doc.child(sourceIndex + 1);
    // Removing a separator must not turn its two formerly separate neighbors into an inferred group.
    if ([left, right].every(node => node.type.name === 'photo' && !node.attrs.galleryId)) {
      transaction.setNodeMarkup(source.pos - left.nodeSize, null, { ...left.attrs, galleryId: newEditorGalleryId(), galleryColumns: 1 });
    }
  }
  transaction.delete(source.pos, source.pos + source.node.nodeSize);
  transaction.insert(transaction.mapping.map(insertPos), source.node.type.create(attrs(source.node), source.node.content));
  return transaction.setMeta('newsEditBoundary', true);
}

export function editorBlockStyle(state) {
  const styles = new Set();
  state.doc.nodesBetween(state.selection.from, state.selection.to, node => {
    if (node.type.name === 'photo') { styles.add('photo'); return false; }
    if (node.isTextblock) styles.add(node.type.name === 'heading' ? `h${node.attrs.depth}` : 'paragraph');
  });
  return styles.size === 1 ? [...styles][0] : '';
}

export function setEditorBlockStyle(style) {
  return (state, dispatch) => {
    if (!['paragraph', 'h1', 'h2', 'h3'].includes(style)) return false;
    const type = style === 'paragraph' ? newsEditorSchema.nodes.paragraph : newsEditorSchema.nodes.heading;
    const depth = style === 'paragraph' ? null : Number(style.slice(1));
    const transaction = state.tr;
    state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
      if (node.type.name === 'photo') return false;
      if (node.isTextblock && (node.type !== type || (depth && node.attrs.depth !== depth))) transaction.setNodeMarkup(pos, type, { original: null, ...(depth ? { depth } : {}) });
    });
    if (!transaction.docChanged) return false;
    dispatch?.(transaction.setMeta('newsEditBoundary', true).scrollIntoView());
    return true;
  };
}

// ProseMirror shares unchanged nodes across edits. Reuse their parsed references
// while the document's definitions are the same, without retaining old drafts.
const editedReferences = new WeakMap();
function blockReferences({ node, block, raw }, definitions) {
  if (block === node.attrs.original || block.type === 'image' || !raw.includes('[')) return block.references || [];
  const cached = editedReferences.get(node);
  if (cached?.definitions === definitions) return cached.references;
  const references = editedBlockReferences(raw, definitions);
  editedReferences.set(node, { definitions, references });
  return references;
}

function withDefinitions(entries, definitions) {
  if (!definitions) return entries.map(entry => entry.raw).join('\n\n');
  const used = new Set();
  if (definitions.some(def => def.pruneWhenUnused)) {
    for (const entry of entries) {
      for (const ref of blockReferences(entry, definitions)) used.add(ref.tag);
    }
  }
  // Only prune definitions known to have supplied a removed image. A surviving
  // text link, inline image or second placement can still need the same label.
  const kept = definitions.filter(def => !def.pruneWhenUnused || used.has(def.tag));
  // Leave definitions before their following blocks. Moving them past a
  // same-named definition in a quote can change which image Marked resolves.
  // Public articleBlocks() skips definitions but counts indented footnote
  // continuations as code. Keep selection offsets in that coordinate system.
  let next = 0, continuationLength = 0, changedFence = false;
  const parts = entries.map(entry => {
    const original = entry.node.attrs.original;
    let prefix = '';
    while (next < kept.length && kept[next].id < original?.id) {
      const def = kept[next++];
      prefix += def.raw;
      continuationLength += def.continuationLength || 0;
    }
    if ((entry.raw.includes('~~~') || entry.raw.includes('```')) && entry.raw !== original?.raw.trimEnd()) changedFence = true;
    entry.start += continuationLength;
    return prefix + entry.raw;
  });
  const body = parts.join('\n\n');
  if (next === kept.length) return body;
  let footer = kept.slice(next).map(def => def.raw).join('');
  if (kept.at(-1) !== definitions.at(-1)) footer = footer.trimEnd();
  // Only a newly edited fence can swallow a previously parsed footer.
  if (changedFence) return appendArticleBlock(body, footer);
  return body ? body + '\n\n' + footer : footer;
}

export function editorMarkdown(doc, { omitPos } = {}) {
  const entries = []; let offset = 0;
  doc.forEach((node, pos) => {
    if (pos === omitPos) return;
    const original = node.attrs.original, text = node.textContent;
    const kind = node.type.name === 'photo' ? 'image' : node.type.name;
    const block = original?.text === text && original.type === kind && (kind !== 'heading' || original.depth === node.attrs.depth)
      && (kind !== 'image' || (original.href === node.attrs.href && (original.galleryId || null) === node.attrs.galleryId && (original.galleryColumns || 1) === node.attrs.galleryColumns)) ? original : changeArticleBlock({
      type: kind, depth: node.attrs.depth, href: node.attrs.href, galleryId: node.attrs.galleryId, galleryColumns: node.attrs.galleryColumns, tail: '',
    }, kind === 'heading' || kind === 'image' ? text.replace(/[\r\n]+/g, ' ') : text, original);
    const raw = block.raw.trimEnd();
    entries.push({ node, pos, block, raw, start: offset }); offset += raw.length + 2;
  });
  return { markdown: withDefinitions(entries, doc.attrs.definitions), entries };
}

export function editorSelection(doc, selection) {
  const { markdown, entries } = editorMarkdown(doc), { from, to } = selection;
  const ranges = [];
  entries.forEach(({ node, pos, block, raw, start }) => {
    const a = Math.max(0, from - pos - 1), b = Math.min(node.textContent.length, to - pos - 1);
    if (b < a || (from !== to && b === a)) return;
    if (node.type.name === 'photo') {
      if (from >= pos + 1 && to <= pos + 1 + node.textContent.length) {
        let offset = 0;
        const parsed = articleBlocks(markdown).find(item => { const match = offset === start; offset += item.raw.length; return match; });
        if (parsed) ranges.push({ uid: `b-${parsed.id}`, start: a, end: b });
      }
    } else {
      const textStart = start + (block.type === 'heading' ? raw.indexOf(block.text) : 0);
      ranges.push(...sourceRanges(markdown, textStart + a, textStart + b));
    }
  });
  return { ...(ranges.length === 1 ? ranges[0] : {}), ranges, markdown, text: from === to ? '' : doc.textBetween(from, to, '\n') };
}
