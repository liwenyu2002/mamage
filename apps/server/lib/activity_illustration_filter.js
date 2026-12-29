// “前往年度…” and “佩戴校徽” describe the event. Other markers in the same caption still apply.
const ARCHIVAL = /资料图|资料照片|历史图|(?<!前)往[年届期]|去年|历届|示意图|配图与.*无关|仅供参考|(?:file|stock)[ _-]photo|previous (?:year|edition)/i;
const DECORATION = /(?:^|[\s/_.-])(?:favicons?|icons?|logos?|avatars?|qr[-_]?code|qr|emoji|sprite|banner|header|footer|divider|separator|button|spacer|pixel|placeholder)\d*(?:$|[\s/_.@-])|二维码|图标|头像|(?<!佩戴)校徽|分[隔割]线|装饰图|占位图|扫码关注|^公众号logo$/i;
// In prose "share" can be a verb. Match asset names and explicit sharing controls.
const SHARE_CONTROL = /(?:^|[/_.-])share\d*(?:$|[/_.@-])|^share (?:on|to|via)\s/i;

function excludedLabel(value) {
  if (typeof value !== 'string') return false;
  // Unwrap standalone editor labels like 【LOGO】, not a parenthesis inside a caption.
  const label = value.trim().replace(/^[(（[【](.+)[)）\]】]$/, '$1');
  return ARCHIVAL.test(label) || DECORATION.test(label) || SHARE_CONTROL.test(label);
}

function excludedByCaption(block, next) {
  // A whitespace-only relative reference resolves to the article itself.
  if (typeof block.url === 'string' && !block.url.trim()) return true;
  return excludedLabel(block.alt) || excludedLabel(block.caption) || excludedLabel(block.text) ||
    (next?.type === 'caption' && excludedLabel(next.text));
}

module.exports = { excludedLabel, excludedByCaption };
