import { articleBodyMarkdown, articleImages } from './newsArticle';
import { newsPlainText } from './newsPlainText';
import { indexArticlePhotoReferences, mergeNewsPhotos, NEWS_PHOTO_LIMIT, normalizeNewsPhoto } from './newsPhotoSelection';
import { parseRecordId } from './recordId';
import { normalizeXhsPages, xhsPhotoIds } from './xhsPages.mjs';

const topicKey = topic => topic.normalize('NFKC').toLowerCase();
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TOPIC_BOUNDARY = String.raw`\s#＃，。、！？,.!?；;：:()（）\[\]［］【】「」『』“”‘’…"'`;
const TOPIC_WORD = String.raw`[^${TOPIC_BOUNDARY}\\]+`;
const WEB_LINK = String.raw`https?://[^\s<>"，。、！？；）】]+`;

export function topicNames(values) {
  const result = new Map();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string') continue;
    const topic = value.trim().replace(/^[#＃]+|[#＃]+$/gu, '').trim();
    if (!topic || /[\r\n]/.test(topic)) continue;
    const key = topicKey(topic);
    if (!result.has(key)) result.set(key, topic);
  }
  return [...result.values()];
}

export function parseTopics(value) {
  return topicNames(String(value || '').split(/[,，、\n]+|\s+(?=[#＃])|[#＃]{2}/u));
}

export function displayTopic(platform, topic) {
  return platform === 'weibo' ? `#${topic}#` : `#${topic}`;
}

function topicPattern(topic) {
  return Array.from(topicKey(topic), char => {
    const code = char.codePointAt(0);
    if (char === ' ') return '[ \u3000]';
    if (code < 33 || code > 126) return escapeRegExp(char);
    return `(?:${escapeRegExp(char)}|${String.fromCodePoint(code + 0xfee0)})`;
  }).join('');
}

export function inlineTopicMatches(text, topics) {
  if (!topics.length || !/[#＃]/.test(text)) return [];
  const names = new Map(topics.map(topic => [topicKey(topic), topic]));
  const alternatives = [...topics].sort((a, b) => b.length - a.length).map(topicPattern).join('|');
  // Consume complete tags even when unselected. In #迎新#校园 the second hash
  // belongs to 迎新, while in #迎新##校园# the third opens a new tag.
  // Don't extend a spaced name through prose into the next complete tag.
  const closer = String.raw`(?:\[话题\])?[#＃]`;
  const spaced = `(?:[ \u3000]+${TOPIC_WORD})+(?![#＃]${TOPIC_WORD}${closer})`;
  const closedName = `${TOPIC_WORD}(?:${spaced})?(?=${closer})`;
  const literal = String.raw`\\[#＃]+|[#＃]{2,}`;
  const token = new RegExp(`${WEB_LINK}|${literal}|[#＃](${closedName}|${alternatives})(${closer}|(?=$|[${TOPIC_BOUNDARY}]))`, 'giu');
  const matches = [];
  for (const { 0: match, 1: base, 2: closing, index: start } of text.matchAll(token)) {
    if (!base) continue;
    // Keep the literal [话题] in delivery and match the full span for removal.
    const name = closing.length > 1 ? match.slice(1, -1) : base;
    const topic = names.get(topicKey(name)) ?? (name !== base ? names.get(topicKey(base)) : undefined);
    if (topic) matches.push({ topic, name, start, end: start + match.length, closed: Boolean(closing) });
  }
  return matches;
}

// Repair only explicitly selected topics. Preserve the editor text, links and literal hashes.
function formatInlineTopics(text, topics, platform) {
  const inline = new Set();
  const insertedClosers = [];
  let formatted = '', cursor = 0;
  for (const { topic, name, start, end, closed } of inlineTopicMatches(text, topics)) {
    inline.add(topic);
    if (platform !== 'weibo') continue;
    // Keep offsets in the delivered body. The editor still has the author's original text.
    if (!closed) insertedClosers.push(end + insertedClosers.length);
    formatted += text.slice(cursor, start) + displayTopic('weibo', name);
    cursor = end;
  }
  return { text: formatted + text.slice(cursor), inline: topics.filter(topic => inline.has(topic)), insertedClosers };
}

function appendTopics(text, topics, inline, platform) {
  const inBody = new Set(inline);
  const footer = topics.filter(topic => !inBody.has(topic)).map(topic => displayTopic(platform, topic)).join(' ');
  if (!text.trim()) return footer;
  if (!footer) return text;
  const separator = /(?:\r?\n){2}$/.test(text) ? '' : /\r?\n$/.test(text) ? '\n' : '\n\n';
  return text + separator + footer;
}

function formatSocialBody(text, topics, platform) {
  const formatted = formatInlineTopics(text, topics, platform);
  return {
    body: appendTopics(formatted.text, topics, formatted.inline, platform),
    inlineHashtags: formatted.inline,
    insertedClosers: formatted.insertedClosers,
  };
}

export function withTopics(text, topics, platform) {
  return formatSocialBody(String(text || ''), topicNames(topics), platform).body;
}

// Pass the current socialNote to get the exact fields used by preview, copy and ZIP.
export function socialDeliveryText(note) {
  return { title: note.title, body: note.body };
}

export function restoreSocialDeliveryText(note, platform, deliveryBody) {
  if (typeof deliveryBody !== 'string') return null;
  const normalize = text => text.replace(/\r\n?/g, '\n');
  const sameText = (a, b) => a.replace(/\n+$/, '') === b.replace(/\n+$/, '');
  const imported = normalize(deliveryBody);
  const delivered = normalize(note.body);
  const { title, text, hashtags } = note;
  if (sameText(imported, delivered)) return { title, text, hashtags };

  // A plain TXT has no provenance record. Only recover edited footers when
  // the body still matches this draft and the footer is a subset we emitted.
  const inline = new Set(note.inlineHashtags);
  const footer = hashtags.filter(tag => !inline.has(tag));
  if (!footer.length) return null;
  const body = normalize(platform === 'weibo' ? formatInlineTopics(text, hashtags, platform).text : text);
  if (sameText(imported, body)) return { title, text, hashtags: hashtags.filter(tag => inline.has(tag)) };
  const footerText = footer.map(tag => displayTopic(platform, tag)).join(' ');
  const prefix = delivered.slice(0, -footerText.length);
  if (!imported.startsWith(prefix)) return null;
  let remaining = imported.slice(prefix.length).replace(/\n+$/, '');
  for (const tag of footer) {
    const printed = displayTopic(platform, tag);
    if (remaining === printed || remaining.startsWith(printed + ' #')) {
      inline.add(tag);
      remaining = remaining.slice(printed.length + 1);
    }
  }
  return remaining ? null : { title, text, hashtags: hashtags.filter(tag => inline.has(tag)) };
}

const hasDesign = pages => pages?.some(page => page.kind !== 'photo');

function sharePhotos(saved, current) {
  return saved.length === current.length && current.every((p, i) =>
    saved[i] && Object.keys(p).every(key => p[key] === saved[i][key])) ? saved : current;
}

export function resolveNotePhotos(content, selection = [], pages = normalizeXhsPages(content.extra?.xhsPages)) {
  // A saved empty list means the author has explicitly removed all the pictures.
  const design = hasDesign(pages);
  const savedOrder = content.extra?.deliveryPhotoIds;
  const sources = design ? xhsPhotoIds(pages) : null;
  const order = design && (!Array.isArray(savedOrder) || sources.length !== savedOrder.length ||
    sources.some((id, i) => id !== savedOrder[i])) ? sources : savedOrder;
  const hasOrder = Array.isArray(order);
  const included = content.extra?.photoCoverage?.included;
  const hasCoverage = Number.isSafeInteger(included) && included >= 0;
  if ((!hasOrder && included === 0) || (hasOrder && !order.length)) {
    return { photos: [], deliveryPhotoIds: hasOrder ? order : [] };
  }
  // When the draft already supplies every slot, selection cannot override it.
  // Keep the array shared across text edits only if normalization changed nothing.
  const saved = Array.isArray(content.photos) ? content.photos : [];
  if (hasOrder && saved.length === order.length && saved.length <= NEWS_PHOTO_LIMIT) {
    const current = mergeNewsPhotos(saved);
    if (current.length === order.length && current.every((p, i) => String(p.id) === String(order[i]))) {
      return { photos: sharePhotos(saved, current), deliveryPhotoIds: order };
    }
  }
  // The limit applies to the post, not the combined pool of draft and reference photos.
  const byId = new Map();
  for (const candidate of [...saved, ...(selection || [])]) {
    const photo = normalizeNewsPhoto(candidate);
    if (photo && !byId.has(photo.id)) byId.set(photo.id, photo);
  }
  let deliveryPhotoIds = order;
  if (!hasOrder) {
    const images = content.extra?.plainBody ? [] : articleImages(content.markdownText);
    const ids = new Set();
    if (images.length) {
      const idFor = indexArticlePhotoReferences([...byId.values()]);
      for (const { href, caption } of images) {
        const id = idFor(href) || parseRecordId(/^PHOTO:(\d+)$/.exec(href)?.[1]);
        if (!id || ids.has(id)) continue;
        ids.add(id);
        const photo = byId.get(id);
        if (photo && caption !== undefined) byId.set(id, { ...photo, caption, manuscriptCaption: caption });
      }
    } else if (saved.length) {
      for (const photo of saved) {
        const id = parseRecordId(photo?.id);
        if (id) ids.add(id);
      }
    } else if (!hasCoverage && content.sourceJobId && !content.manual && !content.extra?.plainBody) {
      // Only pre-coverage generated posts without any placement information used the whole selection.
      for (const id of byId.keys()) ids.add(id);
    }
    deliveryPhotoIds = [...ids];
  }
  // A collage can reference several sources but occupies only one page.
  const photos = design ? order.map(id => byId.get(id)).filter(Boolean)
    : [...new Set(deliveryPhotoIds.map(parseRecordId))].map(id => byId.get(id)).filter(Boolean).slice(0, NEWS_PHOTO_LIMIT);
  return { photos: design ? sharePhotos(saved, photos) : photos, deliveryPhotoIds };
}

export function notePhotos(content, selection) {
  return resolveNotePhotos(content, selection).photos;
}

function withoutRepeatedHeadline(markdown, title) {
  const blankLines = /^(?:[ \t]*\r?\n)+/;
  const first = markdown.replace(blankLines, '');
  const end = first.search(/\r?\n/);
  const line = end < 0 ? first : first.slice(0, end);
  if (/^(?: {4}|\t)/.test(line) || line.trim() !== title.trim()) return markdown;
  return end < 0 ? '' : first.slice(end).replace(blankLines, '');
}

export function weiboTextWithTitle(text, title) {
  if (!title.trim() || withoutRepeatedHeadline(text, title) !== text) return text;
  return [title, text].filter(Boolean).join('\n\n');
}

export function socialNote(content, platform, selection) {
  const title = String(content.title || '');
  const literal = content.extra?.plainBody === true;
  const raw = String(content.markdownText || '');
  let markdown = literal || content.manual ? raw : articleBodyMarkdown(raw, title);
  if (!literal && !content.manual && title.trim() &&
      (parseRecordId(content.sourceJobId) || Number.isSafeInteger(content.extra?.photoCoverage?.included))) {
    markdown = withoutRepeatedHeadline(markdown, title);
  }
  let text = literal ? raw : newsPlainText(markdown);
  const hashtags = topicNames(content.extra?.hashtags);
  // A microblog has a single text box. Keep an existing headline when converting old rich drafts.
  if (!literal && platform === 'weibo') text = weiboTextWithTitle(text, title);
  const rawPages = platform === 'xiaohongshu' ? content.extra?.xhsPages : undefined;
  const pages = normalizeXhsPages(rawPages);
  const invalid = rawPages !== undefined && !pages;
  const { photos, deliveryPhotoIds } = invalid ? { photos: [], deliveryPhotoIds: [] }
    : resolveNotePhotos(content, selection, pages);
  const missingPhotoIds = [], missingPhotoPositions = [];
  if (deliveryPhotoIds.length) {
    const available = new Set(photos.map(photo => String(photo.id)));
    deliveryPhotoIds.forEach((id, index) => {
      if (available.has(String(id))) return;
      missingPhotoIds.push(id);
      missingPhotoPositions.push(index + 1);
    });
  }
  return { platform, title: platform === 'weibo' ? '' : title, text, hashtags,
    ...(hasDesign(pages) && { xhsPages: pages }), ...(invalid && { xhsPagesInvalid: true }),
    ...formatSocialBody(text, hashtags, platform), photos, deliveryPhotoIds, missingPhotoIds, missingPhotoPositions };
}

export function editSocialNote(content, note, changes = {}) {
  const next = { ...note, ...changes };
  const xhs = note.platform === 'xiaohongshu';
  const selecting = Array.isArray(changes.photos);
  const extra = { ...content.extra, plainBody: true, hashtags: next.hashtags };
  let photos = next.photos;
  // An explicit page edit owns the source order, even while some are missing.
  if (xhs && changes.xhsPages !== undefined) {
    const pages = normalizeXhsPages(changes.xhsPages);
    if (!pages) return content;
    if (hasDesign(pages)) extra.xhsPages = pages;
    else {
      delete extra.xhsPages;
      extra.deliveryPhotoIds = pages.length ? xhsPhotoIds(pages) : (changes.photos || []).map(p => p.id);
    }
    const resolved = resolveNotePhotos({ photos, extra }, [], pages);
    photos = resolved.photos;
    extra.deliveryPhotoIds = resolved.deliveryPhotoIds;
  } else if (xhs && note.xhsPagesInvalid && !selecting) {
    // Keep the original records recoverable until an explicit replacement.
    photos = content.photos;
  } else {
    if (xhs && !selecting && note.xhsPages) extra.xhsPages = note.xhsPages;
    else delete extra.xhsPages;
    const order = note.xhsPages ? note.deliveryPhotoIds : extra.deliveryPhotoIds ?? note.deliveryPhotoIds;
    extra.deliveryPhotoIds = !selecting && Array.isArray(order) ? order : photos.map(p => p.id);
  }
  return {
    ...content, title: next.title, markdownText: next.text, generatedHtml: '', factCheck: null,
    photos, extra,
  };
}
