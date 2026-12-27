import { hasPrivateParams, publicArticleUrl } from './articleUrl.mjs';

export const publishedPlatforms = [
  { value: 'wechat_article', label: '公众号' },
  { value: 'xiaohongshu', label: '小红书' },
  { value: 'weibo', label: '微博' },
  { value: 'press_release', label: '新闻稿' },
  { value: 'report_brief', label: '工作简报' },
  { value: 'wechat_video', label: '视频号' },
  { value: 'douyin', label: '抖音' },
  { value: 'xiaohongshu_video', label: '小红书视频' },
  { value: 'other', label: '其他' },
];

export function isPublishedPlatform(platform) {
  return publishedPlatforms.some(item => item.value === platform);
}

export const gallery = /\/(?:api\/image|uploads)\/|\bPHOTO:[\w-]+|data:image\//i;
export const hidden = /(?![\t\r\n\u200d])[\p{Cc}\p{Cf}\p{Cs}\ufffc]/u;
export const markup = /<!--|<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>|!\[[^[\]\n]*\]\s*(?:\(|\[)/i;

export const articleLink = /https?:\/\/[^\s<>"'，。！？、；：（）【】「」“”]+/i;
const inlineLinks = new RegExp(articleLink, 'gi');

export function articleUrl(value) {
  return gallery.test(value) ? '' : publicArticleUrl(value);
}

function validDay(day) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function onlyLinks(body) {
  if (!/https?:\/\//i.test(body)) return false;
  const rest = body.replace(/https?:\/\/[^\s，。！？、；）】]+/gi, '');
  return !/[^\s\p{P}<>\u200d]/u.test(rest);
}

// Inline references are stored verbatim, so even credentials normally stripped
// from WeChat and Xiaohongshu originals must be rejected here.
function privateReference(text) {
  for (const [url] of text.matchAll(inlineLinks)) {
    if (/^https?:\/\/[^/?#]*@/i.test(url) || hasPrivateParams(url)) return true;
  }
  return false;
}

const fields = new Set(['platform', 'title', 'body', 'url', 'publishedOn']);

export function checkPublication(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: '请填写已发表的文稿' };
  if (Object.keys(input).some(key => !fields.has(key))) return { error: '请只提交文稿和原文信息' };
  const { platform, title, body, url = '', publishedOn = '' } = input;
  if (!isPublishedPlatform(platform)) return { error: '请选择发表平台' };
  if (typeof title !== 'string' || !title.trim()) return { error: '请填写标题' };
  if (title.length > 160) return { error: '标题不能超过 160 字' };
  if (typeof body !== 'string' || !body.trim()) return { error: '请填写已发表的正文' };
  if (body.length > 20000) return { error: '正文不能超过 20000 字' };
  if ([title, body].some(text => hidden.test(text) || !/[^\s\p{Cf}]/u.test(text) || markup.test(text) || gallery.test(text))) {
    return { error: '请只填写纯文本，去掉图片、标签和隐藏字符' };
  }
  if (onlyLinks(body)) return { error: '请填写正文，不能只有链接' };
  const original = typeof url === 'string' && url.length <= 2048 && url ? articleUrl(url) : '';
  if ((url !== '' && !original) || privateReference(title) || privateReference(body)) {
    return { error: '请填写不含账号或密码的 HTTP(S) 原文链接，最多 2048 字符' };
  }
  if (typeof publishedOn !== 'string' || (publishedOn && !validDay(publishedOn))) return { error: '请填写有效的发表日期（YYYY-MM-DD）' };
  return { value: { platform, title: title.trim(), body: body.trim().replace(/\r\n?/g, '\n'), url: original, publishedOn } };
}
