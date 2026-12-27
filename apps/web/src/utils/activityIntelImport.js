import { isXiaohongshuHost, xiaohongshuNoteUrl } from '../../../server/lib/editor_shared/xiaohongshu.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const shanghaiDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function intelFileError(file) {
  if (!file || !/\.json$/i.test(file.name) || /^credentials\.json$/i.test(file.name)) {
    return '请选择 search-external 导出的 JSON 结果文件。';
  }
  if (!file.size) return '文件为空，请重新选择。';
  if (file.size > MAX_FILE_BYTES) return '文件超过 1 MB，请缩小检索范围后重试。';
  return '';
}

function text(value, limit) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function publicationDay(value) {
  if (typeof value !== 'string') return '';
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(value.trim());
  if (!match) return '';
  const [, day, time, zone] = match;
  const date = new Date(day);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day || day.startsWith('0000')) return '';
  // A date or a timestamp without an offset already refers to the Shanghai calendar.
  if (!zone) return day;
  const instant = new Date(`${day}T${time}${zone}`);
  if (!Number.isFinite(instant.getTime())) return '';
  const formatted = shanghaiDay.format(instant);
  return /^\d{4}-\d{2}-\d{2}$/.test(formatted) ? formatted : '';
}

const privateParams = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'appmsgtoken', 'passticket', 'apikey',
  'authorization', 'auth', 'authkey', 'password', 'secret', 'clientsecret', 'cookie', 'session',
  'sessionid', 'signature', 'xamzsignature', 'xamzcredential', 'xamzsecuritytoken',
]);
const credentialText = /\bbearer\s+[\w.-]{8,}|\b(?:token|access[_-]?token|api[_-]?key|password|client[_-]?secret|authorization|cookie)["']?\s*[:=]\s*["']?[^\s"']{8,}|xsec[_-]?token["']?\s*[:=]/i;

export function parseXiaohongshuShare(value) {
  const input = value.trim();
  const match = /https?:\/\/\S+/i.exec(input);
  if (!match || (match.index && !/[\s：，。！？【（「]/.test(input[match.index - 1]))) return null;
  const address = match[0].replace(/复制后打开【小红书】.*$/, '').replace(/[，。！、）】」,.!)]+$/, '');
  const url = xiaohongshuNoteUrl(address);
  if (!url || /https?:\/\//i.test(input.slice(match.index + match[0].length))) return null;
  const prefix = input.slice(0, match.index).trim().replace(/(?:\.{3}|…+)$/, '').replace(/\s+/g, ' ');
  return { url, title: credentialText.test(prefix) ? '' : text(prefix, 255) };
}

export function xiaohongshuTitleSearch(title) {
  const keyword = title?.trim();
  if (!keyword || credentialText.test(keyword) || /https?:\/\//i.test(keyword)) return '';
  return 'https://www.xiaohongshu.com/search_result?' + new URLSearchParams({ keyword });
}

function parameterKeys(link) {
  const fragment = new URLSearchParams(link.hash.slice(1).split('?').pop());
  return [...link.searchParams.keys(), ...fragment.keys()].map(key => key.toLowerCase().replace(/[-_]/g, ''));
}

// Activity forms also accept long tracked links that the server normalizes on save.
export function reportLink(value, channel) {
  if (!/^https?:\/\/[^/?#\s]/i.test(value) || /[\r\n\t\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (channel === '小红书' || isXiaohongshuHost(url.hostname)) {
      const note = xiaohongshuNoteUrl(value);
      return note ? new URL(note) : null;
    }
    if (parameterKeys(url).includes('xsectoken')) return null;
    return url;
  } catch {
    return null;
  }
}

export function publicArticleUrl(url, channel) {
  if (url.length > 8192 || /[\s\\\p{Cc}]/u.test(url)) return '';
  const link = reportLink(url, channel);
  if (!link) return '';
  if (isXiaohongshuHost(link.hostname)) return link.href;
  // Strip session and tracking parameters locally before even prefilling a WeChat post.
  if (link.hostname === 'mp.weixin.qq.com') {
    if (link.port) return '';
    link.protocol = 'https:';
    link.hash = '';
    if (link.pathname === '/s') {
      const keys = ['__biz', 'mid', 'idx', 'sn'];
      if (!keys.every(key => link.searchParams.get(key))) return '';
      link.search = new URLSearchParams(keys.map(key => [key, link.searchParams.get(key)])).toString();
    } else if (/^\/s\/[^/]+\/?$/.test(link.pathname)) link.search = '';
    else return '';
    return link.href.length <= 2048 ? link.href : '';
  }
  if (parameterKeys(link).some(key => privateParams.has(key))) return '';
  return link.href.length <= 2048 ? url : '';
}

function candidate(item, group) {
  if (!item || typeof item.title !== 'string' || typeof item.url !== 'string') return null;
  const title = text(item.title, 255);
  const summary = text(item.snippet, 1000);
  const url = publicArticleUrl(item.url.trim());
  if (!title || !url || credentialText.test(title) || credentialText.test(summary)) return null;
  const host = new URL(url).hostname;
  const kind = item.kind ?? group ?? (host === 'mp.weixin.qq.com' ? 'wechat' : 'official');
  if (kind !== 'wechat' && kind !== 'official') return null;
  if (group && group !== kind) return null;

  const sourceId = Number.isSafeInteger(item.source_id) ? String(item.source_id) : text(item.source_id, 120);
  return {
    source: text(item.source_name, 120) || sourceId || host,
    article: {
      title, url, channel: xiaohongshuNoteUrl(url) ? '小红书' : kind === 'wechat' ? '公众号' : '官网新闻',
      summary, publishedAt: publicationDay(item.published_at),
    },
  };
}

export function parseActivityIntel(json) {
  let data;
  try {
    data = JSON.parse(json.trim());
  } catch {
    return { error: 'JSON 格式有误，请重新选择检索结果文件。' };
  }

  const articles = [];
  function collect(items, kind) {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const result = candidate(item, kind);
      if (result) articles.push(result);
    }
  }
  if (Array.isArray(data)) {
    collect(data);
  } else if (data?.collections) {
    for (const kind of ['wechat', 'official']) collect(data.collections[kind]?.items, kind);
  } else {
    collect(data?.items, data?.kind);
  }
  return articles.length ? { articles } : { error: '没有可填入的报道，请选择含标题和公开网页链接的公众号或官网检索结果。' };
}
