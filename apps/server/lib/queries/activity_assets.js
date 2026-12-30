const archiveStorage = require('../activity_archive_storage');
// Event ids are only resolved through this workspace's visible project bindings.
// A detached last binding keeps a recovery path for the editor who removed it.
const { projectListScope } = require('../workspace_access');
const { unitRoleAllows } = require('../access_policy');
const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');
const { mediaTypeWhere } = require('./photos');
const { parsed } = require('../wechat_monitor_content');
const { webPublication } = require('../activity_values');
const { bodyMatches, captionPreview } = require('./activity_report_search');

const articleJoin = `LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=?
  LEFT JOIN wechat_monitor_revisions r ON r.id=a.revision_id AND r.article_id=m.id`;
const available = '(a.article_id IS NULL OR r.id IS NOT NULL)';
const reportSearch = `${articleJoin} LEFT JOIN activity_article_archives archive ON archive.asset_id=a.id`;
const body = "COALESCE(NULLIF(archive.plain_text,''),r.plain_text,'')";

const dateToken = '20[0-9]{2}(?:\\s*年(?:\\s*[0-9]{1,2}\\s*月(?:\\s*[0-9]{1,2}\\s*日)?)?|[-/][0-9]{1,2}(?:[-/][0-9]{1,2})?)';
const activityDatePattern = new RegExp(`(^|[\\s,，、])(${dateToken})(?:\\s*(?:至|到|~|～|—|\\s-\\s)\\s*(${dateToken}))?(?=[\\s,，、]|$)`, 'u');

function dateBounds(token) {
  const parts = token.match(/\d+/g).map(Number);
  const [year, month = 1, day = 1] = parts;
  const from = new Date(Date.UTC(year, month - 1, day));
  if (from.getUTCMonth() !== month - 1 || from.getUTCDate() !== day) return null;
  const end = parts.length === 1 ? Date.UTC(year + 1, 0, 1)
    : parts.length === 2 ? Date.UTC(year, month, 1) : Date.UTC(year, month - 1, day + 1);
  return [from.toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)];
}

function reportQuery(query) {
  if (/^https?:\/\//i.test(query)) return { terms: [query], titles: [], exact: query, url: true };
  const titles = [...query.matchAll(/《([^《》]+)》/gu)].map(match => match[1].trim().replace(/\s+/g, ' ')).filter(Boolean);
  if (titles.length > 6) return { terms: [query], titles: [], exact: query };
  let text = titles.length ? query.replace(/《[^《》]+》/gu, ' ').trim() : query;
  const date = activityDatePattern.exec(text);
  let dates;
  if (date) {
    const start = dateBounds(date[2]), end = dateBounds(date[3] || date[2]);
    if (!start || !end || start[0] > end[0]) return { terms: [], titles, invalidDate: true, exact: '' };
    dates = [start[0], end[1]];
    text = (text.slice(0, date.index) + ' ' + text.slice(date.index + date[0].length))
      .replace(/(^|\s)[,，、]+\s*|[,，、]+$/gu, ' ').trim();
  }
  const words = text.split(/\s+/).filter(Boolean);
  return { terms: words.length > 6 ? [text] : [...new Set(words)], titles, dates,
    exact: (text || titles.join(' ')).replace(/\s+/g, ' ') };
}

// Keep pasted links and long quotations intact. Short terms must agree on
// one linked report and one eligible album.
function reportFilter(query, searchableBody = body, workspace, projectId, photoNames) {
  const { terms: words, titles, dates, exact, url, invalidDate } = reportQuery(query);
  const terms = photoNames ? words.filter(word => !photoNames.has(word)) : words;
  if (invalidDate) return { terms, exact, sql: '0=1', params: [] };
  // Check short metadata before reading the normalized archive body.
  const fields = ['a.title', 'a.summary', 'a.source_url', 'e.name', searchableBody];
  const visible = !url && workspace && projectListScope(workspace, 'named_album');
  const album = visible && `SELECT 1 FROM activity_albums binding
    JOIN projects named_album ON named_album.id=binding.project_id
    WHERE binding.event_id=e.id AND binding.detached=0 AND named_album.organization_id=? AND ${visible.sql}
      ${projectId == null ? '' : 'AND binding.project_id=?'}
      ${photoNames ? 'AND binding.project_id=hit.projectId' : ''}`;
  const albumParams = visible ? [workspace.orgId, ...visible.params, ...(projectId == null ? [] : [projectId])] : [];
  if (album && !photoNames && terms.length === 1 && !titles.length && !dates) {
    const [term] = terms;
    return { terms, exact, sql: '(' + fields.map(column => `LOCATE(?,${column})>0`).join(' OR ') +
      ` OR EXISTS (${album} AND LOCATE(?,named_album.name)>0))`, params: [...fields.map(() => term), ...albumParams, term] };
  }
  const textFields = visible ? [...fields, 'named_album.name'] : fields;
  // Only the remaining activity terms may use the illustrated album's context.
  if (photoNames) textFields.push('named_album.description', 'section.name');
  const conditions = terms.map(() => '(' + textFields.map(column => `LOCATE(?,${column})>0`).join(' OR ') + ')');
  const params = terms.flatMap(term => textFields.map(() => term));
  for (const title of titles) {
    const columns = visible ? ['a.title', 'named_album.name'] : ['a.title'];
    conditions.push('(' + columns.map(column => `TRIM(REGEXP_REPLACE(${column},'[[:space:]]+',' '))=?`).join(' OR ') + ')');
    params.push(...columns.map(() => title));
  }
  if (dates) {
    const date = visible ? 'COALESCE(e.event_date,named_album.event_date)' : 'e.event_date';
    conditions.unshift(`${date}>=? AND ${date}<?`);
    params.unshift(...dates);
  }
  if (!visible) return { terms, exact, sql: conditions.join(' AND ') || '1=1', params };
  return { terms, exact, dates, sql: `EXISTS (${album}${conditions.length ? ' AND ' + conditions.join(' AND ') : ''})`,
    params: [...albumParams, ...params] };
}
function reportBody(legacyBodies) {
  if (!legacyBodies?.length) return { joins: reportSearch, text: body, params: [], cte: '' };
  return {
    cte: `legacy_bodies AS (
      SELECT assetId, plainText FROM JSON_TABLE(?, '$[*]' COLUMNS (
        assetId BIGINT PATH '$.id', plainText MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.text'
      )) AS recovered
    )`,
    joins: `${reportSearch} LEFT JOIN legacy_bodies legacy ON legacy.assetId=a.id`,
    text: "COALESCE(NULLIF(archive.plain_text,''),NULLIF(r.plain_text,''),legacy.plainText,'')",
    params: [JSON.stringify(legacyBodies)],
  };
}

function visibleEvents(workspace, eventIds, projectId = null, dates, { preview = false } = {}) {
  const visible = projectListScope(workspace, 'p');
  // Narrow the candidate events without dropping other albums before the
  // all-bindings visibility check. Rank and limit within this album only.
  const bound = projectId == null ? '' : ` AND EXISTS (SELECT 1 FROM activity_albums local_album
        WHERE local_album.event_id=e.id AND local_album.project_id=? AND local_album.detached=0)`;
  const dateWindow = dates ? ' AND (e.event_date IS NULL OR (e.event_date>=? AND e.event_date<?))' : '';
  // Only repeated single-album destinations are interchangeable for ranking.
  // A scoped preview always has the same destination, regardless of other bindings.
  const album = projectId == null ? 'IF(COUNT(*)=1,MIN(b.project_id),NULL)' : '0';
  return {
    sql: `SELECT e.id${preview ? `,${album} AS single_album` : ''} FROM activity_events e
      JOIN activity_albums b ON b.event_id=e.id AND b.detached=0
      JOIN projects p ON p.id=b.project_id
      WHERE e.scope_key=? AND p.organization_id=? AND ${visible.sql}${eventIds ? ' AND e.id IN (?)' : ''}${bound}${dateWindow}
      GROUP BY e.id
      HAVING COUNT(*)=(SELECT COUNT(*) FROM activity_albums x WHERE x.event_id=e.id AND x.detached=0)`,
    params: [workspace.orgId, ...visible.params, ...(eventIds ? [eventIds] : []), ...(projectId == null ? [] : [projectId]), ...(dates || [])],
  };
}

// Look for a necessary fragment in the pinned HTML before returning its blocks.
// The archive reader still checks the edition and confirms the decoded match.
function legacyProbe(term) {
  const part = term.split(/\s+/u).sort((a, b) => b.length - a.length)[0];
  const chars = [...part];
  // Look at both ends of longer terms so common opening text doesn't send
  // an entire revision back when the requested quotation is absent.
  const fragments = chars.length <= 8 ? [chars] : [chars.slice(-8), chars.slice(0, 8)];
  return fragments.map(fragment => {
    const pattern = fragment.map(char => {
      const code = char.codePointAt(0);
      const hex = code.toString(16);
      const named = /[\p{Script=Han}A-Za-z0-9]/u.test(char) ? '' : '|&[[:alpha:]][[:alnum:]]{1,31};';
      return `(?:\\x{${hex}}|&#0*${code};?|&#x0*${hex};?${named})`;
    }).join('(?:<!--(?s:.*?)-->|<[^<>]*>|[\u200b\ufeff]|&#(?:8203|65279|x200b|xfeff);)*');
    return [fragment.join(''), pattern];
  });
}

async function legacyReportCandidates(db, { scope, workspace }, query, _catalogUrls, { projectId } = {}) {
  const { terms, dates } = reportQuery(query);
  if (!terms.length) return [];
  const visible = visibleEvents(workspace, null, projectId, dates);
  const probes = terms.map(legacyProbe);
  const anchors = probes.map(([[fragment]]) => [...fragment][0]);
  const markup = anchors.some(anchor => !/[\p{Script=Han}A-Za-z0-9]/u.test(anchor)) ? '&' : '&#';
  const possible = anchors.map(anchor => /\p{Script=Han}/u.test(anchor)
    ? 'LOCATE(CAST(? AS BINARY),CAST(old.html AS BINARY))>0' : 'LOCATE(?,old.html)>0')
    .concat('LOCATE(CAST(? AS BINARY),CAST(old.html AS BINARY))>0').join(' OR ');
  const blockMatch = probes.map(parts =>
    '(' + parts.map(() => "(LOCATE(?,old.html)>0 OR REGEXP_LIKE(old.html,?,'i'))").join(' AND ') + ')').join(' OR ');
  // Legacy revisions are MEDIUMTEXT, including empty strings. MySQL 8.4 can
  // evaluate the correlated table before the outer revision predicates.
  const matchingBlock = `EXISTS (SELECT 1 FROM JSON_TABLE(IF(JSON_VALID(r.blocks),r.blocks,'[]'), '$[*]' COLUMNS (html MEDIUMTEXT PATH '$')) AS old
    WHERE CASE WHEN ${possible} THEN
      NOT REGEXP_LIKE(old.html,'^[[:space:]]*<img[[:space:]][^>]*>[[:space:]]*$', 'i')
      AND (${blockMatch}) ELSE FALSE END)`;
  const shortHan = terms.length === 1 && /^\p{Script=Han}{1,8}$/u.test(terms[0]);
  // MySQL's JSON rendering keeps literal Han characters in UTF-8. A match
  // needs either the first character or a numeric HTML entity that can encode it.
  // Keep EXISTS inside CASE for every query. MySQL 8.4's semijoin rewrite
  // can drop matches on later terms when JSON_TABLE depends on a left join.
  const probeRevision = shortHan ? `
    LOCATE(CAST(? AS BINARY),CAST(r.blocks AS BINARY))>0
      OR LOCATE(CAST('&#' AS BINARY),CAST(r.blocks AS BINARY))>0` : 'JSON_VALID(r.blocks)';
  const matchingRevision = `CASE WHEN ${probeRevision} THEN ${matchingBlock} ELSE FALSE END`;
  const [rows] = await db.query(`WITH visible_events AS (${visible.sql})
    SELECT a.id,a.title,a.source_url AS url,DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
      archive.blocks AS savedBlocks,r.blocks AS revisionBlocks
    FROM visible_events v JOIN activity_assets a ON a.event_id=v.id ${reportSearch}
    WHERE a.state='linked' AND ${available} AND a.source_url LIKE 'https://mp.weixin.qq.com/s%'
      AND BINARY m.source_url=BINARY a.source_url
      AND archive.plain_text='' AND COALESCE(r.plain_text,'')=''
      AND JSON_LENGTH(archive.blocks)>0
      AND NOT EXISTS (SELECT 1 FROM JSON_TABLE(archive.blocks, '$[*]' COLUMNS (
        kind VARCHAR(24) PATH '$.type', alt TEXT PATH '$.alt'
      )) AS block WHERE block.kind IS NULL OR block.kind<>'image' OR COALESCE(block.alt,'')<>'')
      AND ${matchingRevision}`,
  [scope, ...visible.params, scope, ...(shortHan ? [anchors[0]] : []), ...anchors, markup, ...probes.flat(2)]);
  return rows;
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

async function eventRows(db, ctx, { eventId, eventIds, projectId, projectIds, query, reports, recovery, lock, unrestricted, legacyBodies } = {}) {
  const { workspace, scope } = ctx;
  const visible = projectListScope(workspace, 'p');
  const prepared = reports ? reportBody(legacyBodies) : null;
  const params = [...(prepared?.params || []), scope, workspace.orgId, ...visible.params];
  const where = ['e.scope_key=?', 'p.organization_id=?', visible.sql];
  if (unrestricted) where.push('p.restricted_to_user_id IS NULL');
  if (eventId) { where.push('e.id=?'); params.push(eventId); }
  if (eventIds) {
    if (!eventIds.length) return [];
    where.push('e.id IN (?)');
    params.push(eventIds);
  }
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
  if (prepared) {
    const filter = reportFilter(query, prepared.text, workspace, projectId);
    where.push(`EXISTS (SELECT 1 FROM activity_assets a ${prepared.joins}
      WHERE a.event_id=e.id AND a.state='linked' AND ${available}
      AND ${filter.sql})`);
    params.push(scope, ...filter.params);
  } else if (query) {
    where.push('LOCATE(?,e.name)>0');
    params.push(query);
  }
  const [rows] = await db.query(`${prepared?.cte ? 'WITH ' + prepared.cte + ' ' : ''}SELECT e.id AS eventId, e.name AS eventName, DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate,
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

async function reportsByEvent(db, { scope, workspace }, eventIds, query, legacyBodies) {
  if (!eventIds.length) return new Map();
  const prepared = reportBody(legacyBodies);
  const filter = reportFilter(query, prepared.text, workspace);
  const [rows] = await db.query(`${prepared.cte ? 'WITH ' + prepared.cte + ' ' : ''}SELECT a.event_id, a.title, a.source_url AS url, a.channel
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id ${prepared.joins}
    WHERE a.event_id IN (?) AND a.state='linked' AND ${available} AND ${filter.sql}
    ORDER BY a.id DESC`, [...prepared.params, scope, eventIds, ...filter.params]);
  return groupReports(rows);
}

function groupReports(rows) {
  const result = new Map();
  for (const { event_id, ...report } of rows) {
    const key = Number(event_id);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(report);
  }
  return result;
}

// The prepared store nominates pairs, never editions or grants. Recheck the
// exact live binding before reading its archive or loading a gallery manifest.
async function illustratedReports(db, { scope, workspace }, query, legacyBodies, projectId, names, pairs) {
  const prepared = reportBody(legacyBodies);
  const filter = reportFilter(query, prepared.text, workspace, projectId, names);
  const visible = visibleEvents(workspace, null, projectId, filter.dates);
  const [rows] = await db.query(`WITH ${prepared.cte ? prepared.cte + ', ' : ''}visible_events AS (${visible.sql})
    SELECT a.id, a.title, a.source_url AS url, r.id AS revisionId, ir.intel_id AS intelId,
      hit.projectId, hit.photoId, b.section_id AS sectionId
    FROM JSON_TABLE(?, '$[*]' COLUMNS (
      assetId BIGINT PATH '$.assetId', projectId INT UNSIGNED PATH '$.projectId', photoId INT UNSIGNED PATH '$.photoId'
    )) AS hit
    JOIN activity_assets a ON a.id=hit.assetId
    JOIN visible_events v ON v.id=a.event_id JOIN activity_events e ON e.id=v.id
    JOIN activity_albums b ON b.event_id=e.id AND b.project_id=hit.projectId AND b.detached=0
    JOIN photos p ON p.id=hit.photoId AND p.project_id=b.project_id
    LEFT JOIN project_timeline_sections section ON section.id=b.section_id AND section.project_id=b.project_id
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    ${prepared.joins}
    WHERE a.state='linked' AND archive.asset_id IS NOT NULL
      AND ((a.article_id IS NULL AND a.revision_id IS NULL) OR r.id IS NOT NULL)
      AND (b.section_id IS NULL OR section.id=p.timeline_section_id) AND ${filter.sql}
    ORDER BY hit.projectId, hit.photoId, a.id`,
  [...prepared.params, scope, ...visible.params, JSON.stringify(pairs), scope, ...filter.params]);
  return rows;
}

const PREVIEW_LIMIT = 24;

async function previewReports(db, { scope, workspace }, query, legacyBodies, projectId, photos = new Map()) {
  const prepared = reportBody(legacyBodies);
  const filter = reportFilter(query, prepared.text, workspace, projectId);
  const visible = visibleEvents(workspace, null, projectId, filter.dates, { preview: true });
  // Rank narrow rows before limiting. Any fixed lookahead can consist entirely
  // of copies of one URL. Prefer distinct URLs, then other destinations, then
  // remaining editions. Only the final selection gets excerpts and evidence.
  const priority = 'exact_title DESC,has_photo DESC,published_at DESC,id DESC';
  const terms = filter.terms.slice().reverse();
  const positions = terms.map(() => `NULLIF(LOCATE(?,${prepared.text}),0)`).join(',');
  const evidence = bodyMatches(prepared.text, terms);
  const preview = captionPreview(terms);
  const photoMatch = photos.size ? 'a.id IN (?)' : '0';
  const photoParams = photos.size ? [[...photos.keys()]] : [];
  const [rows] = await db.query(`WITH ${prepared.cte ? prepared.cte + ', ' : ''}visible_events AS (${visible.sql}), candidates AS (
    SELECT a.id,a.event_id,a.url_hash,a.published_at,v.single_album,
      TRIM(REGEXP_REPLACE(a.title,'[[:space:]]+',' '))=? AS exact_title,
      ${photoMatch} AS has_photo
    FROM visible_events v JOIN activity_events e ON e.id=v.id
    JOIN activity_assets a ON a.event_id=e.id ${prepared.joins}
    WHERE a.state='linked' AND ${available} AND (${photoMatch} OR ${filter.sql})
  ), matches AS (
    SELECT id,event_id,exact_title,has_photo FROM candidates
    ORDER BY (ROW_NUMBER() OVER (PARTITION BY url_hash ORDER BY ${priority})=1) DESC,
      (single_album IS NULL OR ROW_NUMBER() OVER (PARTITION BY url_hash,single_album ORDER BY ${priority})=1) DESC,
      ${priority} LIMIT ${PREVIEW_LIMIT}
  ), album_destinations AS (
    SELECT b.event_id, JSON_ARRAYAGG(JSON_OBJECT('projectId',p.id,'title',p.name,
      'sectionId',b.section_id,'sectionName',s.name)) AS albums
    FROM (SELECT DISTINCT event_id FROM matches) selected
    JOIN activity_albums b ON b.event_id=selected.event_id AND b.detached=0
    JOIN projects p ON p.id=b.project_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=p.id
    ${projectId == null ? '' : 'WHERE b.project_id=?'}
    GROUP BY b.event_id
  )
  SELECT a.event_id, e.name AS eventName, DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate,
    IF(ROW_NUMBER() OVER (PARTITION BY a.event_id ORDER BY matches.exact_title DESC,matches.has_photo DESC,a.published_at DESC,a.id DESC)=1,
      destinations.albums,NULL) AS albums,
    a.id, a.title, a.source_url AS url, a.channel,
    DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
    SUBSTRING(${prepared.text},${positions ? `GREATEST(1,CAST(COALESCE(${positions},1) AS SIGNED)-35)` : '1'},120) AS excerpt,
    LEFT(a.summary,120) AS summary, ${evidence.sql} AS evidence, ${preview.sql} AS captionImage
  FROM matches JOIN activity_assets a ON a.id=matches.id
  JOIN activity_events e ON e.id=matches.event_id
  JOIN album_destinations destinations ON destinations.event_id=matches.event_id ${prepared.joins}
  ORDER BY MAX(matches.exact_title) OVER (PARTITION BY a.event_id) DESC,
    MAX(matches.has_photo) OVER (PARTITION BY a.event_id) DESC,
    e.event_date DESC,e.id DESC,matches.exact_title DESC,matches.has_photo DESC,a.published_at DESC,a.id DESC`,
  [...prepared.params, scope, ...visible.params, filter.exact, ...photoParams, scope, ...photoParams, ...filter.params,
    ...(projectId == null ? [] : [projectId]), ...terms, ...evidence.params, ...preview.params, scope]);
  const events = new Map();
  for (const { event_id, eventName, eventDate, albums, evidence: flags, captionImage, ...report } of rows) {
    const id = Number(event_id);
    if (!events.has(id)) events.set(id, { id, name: eventName, date: eventDate, reports: [],
      albums: parsed(albums, []).sort((a, b) => a.projectId - b.projectId).map(album => {
        const needsReview = album.sectionId != null && album.sectionName == null;
        return { ...album, needsReview, sectionName: needsReview ? '原环节已删除，待重新选定' : album.sectionName };
      }),
    });
    const photo = photos.get(report.id);
    const matchKinds = evidence.kinds(parsed(flags, []), photo?.names);
    if (photo) {
      matchKinds.unshift(photo.reviewed ? 'photo' : 'photoCandidate');
      report.matchedPhotoId = photo.photoId;
      report.illustration = { key: photo.imageKey };
    } else if (captionImage) {
      report.illustration = parsed(captionImage);
    }
    events.get(id).reports.push({ ...report, matchKinds });
  }
  return [...events.values()];
}

async function linkedArticleEvent(db, scope, projectId, assetId) {
  const [rows] = await db.query(`SELECT a.event_id AS eventId
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id ${articleJoin}
    JOIN activity_albums b ON b.event_id=e.id AND b.project_id=? AND b.detached=0
    WHERE e.scope_key=? AND a.id=? AND a.state='linked' AND ${available}`,
  [scope, projectId, scope, assetId]);
  return rows[0]?.eventId;
}

async function lockArchiveCapture(db, scope, article) {
  const [archives] = await db.query(`SELECT c.asset_id FROM activity_article_archives c
    JOIN activity_assets a ON a.id=c.asset_id JOIN activity_events e ON e.id=a.event_id
    WHERE c.asset_id=? AND a.event_id=? AND a.state='linked' AND e.scope_key=? AND a.source_url=?
      AND c.blocks=CAST(? AS JSON) FOR UPDATE`, [article.id, article.eventId, scope, article.url, JSON.stringify(article.blocks)]);
  if (!archives.length) return false;
  const approvalId = await archiveApprovalId(db, article.eventId, article.id, true);
  return approvalId != null && String(approvalId) === String(article.approvalId);
}

async function archiveApprovalId(db, eventId, assetId, lock = false) {
  const [history] = await db.query(`SELECT id,action FROM activity_history
    WHERE event_id=? AND asset_id=? AND action IN ('linked','pending','excluded')
    ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [eventId, assetId]);
  return history[0]?.action === 'linked' ? history[0].id : null;
}

async function archivedImageInventory(db, assetId) {
  const [rows] = await db.query(`SELECT image_key AS imageKey,${archiveStorage.sizeSQL('bytes')} AS imageBytes
    FROM activity_article_archive_images WHERE asset_id=? FOR UPDATE`, [assetId]);
  return rows;
}

async function insertArchivedImages(db, images) {
  await db.query(`INSERT INTO activity_article_archive_images(asset_id,image_key,content_hash,bytes)
    VALUES ? ON DUPLICATE KEY UPDATE image_key=image_key`, [images]);
}

const archiveImageBlocks = `JSON_TABLE(c.blocks, '$[*]' COLUMNS (
  kind VARCHAR(24) PATH '$.type', url TEXT PATH '$.url'
)) AS image`;
const archiveImageKey = "CAST(image.kind AS BINARY)=CAST('image' AS BINARY) AND SHA2(image.url,256)=p.image_key";

async function archivedImage(db, scope, assetId, key, signal) {
  const [rows] = await db.query(`SELECT p.bytes,p.content_hash AS digest FROM activity_article_archives c
    JOIN activity_assets a ON a.id=c.asset_id JOIN activity_events e ON e.id=a.event_id
    JOIN activity_article_archive_images p ON p.asset_id=c.asset_id AND p.image_key=?
    JOIN ${archiveImageBlocks} ON ${archiveImageKey}
    WHERE c.asset_id=? AND a.state='linked' AND e.scope_key=? LIMIT 1`, [key, assetId, scope]);
  return archiveStorage.imageBytes(scope, rows[0], signal);
}

// Resolve the live requested binding and every other live binding before serving
// bytes from the approved asset. A missing image is still distinct from a missing report.
async function authorizedArticleImage(db, { scope, workspace }, projectId, assetId, key) {
  const visible = projectListScope(workspace, 'bound_project');
  const restrictOwnerless = workspace.enabled && !workspace.unitId && !workspace.collegeAdmin;
  const needsGrant = workspace.enabled && workspace.unitId && !workspace.collegeAdmin && !unitRoleAllows(workspace.role, 'read');
  const [rows] = await db.query(`SELECT p.bytes,p.content_hash AS digest
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_albums requested ON requested.event_id=e.id AND requested.project_id=? AND requested.detached=0
    JOIN projects album ON album.id=requested.project_id
    ${articleJoin}
    LEFT JOIN activity_article_archive_images p ON p.asset_id=a.id AND p.image_key=? AND EXISTS (
      SELECT 1 FROM activity_article_archives c JOIN ${archiveImageBlocks}
      WHERE c.asset_id=p.asset_id AND ${archiveImageKey}
    )
    WHERE a.id=? AND a.state='linked' AND e.scope_key=? AND ${available}
      AND album.unit_id <=> ?
      ${restrictOwnerless ? 'AND (COALESCE(album.restricted_to_user_id,0)=0 OR album.restricted_to_user_id=?)' : ''}
      ${needsGrant ? `AND EXISTS (
        SELECT 1 FROM internal_shares s WHERE s.organization_id=? AND s.target_unit_id=?
          AND (s.target_user_id IS NULL OR s.target_user_id=?) AND s.mode IN ('read','collaborate')
          AND s.share_type='album' AND s.project_id=album.id AND ${LIVE_RECIPIENT_GRANT}
      )` : ''}
      AND NOT EXISTS (
        SELECT 1 FROM activity_albums binding
        LEFT JOIN projects bound_project ON bound_project.id=binding.project_id
          AND bound_project.organization_id=? AND ${visible.sql}
        WHERE binding.event_id=e.id AND binding.detached=0 AND bound_project.id IS NULL
      ) LIMIT 1`,
    [projectId, scope, key, assetId, scope, workspace.unitId ?? null,
      ...(restrictOwnerless ? [workspace.userId] : []),
      ...(needsGrant ? [workspace.orgId, workspace.unitId, workspace.userId] : []),
      workspace.orgId, ...visible.params]);
  if (rows.length) return { bytes: await archiveStorage.imageBytes(scope, rows[0]) };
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
  return rows.map(({ webId, ...a }) => ({ ...a, ...(webId && webPublication(a.url)), stale: Boolean(a.stale) }));
}

// Read the pinned edition, including decisions whose observation revision is
// no longer current. An editor's typed summary is never a copy fingerprint.
async function excludedCandidateSources(db, scope, eventIds) {
  if (!eventIds.length) return [];
  const [rows] = await db.query(`SELECT a.event_id AS eventId,a.source_url AS url,a.article_id AS articleId,
      ir.intel_id AS intelId,wr.candidate_key AS reportKey,
      LEFT(COALESCE(NULLIF(IF(c.partial=0,c.plain_text,NULL),''),
        NULLIF(r.plain_text,''),NULLIF(i.original_text,''),
        IF(CHAR_LENGTH(i.plain_text) BETWEEN 201 AND 1999,i.plain_text,NULL),
        IF(w.partial=0,w.plain_text,NULL)),12001) AS copyText
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    ${articleJoin}
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_intel_articles i ON i.id=ir.intel_id AND i.version=ir.version AND i.scope_key=e.scope_key
    LEFT JOIN activity_web_reviews wr ON wr.asset_id=a.id
    LEFT JOIN activity_web_candidates w ON w.candidate_key=wr.candidate_key AND w.scope_key=e.scope_key
    WHERE e.scope_key=? AND a.event_id IN (?) AND a.state='excluded'`, [scope, scope, eventIds]);
  return rows;
}

async function linkedArticles(db, scope, eventIds, assetId = null, lock = false) {
  if (!eventIds.length) return [];
  const [rows] = await db.query(`SELECT a.id, a.event_id AS eventId, a.title, a.channel, a.source_url AS url, a.summary,
      DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt, r.id AS revisionId,
      CASE WHEN m.identity_status='biz_verified' AND r.id=m.current_revision_id
        THEN NULLIF(TRIM(m.author),'') END AS publisher,
      ir.intel_id AS intelId,ir.version AS editionVersion,wr.asset_id AS webId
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

function thumbnailScope(w, projectId, sections) {
  const whole = sections.includes(null);
  return {
    sql: `FROM photos p WHERE p.project_id=? AND p.organization_id=? AND p.unit_id <=> ?
      ${w.ownPhotosOnly ? 'AND p.photographer_id=?' : ''}
      ${whole ? '' : 'AND p.timeline_section_id IN (?)'}
      AND ${mediaTypeWhere('image')}`,
    params: [projectId, w.orgId, w.unitId, ...(w.ownPhotosOnly ? [w.userId] : []), ...(whole ? [] : [sections])],
  };
}

// A cheap change hint for a pending or failed claim. Never use it to deliver
// results. Ready hits require the full, ordered manifest from the same scope.
async function albumPhotoRevision(db, w, projectId, sections) {
  const { sql, params } = thumbnailScope(w, projectId, sections);
  const check = 'CRC32(JSON_ARRAY(p.id,p.timeline_section_id,p.activity_media_version))';
  const [[row]] = await db.query(`SELECT COUNT(*) AS count, BIT_XOR(${check}) AS checksum, SUM(${check}) AS total
    ${sql}`, params);
  return row;
}

async function albumThumbnails(db, w, projectId, sections) {
  const { sql, params } = thumbnailScope(w, projectId, sections);
  const [rows] = await db.query(`SELECT p.id, p.thumb_url AS thumbUrl, p.timeline_section_id AS sectionId,
      CAST(p.activity_media_version AS CHAR) AS mediaRevision
    ${sql} ORDER BY p.id`, params);
  return rows;
}

async function record(db, ctx, eventId, action, { projectId = null, sectionId = null, assetId = null }) {
  const [result] = await db.query(`INSERT INTO activity_history(event_id,actor_id,action,project_id,section_id,asset_id)
    VALUES (?,?,?,?,?,?)`, [eventId, ctx.workspace.userId, action, projectId, sectionId, assetId]);
  return result.insertId;
}

module.exports = { visibleEvents, project, hasBinding, lockSection, hasDifferentVisibility, createEventIfAbsent, bindAlbum, detachAlbum,
  byUrl, lockIntelVersion, createAsset, recordIntelReview, setAssetState,
  eventRows, counts, reportsByEvent, reportQuery, illustratedReports, previewReports, legacyReportCandidates, linkedArticleEvent, archivedImage, authorizedArticleImage, lockArchiveCapture, archiveApprovalId, archivedImageInventory, insertArchivedImages,
  assets, record, excludedCandidateSources, linkedArticles, articleSnapshots, albumPhotoRevision, albumThumbnails };
