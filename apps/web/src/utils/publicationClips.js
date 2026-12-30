import { appendExcerpt } from './newsExcerpt';
import { sharedActivityText } from './newsSourceLinks.js';

// This is a private clipping in the editor's draft. Only the chosen text goes
// to the writer. Links, publication dates and tracking fields stay out of it.
const field = kind => kind === 'style' ? 'referenceArticle' : 'sourceMaterial';

export function publicationClip(source, kind) {
  const title = source.title?.trim() || '';
  const text = source.body.trim();
  if (!text) throw Error('请选择有文字的段落');
  const includeTitle = kind === 'material' && !source.omitTitle && title && !text.startsWith(title);
  return {
    kind, platform: source.platform, platformName: source.platformName, title,
    ...(kind === 'material' && source.omitTitle && { omitTitle: true }),
    publishedOn: source.publishedOn || '', url: source.url || '',
    text: includeTitle ? appendExcerpt(title, text) : text,
  };
}

// Drop a citation without guessing which instance to delete after hand edits.
function findFragment(value, text) {
  if (!text) return -1;
  const block = '\n' + value + '\n';
  const needle = '\n' + text + '\n';
  const at = block.indexOf(needle);
  return at !== -1 && block.indexOf(needle, at + 1) < 0 ? at : -1;
}

export function addPublicationClip(draft, source, kind) {
  const key = field(kind);
  const clip = publicationClip(source, kind);
  const before = draft[key] || '';
  // Compare restored drafts using the same line endings as stored publications.
  const lines = text => '\n' + text.replace(/\r\n?/g, '\n') + '\n';
  if (lines(before).includes(lines(clip.text)) || sharedActivityText(draft, clip)) {
    throw Error(kind === 'style' ? '文风范文中已有这段文字' : '写作材料中已有这段文字');
  }
  const value = appendExcerpt(before, clip.text);
  if (value.length > 20000) throw Error('加入后超过 20000 字，请只选需要的段落');
  clip.separator = value.slice(before.length, value.length - clip.text.length);
  const clips = (draft.publicationClips || []).filter(prev => prev.kind !== kind || prev.text !== clip.text);
  return { ...draft, [key]: value, publicationClips: [...clips, clip] };
}

export function dropPublicationClip(draft, clip) {
  const key = field(clip.kind);
  const value = draft[key] || '';
  const at = sharedActivityText(draft, clip) ? -1 : findFragment(value, clip.text);
  const end = at + clip.text.length;
  const remaining = draft.publicationClips.filter(item => item !== clip);
  // Preserve any line breaks the editor had typed before adding this excerpt.
  const prefix = value.slice(0, at);
  const suffix = value.slice(end);
  const separator = ['\n', '\n\n'].includes(clip.separator) ? clip.separator : '';
  const removeBefore = prefix.endsWith(separator) ? separator.length : 0;
  const next = at === 0 && remaining.find(item => item.kind === clip.kind && item.separator === '\n\n' &&
    suffix.startsWith('\n\n' + item.text));
  const text = at < 0 ? value : value.slice(0, at - removeBefore) + (next ? suffix.slice(2) : suffix);
  return { ...draft, [key]: text, publicationClips: remaining, kept: at < 0 && !!value };
}

export function makePublishedWechatDraft(source) {
  const { sourceMaterial, publicationClips } = addPublicationClip({}, source, 'material');
  return {
    selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article', selectedPhotos: [],
    formValues: { sourceMaterial }, publicationClips, channelContent: {},
  };
}

// Only separate a title we can still attribute to one intact excerpt. In
// particular, never turn the first line of someone's interview notes into a title.
export function publicationManuscript(material, clips) {
  const clip = clips.find(item => item.kind === 'material' && item.text === material);
  if (!clip?.title || clip.omitTitle || !material.startsWith(clip.title + '\n')) return null;
  const body = material.slice(clip.title.length).replace(/^\n+/, '');
  return body.trim() ? { title: clip.title, body } : null;
}

// Published excerpts are plain text. A mixed document can also have the
// editor's own Markdown, so escape only intact, uniquely identified blocks.
export function formatPublicationExcerpts(material, clips, format) {
  const spans = [];
  for (const clip of clips) {
    if (clip.kind !== 'material') continue;
    const start = findFragment(material, clip.text);
    if (start >= 0) spans.push({ start, text: clip.text });
  }
  if (!spans.length) return material;
  let out = '', cursor = 0;
  for (const { start, text } of spans.sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    out += material.slice(cursor, start) + format(text);
    cursor = start + text.length;
  }
  return out + material.slice(cursor);
}
