import { articleBodyMarkdown, articleImageSources } from './newsArticle';
import { newsPlainText } from './newsPlainText';
import { indexArticlePhotoReferences, mergeNewsPhotos } from './newsPhotoSelection';
import { parseRecordId } from './recordId';

const topicKey = topic => topic.normalize('NFKC').toLowerCase();
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TOPIC_BOUNDARY = String.raw`[\s#＃，。、！？,.!?；;：:()（）\[\]［］【】「」『』“”‘’…"']`;
const WEB_LINK = String.raw`https?://[^\s<>"、。]+`;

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
  return topicNames(String(value || '').split(/[,，、\n]+|\s+(?=[#＃])/u));
}

export function displayTopic(platform, topic) {
  return platform === 'weibo' ? `#${topic}#` : `#${topic}`;
}

function topicsInText(text, topics) {
  if (!/[#＃]/.test(text)) return [];
  const prose = topicKey(text).replace(new RegExp(WEB_LINK, 'gu'), '');
  return topics.filter(topic =>
    new RegExp(`(?<![#\\\\])#${escapeRegExp(topicKey(topic))}(?=$|${TOPIC_BOUNDARY})`, 'u').test(prose));
}

function topicPattern(topic) {
  return Array.from(topicKey(topic), char => {
    const code = char.codePointAt(0);
    if (char === ' ') return '[ 　]';
    if (code < 33 || code > 126) return escapeRegExp(char);
    return `(?:${escapeRegExp(char)}|${String.fromCodePoint(code + 0xfee0)})`;
  }).join('');
}

export function inlineTopicMatches(text, topics) {
  if (!topics.length || !/[#＃]/.test(text)) return [];
  const names = new Map(topics.map(topic => [topicKey(topic), topic]));
  const alternatives = [...topics].sort((a, b) => b.length - a.length).map(topicPattern).join('|');
  const token = new RegExp(`${WEB_LINK}|[#＃](${alternatives})([#＃]|(?=$|${TOPIC_BOUNDARY}))`, 'giu');
  const matches = [];
  let previousEnd = -1;
  for (const { 0: match, 1: name, 2: closing, index: start } of text.matchAll(token)) {
    if (!name) continue;
    const previous = text[start - 1];
    if (previous === '\\' || (previousEnd !== start && (previous === '#' || previous === '＃'))) continue;
    const topic = names.get(topicKey(name));
    if (!topic) continue;
    const end = start + match.length;
    matches.push({ topic, name, start, end, closed: Boolean(closing) });
    previousEnd = closing ? end : -1;
  }
  return matches;
}

// Repair only explicitly selected topics. Preserve the editor text, links and literal hashes.
function formatWeiboTopics(text, topics) {
  const inline = new Set();
  const insertedClosers = [];
  let formatted = '', cursor = 0;
  for (const { topic, name, start, end, closed } of inlineTopicMatches(text, topics)) {
    inline.add(topic);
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
  const formatted = platform === 'weibo' && topics.length && /[#＃]/.test(text)
    ? formatWeiboTopics(text, topics)
    : { text, inline: topicsInText(text, topics) };
  return {
    body: appendTopics(formatted.text, topics, formatted.inline, platform),
    inlineHashtags: formatted.inline,
    insertedClosers: formatted.insertedClosers || [],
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
  const body = normalize(platform === 'weibo' ? formatWeiboTopics(text, hashtags).text : text);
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

export function notePhotos(content, selection) {
  // A saved empty list means the author has explicitly removed all the pictures.
  const order = content.extra?.deliveryPhotoIds;
  const included = content.extra?.photoCoverage?.included;
  const hasCoverage = Number.isSafeInteger(included) && included >= 0;
  if (!Array.isArray(order) && included === 0) return [];
  const available = Array.isArray(order) || hasCoverage
    ? mergeNewsPhotos(content.photos || [], selection || [])
    : mergeNewsPhotos(selection || [], content.photos || []);
  const byId = new Map(available.map(p => [String(p.id), p]));
  const resolve = ids => [...new Set(ids.map(String))].map(id => byId.get(id)).filter(Boolean);
  if (Array.isArray(order)) return resolve(order);
  const idFor = indexArticlePhotoReferences(available);
  const references = articleImageSources(content.markdownText).map(idFor).filter(Boolean);
  const ordered = resolve(references.length ? references : (content.photos || []).map(p => p.id));
  return ordered.length || hasCoverage ? ordered : available;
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
  return { title: platform === 'weibo' ? '' : title, text, hashtags,
    ...formatSocialBody(text, hashtags, platform), photos: notePhotos(content, selection) };
}

export function editSocialNote(content, note, changes) {
  const next = { ...note, ...changes };
  return {
    ...content, title: next.title, markdownText: next.text, generatedHtml: '', factCheck: null,
    photos: next.photos,
    extra: { ...content.extra, plainBody: true, hashtags: next.hashtags, deliveryPhotoIds: next.photos.map(p => p.id) },
  };
}
