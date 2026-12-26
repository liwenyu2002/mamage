// Event ids are only resolved through this workspace's visible project bindings.
// A detached last binding keeps a recovery path for the editor who removed it.
const { projectListScope } = require('../workspace_access');
const { mediaTypeWhere } = require('./photos');

const articleJoin = `LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=?
  LEFT JOIN wechat_monitor_revisions r ON r.id=a.revision_id AND r.article_id=m.id`;
const available = '(a.article_id IS NULL OR r.id IS NOT NULL)';
const reportSearch = `${articleJoin} LEFT JOIN activity_article_archives archive ON archive.asset_id=a.id`;
const body = "COALESCE(NULLIF(archive.plain_text,''),r.plain_text,'')";

// Keep pasted links and long quotations intact. Short terms must agree on
// one linked report: two different articles cannot jointly satisfy a query.
function reportFilter(query, preview) {
  const words = query.split(/\s+/);
  const terms = /^https?:\/\//i.test(query) || words.length > 6 ? [query] : [...new Set(words)];
  const fields = ['a.title', 'a.summary', 'a.source_url', body];
  if (preview || terms.length > 1) fields.push('e.name');
  const clause = '(' + fields.map(column => `LOCATE(?,${column})>0`).join(' OR ') + ')';
  return { terms, sql: terms.map(() => clause).join(' AND '), params: terms.flatMap(term => fields.map(() => term)) };
}
const albumFields = 'p.id, p.name, p.organization_id, p.unit_id, p.restricted_to_user_id, p.admin_id';

async function project(db, projectId, lock = false) {
  const [rows] = await db.query(`SELECT ${albumFields}, SUBSTR(p.description,1,2000) AS albumDescription,
    DATE_FORMAT(p.event_date,'%Y-%m-%d') AS albumDate FROM projects p WHERE p.id=?${lock ? ' FOR UPDATE' : ''}`, [projectId]);
  return rows[0];
}

async function hasBinding(db, projectId) {
  const [rows] = await db.query('SELECT 1 FROM activity_albums WHERE project_id=? AND detached=0 LIMIT 1 FOR UPDATE', [projectId]);
  return rows.length > 0;
}

async function lockSection(db, projectId, sectionId) {
  const [rows] = await db.query('SELECT id FROM project_timeline_sections WHERE project_id=? AND id=? FOR UPDATE',
    [projectId, sectionId]);
  return rows.length > 0;
}

async function hasDifferentVisibility(db, eventId, userId, restrictedToUserId) {
  const [rows] = await db.query(`SELECT 1 FROM activity_albums b JOIN projects p ON p.id=b.project_id
    WHERE b.event_id=? AND (b.detached=0 OR b.detached_by=?) AND NOT (p.restricted_to_user_id <=> ?) LIMIT 1`,
  [eventId, userId, restrictedToUserId]);
  return rows.length > 0;
}

// The caller holds the project row lock through event creation and binding.
async function createEventIfAbsent(db, scope, userId, projectId, sectionId, name, eventDate) {
  const [result] = await db.query(`INSERT INTO activity_events (scope_key,name,event_date,created_by)
    SELECT ?,?,?,? FROM (SELECT 1) AS seed
    LEFT JOIN (activity_albums b JOIN activity_events e ON e.id=b.event_id)
      ON b.project_id=? AND b.detached=0 AND b.section_id <=> ?
      AND e.scope_key=? AND e.name=? AND e.event_date <=> ?
    WHERE e.id IS NULL`, [scope, name, eventDate, userId, projectId, sectionId, scope, name, eventDate]);
  return result.affectedRows ? result.insertId : null;
}

async function bindAlbum(db, eventId, projectId, sectionId) {
  await db.query(`INSERT INTO activity_albums(event_id,project_id,section_id) VALUES (?,?,?)
    ON DUPLICATE KEY UPDATE section_id=?, detached=0, detached_by=NULL`, [eventId, projectId, sectionId, sectionId]);
}

async function detachAlbum(db, eventId, projectId, recoveryUserId) {
  await db.query('UPDATE activity_albums SET detached_by=NULL WHERE event_id=? AND detached=1', [eventId]);
  await db.query('UPDATE activity_albums SET detached=1,detached_by=? WHERE project_id=? AND event_id=?',
    [recoveryUserId, projectId, eventId]);
}

async function byUrl(db, eventId, urlHash) {
  const [rows] = await db.query('SELECT id,state FROM activity_assets WHERE event_id=? AND url_hash=? FOR UPDATE', [eventId, urlHash]);
  return rows[0];
}

async function lockIntelVersion(db, scope, intelId) {
  const [[row]] = await db.query('SELECT version FROM activity_intel_articles WHERE scope_key=? AND id=? FOR UPDATE',
    [scope, intelId]);
  return row?.version;
}

async function createAsset(db, eventId, asset, { state, articleId, revisionId, urlHash }) {
  const [result] = await db.query(`INSERT INTO activity_assets
    (event_id,article_id,revision_id,channel,title,source_url,url_hash,published_at,summary,state)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
  [eventId, articleId, revisionId, asset.channel, asset.title, asset.url, urlHash, asset.publishedAt, asset.summary, state]);
  return result.insertId;
}

async function recordIntelReview(db, assetId, intelId, version) {
  await db.query('INSERT INTO activity_intel_reviews(asset_id,intel_id,version) VALUES (?,?,?)',
    [assetId, intelId, version]);
}

async function setAssetState(db, eventId, assetId, state) {
  await db.query('UPDATE activity_assets SET state=? WHERE id=? AND event_id=?', [state, assetId, eventId]);
}

async function eventRows(db, ctx, { eventId, projectId, projectIds, query, reports, recovery, lock, unrestricted, preview } = {}) {
  const { workspace, scope } = ctx;
  const visible = projectListScope(workspace, 'p');
  const params = [scope, workspace.orgId, ...visible.params];
  const where = ['e.scope_key=?', 'p.organization_id=?', visible.sql];
  if (unrestricted) where.push('p.restricted_to_user_id IS NULL');
  if (eventId) { where.push('e.id=?'); params.push(eventId); }
  if (projectId) {
    where.push('EXISTS (SELECT 1 FROM activity_albums j WHERE j.event_id=e.id AND j.project_id=? AND j.detached=0)');
    params.push(projectId);
  }
  if (projectIds) {
    where.push('EXISTS (SELECT 1 FROM activity_albums j WHERE j.event_id=e.id AND j.project_id IN (?) AND j.detached=0)');
    params.push(projectIds);
  }
  if (recovery) {
    where.push(`(b.detached=0 OR (b.detached_by=? AND NOT EXISTS
      (SELECT 1 FROM activity_albums other WHERE other.event_id=e.id AND other.detached=0)))`);
    params.push(workspace.userId);
  } else where.push('b.detached=0');
  if (reports) {
    const filter = reportFilter(query, preview);
    where.push(`EXISTS (SELECT 1 FROM activity_assets a ${reportSearch}
      WHERE a.event_id=e.id AND a.state='linked' AND ${available}
      AND ${filter.sql})`);
    params.push(scope, ...filter.params);
  } else if (query) {
    where.push('LOCATE(?,e.name)>0');
    params.push(query);
  }
  const [rows] = await db.query(`SELECT e.id AS eventId, e.name AS eventName, DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate,
      ${albumFields}, b.section_id AS sectionId, s.name AS sectionName, b.detached,
      (SELECT COUNT(*) FROM activity_albums x WHERE x.event_id=e.id AND x.detached=0) AS bindingCount
    FROM activity_events e JOIN activity_albums b ON b.event_id=e.id JOIN projects p ON p.id=b.project_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=p.id
    WHERE ${where.join(' AND ')}
    ORDER BY e.event_date DESC,e.id DESC,p.id${lock ? ' FOR UPDATE' : ''}`, params);
  return rows;
}

async function counts(db, scope, eventIds) {
  if (!eventIds.length) return new Map();
  const [rows] = await db.query(`SELECT a.event_id, COUNT(*) AS n FROM activity_assets a ${articleJoin}
    WHERE a.event_id IN (?) AND a.state='linked' AND ${available} GROUP BY a.event_id`, [scope, eventIds]);
  return new Map(rows.map(row => [Number(row.event_id), Number(row.n)]));
}

async function reportsByEvent(db, scope, eventIds, query, preview) {
  const result = new Map();
  if (!eventIds.length) return result;
  const filter = reportFilter(query, preview);
  // Never send whole archives to the search page. Locate the most specific
  // (last) available keyword in the stored text, falling back to the summary.
  const positions = filter.terms.map(() => `NULLIF(LOCATE(?,${body}),0)`).join(',');
  const extra = preview ? `,a.id,DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
    SUBSTRING(${body},GREATEST(1,CAST(COALESCE(${positions},1) AS SIGNED)-35),120) AS excerpt,
    LEFT(a.summary,120) AS summary` : '';
  const [rows] = await db.query(`SELECT a.event_id, a.title, a.source_url AS url, a.channel${extra}
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id ${reportSearch}
    WHERE a.event_id IN (?) AND a.state='linked' AND ${available} AND ${filter.sql}
    ORDER BY ${preview ? 'a.published_at DESC,' : ''}a.id DESC${preview ? ' LIMIT 24' : ''}`,
  [...(preview ? [...filter.terms].reverse() : []), scope, eventIds, ...filter.params]);
  for (const { event_id, ...report } of rows) {
    const key = Number(event_id);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(report);
  }
  return result;
}

async function assets(db, scope, eventId, assetId = null, lock = false) {
  const [rows] = await db.query(`SELECT a.id, a.title, a.source_url AS url, a.channel, a.summary,
      DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt, a.state, a.article_id AS articleId, a.revision_id AS revisionId,
      ir.intel_id AS intelId,wr.asset_id AS webId,
      ((a.article_id IS NOT NULL AND NOT (a.revision_id <=> m.current_revision_id))
        OR (ir.asset_id IS NOT NULL AND NOT (ir.version <=> ia.version))) AS stale
    FROM activity_assets a ${articleJoin}
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_web_reviews wr ON wr.asset_id=a.id
    LEFT JOIN activity_intel_articles ia ON ia.id=ir.intel_id AND ia.scope_key=?
    WHERE a.event_id=? AND ${available} ${assetId ? 'AND a.id=?' : ''}
    ORDER BY a.published_at DESC,a.id DESC${lock ? ' FOR UPDATE' : ''}`, [scope, scope, eventId, ...(assetId ? [assetId] : [])]);
  return rows.map(({ webId, ...a }) => ({ ...a, ...(webId && { sourceLabel: '全网报道' }), stale: Boolean(a.stale) }));
}

async function linkedArticles(db, scope, eventIds, assetId = null, lock = false) {
  if (!eventIds.length) return [];
  const [rows] = await db.query(`SELECT a.id, a.event_id AS eventId, a.title, a.channel, a.source_url AS url, a.summary,
      DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt, r.id AS revisionId,
      CASE WHEN m.identity_status='biz_verified' AND r.id=m.current_revision_id
        THEN NULLIF(TRIM(m.author),'') END AS publisher,
      ir.intel_id AS intelId,wr.asset_id AS webId
    FROM activity_assets a ${articleJoin}
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_web_reviews wr ON wr.asset_id=a.id
    WHERE a.event_id IN (?) AND a.state='linked' AND ${available} ${assetId ? 'AND a.id=?' : ''}
    ORDER BY a.published_at DESC, a.id DESC${lock ? ' FOR UPDATE' : ''}`, [scope, eventIds, ...(assetId ? [assetId] : [])]);
  return rows;
}

// A confirmed monitor article uses its saved revision even if the source has changed.
// A link from another channel can reuse a local archive of that exact URL.
async function articleSnapshots(db, scope, articles) {
  const ids = [...new Set(articles.map(a => a.revisionId).filter(Boolean))];
  const urls = [...new Set(articles.filter(a => !a.revisionId).map(a => a.url))];
  const snapshots = new Map();
  if (!ids.length && !urls.length) return snapshots;
  const [rows] = await db.query(`SELECT r.id, r.blocks, r.plain_text AS plainText, a.source_url AS url, a.current_revision_id AS currentId
    FROM wechat_monitor_articles a JOIN wechat_monitor_revisions r ON r.article_id=a.id
    WHERE a.scope_key=? AND (r.id IN (?) OR (a.source_url IN (?) AND r.id=a.current_revision_id))
    ORDER BY r.id`, [scope, ids.length ? ids : [null], urls.length ? urls : [null]]);
  for (const row of rows) {
    snapshots.set(row.id, row);
    if (row.id === row.currentId) snapshots.set(row.url, row);
  }
  return snapshots;
}

async function albumThumbnails(db, w, projectId, sections) {
  const [rows] = await db.query(`SELECT p.id, p.thumb_url AS thumbUrl, p.timeline_section_id AS sectionId
    FROM photos p WHERE p.project_id=? AND p.organization_id=? AND p.unit_id <=> ?
      ${w.ownPhotosOnly ? 'AND p.photographer_id=?' : ''}
      ${sections.includes(null) ? '' : 'AND p.timeline_section_id IN (?)'}
      AND ${mediaTypeWhere('image')} ORDER BY p.id`, [projectId, w.orgId, w.unitId,
    ...(w.ownPhotosOnly ? [w.userId] : []), ...(sections.includes(null) ? [] : [sections])]);
  return rows;
}

async function record(db, ctx, eventId, action, { projectId = null, sectionId = null, assetId = null }) {
  await db.query(`INSERT INTO activity_history(event_id,actor_id,action,project_id,section_id,asset_id)
    VALUES (?,?,?,?,?,?)`, [eventId, ctx.workspace.userId, action, projectId, sectionId, assetId]);
}

module.exports = { project, hasBinding, lockSection, hasDifferentVisibility, createEventIfAbsent, bindAlbum, detachAlbum,
  byUrl, lockIntelVersion, createAsset, recordIntelReview, setAssetState,
  eventRows, counts, reportsByEvent, assets, record, linkedArticles, articleSnapshots, albumThumbnails };
