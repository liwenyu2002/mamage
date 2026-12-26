export const PLACEHOLDER_IMAGE = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">'
  + '<rect width="640" height="360" fill="#e3e7ec"/>'
  + '<circle cx="320" cy="150" r="34" fill="#f7f8fa"/>'
  + '<path d="M80 320 L240 190 L400 280 L520 220 L570 320 Z" fill="#b9c1cc"/>'
  + '<path d="M180 320 L300 230 L430 320 Z" fill="#c9d0da"/>'
  + '<text x="320" y="70" text-anchor="middle" font-family="PingFang SC, sans-serif" font-size="26" fill="#8a94a3">占位图 · 点击即可换图</text>'
  + '</svg>'
);

export const PREVIEW_IMG = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#d8dce2"/><circle cx="120" cy="80" r="28" fill="#f5f6f8"/><path d="M40 150 L120 90 L190 140 L240 110 L290 150 Z" fill="#b8bfc9"/></svg>');

// Both URLs occur in saved layouts. Edited and imported image data URLs are real content.
export function isPlaceholderImage(src) {
  return !src || src === PLACEHOLDER_IMAGE || src === PREVIEW_IMG;
}

export function layoutPhotoCropRecovery(block) {
  const src = String(block.src || '').trim();
  const local = !isPlaceholderImage(src) && /^(?:data:image\/|blob:)/i.test(src);
  if (local) return '请先把裁切版本保存到图库并在画布中换图' + (block.imgStyle?.aspect ? '，再将图片比例设为「原图」。' : '。');
  return block.imgStyle?.aspect ? '请将画布图片比例设为「原图」；如需保留裁切，请使用已保存到图库的裁切照片。' : '';
}
