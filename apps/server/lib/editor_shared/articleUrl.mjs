/* global URLSearchParams */
import { isXiaohongshuHost, xiaohongshuNoteUrl } from './xiaohongshu.mjs';

const privateParams = new Set([
  'xsectoken', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'appmsgtoken', 'passticket', 'apikey',
  'authorization', 'auth', 'authkey', 'password', 'secret', 'clientsecret', 'cookie', 'session',
  'sessionid', 'ma', 'signature', 'xamzsignature', 'xamzcredential', 'xamzsecuritytoken',
]);
const xiaohongshuOnly = new Set(['xsectoken']);

export function hasPrivateParams(value, keys = privateParams) {
  const start = value.search(/[?#]/);
  if (start < 0) return false;
  // Inspect the query and all fragment routes, including encoded redirect parameters.
  const params = value.slice(start + 1).replace(/[?#;]|%3f|%23|%26/gi, '&');
  for (const key of new URLSearchParams(params).keys()) {
    const name = key.split('=', 1)[0].trim().toLowerCase().replace(/[-_]/g, '');
    if (keys.has(name)) return true;
  }
  return false;
}

function parseReportLink(value, channel, publicOnly) {
  // Check raw userinfo before URL normalizes even an empty '@' away.
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\s]+(?:[/?#]|$)/i.test(value) ||
      /[\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (channel === '小红书' || isXiaohongshuHost(url.hostname)) {
      const note = xiaohongshuNoteUrl(value);
      return note ? new URL(note) : null;
    }
    const blocked = publicOnly && url.hostname !== 'mp.weixin.qq.com' ? privateParams : xiaohongshuOnly;
    return hasPrivateParams(value, blocked) ? null : url;
  } catch {
    return null;
  }
}

// Activity forms also accept long tracked links that the server normalizes on save.
export function reportLink(value, channel) {
  return parseReportLink(value, channel, false);
}

export function publicArticleUrl(url, channel) {
  if (typeof url !== 'string' || url.length > 8192 || /\s/.test(url)) return '';
  const link = parseReportLink(url, channel, true);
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
    return link.href.length <= 2048 && !hasPrivateParams(link.href) ? link.href : '';
  }
  return link.href.length <= 2048 ? url : '';
}
