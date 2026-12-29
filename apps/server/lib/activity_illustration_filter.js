const ARCHIVAL = /资料图|资料照片|历史图|往[年届期]|去年|历届|示意图|配图与.*无关|仅供参考|(?:file|stock)[ _-]photo|previous (?:year|edition)/i;
const DECORATION = /(?:^|[\s/_.-])(?:favicons?|icons?|logos?|avatars?|qr[-_]?code|qr|emoji|sprite|banner|header|footer|divider|separator|share|button|spacer|pixel|placeholder)\d*(?:$|[\s/_.@-])|二维码|图标|头像|校徽|分[隔割]线|装饰图|占位图|扫码关注/i;

function excludedLabel(value) {
  return typeof value === 'string' && (ARCHIVAL.test(value) || DECORATION.test(value));
}

function excludedByCaption(block, next) {
  // A whitespace-only relative reference resolves to the article itself.
  if (typeof block.url === 'string' && !block.url.trim()) return true;
  return excludedLabel(block.alt) || excludedLabel(block.caption) || excludedLabel(block.text) ||
    (next?.type === 'caption' && excludedLabel(next.text));
}

module.exports = { excludedLabel, excludedByCaption };
