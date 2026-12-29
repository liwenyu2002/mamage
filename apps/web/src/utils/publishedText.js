import { marked } from 'marked';
import {
  articleLink, articleUrl, checkPublication, gallery, hidden, isPublishedPlatform, markup, onlyLinks, publishedPlatforms,
} from '../../../server/lib/editor_shared/publication.mjs';
import { isSocialChannel } from './mediaPlatforms';
import { splitArticleHeading } from './newsArticle';
import { newsPlainText } from './newsPlainText';
import { socialDeliveryText, socialNote, withTopics } from './socialNote';
import { xhsManuscriptText, xhsShareTopics } from './xhsCardText.mjs';

export { checkPublication, publishedPlatforms };

export function publishedName(platform) {
  return publishedPlatforms.find(item => item.value === platform)?.label || '其他';
}

function linkPlatform({ hostname, pathname }) {
  if (hostname === 'mp.weixin.qq.com') return 'wechat_article';
  if (hostname === 'channels.weixin.qq.com' ||
      (hostname === 'weixin.qq.com' && pathname.startsWith('/sph/'))) return 'wechat_video';
  if (hostname === 'www.xiaohongshu.com' || hostname === 'xhslink.com') return 'xiaohongshu';
  if (hostname === 't.cn' || /(^|\.)weibo\.(com|cn)$/.test(hostname)) return 'weibo';
  if (/(^|\.)(ies)?douyin\.com$/.test(hostname)) return 'douyin';
  return '';
}

// In prose, keep paired brackets (including IPv6 hosts) and stop at the
// closing delimiter of the surrounding sentence.
function sharedLinkSpan(raw) {
  let round = 0, square = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') round++;
    if (raw[i] === '[') square++;
    if (raw[i] === ')') round--;
    if (raw[i] === ']') square--;
    if (round < 0 || square < 0) return raw.slice(0, i);
  }
  return raw.replace(/[.,!;]+$/, '');
}

export function publishedLink(text) {
  const input = typeof text === 'string' ? text.trim() : '';
  const fallback = { url: '', platform: '', text: input };
  const match = articleLink.exec(input);
  if (!match) return fallback;
  const before = input.slice(0, match.index);
  if (before && !/[\s：，。！？、；（【「“("'[\p{Script=Han}]:?$/u.test(before)) return fallback;
  const candidate = match[0].replace(/复制后打开(?:小红书|抖音|$).*$/, '');
  // Prefer an intact standalone URL. Punctuation may be part of a path or query.
  const fullWidthSuffix = !before && /^（[^（）\s]+）$/.test(input.slice(candidate.length));
  const raw = candidate === input || (fullWidthSuffix && articleUrl(input)) ? input : sharedLinkSpan(candidate);
  const url = articleUrl(raw);
  if (!url) return fallback;
  // Remove the original span (including share parameters), not the shorter public URL.
  const rest = before + input.slice(match.index + raw.length);
  return { url, platform: linkPlatform(new URL(url)), text: rest.trim() };
}

export function publishedPaste(text, platform, { keepPlatform = false } = {}) {
  const link = publishedLink(text);
  const keepVideo = platform === 'xiaohongshu_video' && link.platform === 'xiaohongshu';
  let body = link.text;
  if (link.platform === 'xiaohongshu') {
    body = body.replace(/[，,]?(?:复制后|复制本条信息|复制链接)[，,]?\s*打开\s*(?:【小红书】|小红书)(?:App)?[，,]?\s*查看(?:笔记|视频|精彩内容)(?:[！!。]|(?=\s|$))/gi, '');
  } else if (link.platform === 'douyin') {
    body = body.replace(/复制链接[，,]\s*打开(?:【抖音】|抖音)[，,]\s*直接观看视频(?:[！!。]|(?=\s|$))/g, '');
  }
  if (link.url && /^[\s，。！？、；：（）【】「」“”()[\].,!;:]+$/.test(body)) body = '';
  const detected = keepPlatform || keepVideo ? '' : link.platform;
  return { url: link.url, platform: detected || platform || '', text: body.trim() };
}

export function validatePublication(input) {
  return checkPublication(input).error || '';
}

const hiddenCharacters = new RegExp(hidden, 'gu');

function stripMarkers(value) {
  return String(value || '').replace(/\r\n?/g, '\n').replace(hiddenCharacters, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

// Social delivery is already plain text. Handle pasted images and links in
// place so a single reference cannot reformat the surrounding paragraphs.
function socialReferences(source) {
  let text = '', afterImage = false;
  for (const token of marked.Lexer.lexInline(source)) {
    if (token.type === 'image') {
      // Reuse the paragraph break before a removed picture.
      afterImage = text.endsWith('\n\n');
      continue;
    }
    if (token.type === 'link' && token.raw.startsWith('[') && /^(?:https?:|mailto:|\/)/i.test(token.href)) {
      text += newsPlainText(token.raw);
    } else {
      text += afterImage ? token.raw.replace(/^\n+/, '') : token.raw;
    }
    afterImage = false;
  }
  return text;
}

function visibleText(source, format) {
  let text = format === 'plain' && source.includes('](') ? socialReferences(source) : source;
  if (format === 'markdown' || markup.test(text)) text = newsPlainText(text);
  else if (!gallery.test(text)) return text.replace(hiddenCharacters, '').trim();
  return text.replace(hiddenCharacters, '')
    .replace(/\(?(?:(?:(?:https?:)?\/\/[^/\s]+)?\/(?:api\/image|uploads)\/|data:image\/)[^\s，。！？、；）】)]*\)?|\bPHOTO:[\w-]+/gi, '')
    .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function publishedDraft(channel, content, note) {
  if (!isPublishedPlatform(channel) || !content) return null;
  let title, body;
  if (isSocialChannel(channel)) {
    const current = note || socialNote(content, channel);
    const copy = socialDeliveryText(current);
    if (channel === 'xiaohongshu' && current.xhsPages) {
      // Keep the confirmed topic footer last, including on a card-only post.
      const manuscript = xhsManuscriptText(current.xhsPages, copy.title, current.text ?? copy.body);
      title = manuscript.title;
      body = withTopics(manuscript.body, xhsShareTopics(current.hashtags), channel);
    } else {
      title = visibleText(stripMarkers(copy.title), 'plain');
      body = visibleText(stripMarkers(copy.body), 'plain');
    }
  } else {
    const markdown = stripMarkers(content.markdownText);
    const heading = splitArticleHeading(markdown);
    title = visibleText(heading?.title || stripMarkers(content.title), 'markdown');
    body = visibleText(heading?.markdownText ?? markdown, 'markdown');
  }
  if (!body || onlyLinks(body)) return null;
  // Weibo has one text field. Suggest a title without cutting it out of the post.
  if (!title) title = body.match(/^.{0,38}/u)[0];
  return { title, body, platform: channel };
}
