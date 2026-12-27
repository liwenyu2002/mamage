const { date: validDate, id: articleId, normalizeUrl } = require('../activity_values');
const { seriesLabel, seriesQuery } = require('../activity_web_policy');
const { parsed } = require('../wechat_monitor_content');

const BATCH = 4;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

function authorized(scope, keys) {
  if (typeof scope !== 'string' || !/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) ||
      !Array.isArray(keys) || !keys.length) return false;
  for (const key of keys) if (!digest(key)) return false;
  return true;
}

// The feed importer stores canonical links. Never forward extra query parameters
// or turn a changed link back into the original during approval.
function reference(url, feed) {
  if (!digest(feed?.version) || typeof url !== 'string' || !/^https:\/\/mp\.weixin\.qq\.com\/s(?:\/[^/?#]|\?)/.test(url)) return null;
  try {
    if (normalizeUrl(url) === url) return { id: articleId(feed.id), version: feed.version };
  } catch { /* Invalid article or identifier. */ }
  return null;
}

// A manual series folder gives us a possible alias, never evidence of a match.
// Only reuse a name also published as a series by a current public feed. The
// date-indexed subquery bounds this optional look-up even on large workspaces.
async function publishedSeriesQuery(db, { scope, projectId, sectionId }, event, keys) {
  if (!authorized(scope, keys) || sectionId !== null || !Number.isSafeInteger(projectId) || projectId < 1) return '';
  const [[workspace]] = await db.query(
    'SELECT state FROM album_desktop_workspaces WHERE organization_id=? AND unit_key=?', scope.split(':').map(Number));
  const groups = parsed(workspace?.state, {})?.groups;
  if (!Array.isArray(groups)) return '';
  let label = '';
  for (const group of groups) {
    if (group?.kind !== 'manual' || !Array.isArray(group.projectIds)) continue;
    const ids = group.projectIds;
    if (!ids.includes(projectId) || !ids.some(id => id !== projectId && Number.isSafeInteger(id) && id > 0)) continue;
    const candidate = seriesLabel(group.name);
    if (!candidate) continue;
    if (label && label !== candidate) return '';
    label = candidate;
  }
  if (!label) return '';
  const query = seriesQuery(event, label);
  if (!query) return '';
  const [rows] = await db.query(
    "SELECT 1 FROM (SELECT CONCAT(title,' ',LEFT(plain_text,4000)) AS textSample FROM activity_intel_articles " +
    "FORCE INDEX (ix_activity_intel_date) WHERE scope_key=? AND feed_key IN (?) AND channel='公众号' " +
    "ORDER BY published_at DESC,id DESC LIMIT 192) publications " +
    'WHERE LOCATE(?,textSample)>0 AND REGEXP_LIKE(textSample,?,\'c\') LIMIT 1',
    [scope, keys, event.organization, label + '[”」】 ]{0,2}(系列|第[零一二三四五六七八九十百0-9]{1,5}[站期场次])']);
  return rows.length ? query : '';
}

async function nearbySources(db, options) {
  const { scope, date, keys, round = 0 } = options || {};
  if (!authorized(scope, keys) || !Number.isSafeInteger(round) || round < 0) return [];
  try { if (!validDate(date)) return []; } catch { return []; }
  const end = date > '9999-12-24' ? '9999-12-31' : new Date(Date.parse(date) + 7 * 86400000).toISOString().slice(0, 10);
  const [rows] = await db.query(`SELECT id,version,source_url AS url,DATE_FORMAT(published_at,'%Y-%m-%d') AS publishedAt
    FROM activity_intel_articles FORCE INDEX (ix_activity_intel_date)
    WHERE scope_key=? AND feed_key IN (?) AND channel='公众号' AND published_at BETWEEN ? AND ?
    ORDER BY published_at ASC,id ASC LIMIT 48`, [scope, keys, date, end]);

  const unique = new Map();
  for (const { id, version, url, publishedAt } of rows) {
    if (unique.has(url)) continue;
    const feed = reference(url, { id, version });
    if (feed) unique.set(url, { url, title: '', publishedAt, feed });
  }
  const links = [...unique.values()];
  if (!links.length) return [];
  // Sometimes there is just one slot left after web discovery. Every edition
  // must reach that first slot, including days with fewer than four editions.
  const start = round % links.length;
  return [...links.slice(start), ...links.slice(0, start)].slice(0, BATCH);
}

// A URL can be shared by two folders, different subscriptions and different
// revisions. Authorize the individual reference rather than the address.
function sourceKey({ url, feed }) {
  return JSON.stringify([url, feed?.id, feed?.version]);
}

async function activeSources(db, scope, keys, rows, { lock = false } = {}) {
  const allowed = new Set();
  if (!authorized(scope, keys) || !Array.isArray(rows)) return allowed;
  const refs = [];
  for (const row of rows) {
    const feed = reference(row?.url, row?.feed);
    if (feed) refs.push({ url: row.url, ...feed });
  }
  if (!refs.length) return allowed;
  const ids = [...new Set(refs.map(ref => ref.id))];
  const [current] = await db.query(`SELECT id,version,source_url AS url FROM activity_intel_articles
    WHERE scope_key=? AND feed_key IN (?) AND channel='公众号' AND id IN (?)` + (lock ? ' FOR SHARE' : ''), [scope, keys, ids]);
  const byId = new Map(current.map(row => [Number(row.id), row]));
  for (const { id, url, version } of refs) {
    const row = byId.get(id);
    if (row?.url === url && row.version === version) allowed.add(sourceKey({ url, feed: { id, version } }));
  }
  return allowed;
}

module.exports = { nearbySources, activeSources, sourceKey, publishedSeriesQuery };
