export function isXiaohongshuHost(hostname) {
  return /(^|\.)(xiaohongshu|xhslink)\.com\.?$/i.test(hostname);
}

// Keep only a public note identity, never share parameters or browser credentials.
// Check the original spelling before URL can normalize dot segments or userinfo.
export function xiaohongshuNoteUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return '';
  const path = value.split(/[?#]/, 1)[0];
  const note = /^https?:\/\/(?:www\.)?xiaohongshu\.com\/(?:explore|discovery\/item|search_result|user\/profile\/[a-f\d]{24})\/([a-f\d]{24})\/?$/i.exec(path);
  if (note) return 'https://www.xiaohongshu.com/explore/' + note[1].toLowerCase();
  const short = /^https?:\/\/xhslink\.com\/((?:[ao]\/)?[a-z\d_-]{3,64})\/?$/i.exec(path);
  if (!short || /^(?:user|profile|explore|discovery|search|search_result|login|redirect)$/i.test(short[1])) return '';
  return 'https://xhslink.com/' + short[1];
}
