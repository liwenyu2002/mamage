const { normalizeUrl } = require('./activity_values');
const { hash } = require('./wechat_monitor_content');
const { excludedCandidateSources } = require('./queries/activity_assets');

function fingerprint(text) {
  if (typeof text !== 'string' || text.length > 12000) return null;
  const normalized = text.normalize('NFC').replace(/\s+/gu, '');
  // A caption, headline or summary alone is not evidence of syndication.
  return normalized.length >= 80 ? hash(normalized) : null;
}

function canonical(raw) {
  try {
    const url = new URL(normalizeUrl(raw));
    url.searchParams.sort();
    return url.href;
  } catch { return null; }
}

function keys({ url, articleId, intelId, reportKey, copyText }) {
  const address = canonical(url);
  const body = fingerprint(copyText);
  return [
    address && 'url:' + address,
    articleId && 'monitor:' + articleId,
    intelId && 'intel:' + intelId,
    reportKey && 'report:' + reportKey,
    body && 'copy:' + body,
  ].filter(Boolean);
}

async function loadExclusions(db, scope, eventIds) {
  const events = new Map();
  for (const row of await excludedCandidateSources(db, scope, eventIds)) {
    const id = Number(row.eventId);
    if (!events.has(id)) events.set(id, new Set());
    for (const key of keys(row)) events.get(id).add(key);
  }
  return events;
}

function wasExcluded(exclusions, source) {
  return Boolean(exclusions?.size && keys(source).some(key => exclusions.has(key)));
}

module.exports = { loadExclusions, wasExcluded };
