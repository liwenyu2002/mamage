const { hash, parsed } = require('../wechat_monitor_content');
const { webPublication } = require('../activity_values');
const { chinaDay, albumClues } = require('../activity_candidates');
const { assess, COPY_BODY_LIMIT } = require('../activity_web_policy');
const { loadExclusions, wasExcluded } = require('../activity_candidate_feedback');
const { isRejectedEdition } = require('../activity_web_feedback');
const { MIN_POLL_MS, ATTEMPT_PENDING, NO_QUERY, storedFailure, pendingFailure, pollState } = require('../activity_web_schedule');
const { albumSample, albumDay, webPhoto } = require('./activity_web_album');
const { reviewContext } = require('../activity_web_sample');
const { datedEvent, readRefs, readSceneRefs, supportFor } = require('../activity_web_context');
const { groupRevision } = require('../activity_web_group');
const { activeSources, sourceKey } = require('./activity_web_seeds');

// A private property on an existing block preserves the legacy reference array
// and block order. Both archive signatures and reader DTOs use explicit block fields.
const evidencePath = '$[0].activityWebEvidence';
const metadataSql = (column, path = '') => `JSON_EXTRACT(${column},'${evidencePath}${path}')`;
const evidenceSql = (path, blocks = 'w.blocks', refs = 'v.photo_refs') =>
  `COALESCE(${metadataSql(blocks, path)},JSON_EXTRACT(${refs},'$${path}'))`;

// URL hashes are indexed per event. Keep the protocol equivalence outside the
// bounded similarity history, without reading every association for that event.
const otherProtocol = url => url.replace(/^https?:/, protocol => protocol === 'https:' ? 'http:' : 'https:');
const sourceUnassociated = (event, url) => `NOT EXISTS (
  SELECT 1 FROM activity_assets a WHERE a.event_id=${event} AND a.url_hash IN (
    SHA2(${url},256), SHA2(CASE WHEN LEFT(${url},6)='https:'
      THEN CONCAT('http:',SUBSTRING(${url},7))
      WHEN LEFT(${url},5)='http:' THEN CONCAT('https:',SUBSTRING(${url},6))
    END,256)
  ))`;
const pendingEvidence = (event, alias) => `${sourceUnassociated(event, alias + '.source_url')}
  AND NOT EXISTS (SELECT 1 FROM activity_web_reviews r WHERE r.candidate_key=${alias}.candidate_key)`;

function splitEvidence({ refs, ...metadata }) {
  return { refs, metadata };
}

function withEvidence(blocks, metadata) {
  return [{ ...blocks[0], activityWebEvidence: metadata }, ...blocks.slice(1)];
}

function readEvidence(raw, metadata) {
  const refs = parsed(raw, []);
  return Array.isArray(refs) && metadata ? { ...parsed(metadata, {}), refs } : refs;
}

// Media timestamps are assigned before commit. Persist a signature of the
// visible scope in the two existing photo cursors instead of comparing clocks.
// The high bit distinguishes signatures from legacy 32-bit photo IDs.
const PHOTO_SNAPSHOT = 2 ** 52;
const photoCursor = job => job.photoSnapshot ?? job.photoId;

// Also used when presenting and accepting candidates. Re-evaluate the exact
// scope, public album, current section and event on every read.
async function targets(db, scope, config, { now, limit, projectId, eventId, eventIds, localOnly = false, keys } = {}) {
  const [org, unit] = scope.split(':').map(Number);
  const params = [scope, org, unit, scope];
  const where = [];
  if (config.projects) { where.push('album.id IN (?)'); params.push(config.projects); }
  if (projectId) { where.push('album.id=?'); params.push(projectId); }
  if (eventId != null) { where.push('COALESCE(e.id,0)=?'); params.push(eventId); }
  if (eventIds) { where.push('b.event_id IN (?)'); params.push(eventIds); }
  const timed = now != null;
  const photoScope = `p.project_id=album.id AND p.organization_id=album.organization_id AND p.unit_id=album.unit_id
    AND (b.section_id IS NULL OR p.timeline_section_id=b.section_id)
    AND (p.timeline_section_id IS NULL OR EXISTS (
      SELECT 1 FROM project_timeline_sections ps WHERE ps.id=p.timeline_section_id AND ps.project_id=album.id))
    AND ${webPhoto}`;
  // On older albums the ordered lookup can walk most of the photo table
  // backwards. Exclude that plan without requiring a named secondary index.
  const latestPhoto = `SELECT p.id FROM photos p IGNORE INDEX (PRIMARY)
    WHERE ${photoScope} ORDER BY p.id DESC LIMIT 1`;
  const baseApplies = '(w.fingerprint IS NULL OR w.fingerprint=base.fingerprint)';
  const latestSuccess = `GREATEST(COALESCE(w.last_success,0),COALESCE(CASE WHEN ${baseApplies} THEN base.last_success END,0))`;
  // Match pollState before LIMIT so a retry deferred while detached cannot crowd out due jobs.
  const laterBaseRetry = `(base.last_success=w.last_success AND base.failures>0
    AND base.failures<${ATTEMPT_PENDING} AND base.next_run>w.next_run)`;
  const baseNewer = `(${baseApplies} AND (w.fingerprint IS NULL OR base.last_success>w.last_success OR ${laterBaseRetry}))`;
  const paidCursor = `COALESCE(CASE WHEN ${baseNewer} THEN base.last_photo END,w.last_photo,base.last_photo,0)`;
  // Scan only eligible photos of the indexed project and optional section.
  // The signature is order-independent and needs neither sorting nor image reads.
  const photoSnapshot = `(SELECT ${PHOTO_SNAPSHOT}+CAST(CONV(SUBSTRING(SHA2(CONCAT_WS(':',
    COUNT(*),SUM(p.id),SUM(p.activity_media_version),
    SUM(CRC32(CONCAT_WS(':',p.id,p.activity_media_version)))
  ),256),1,13),16,10) AS UNSIGNED) FROM photos p WHERE ${photoScope})`;
  const edition = currentEdition(keys, 'candidate');
  const retry = retryDue(now, config.groupFaces, 'candidate', 'visual');
  const pendingVisual = (condition = '') => `EXISTS (SELECT 1 FROM activity_web_candidates candidate
    JOIN activity_web_photo_evidence visual ON visual.candidate_key=candidate.candidate_key
    WHERE candidate.scope_key=albumScope.scopeKey AND candidate.project_id=album.id
      AND candidate.event_id IN (0,COALESCE(e.id,0))
      AND candidate.fingerprint=COALESCE(w.fingerprint,base.fingerprint)
      ${condition && 'AND ' + condition} AND ${edition.sql}
      AND ${pendingEvidence('COALESCE(e.id,0)', 'candidate')}
  )`;
  // A first search can fail but still save a verified listing or subscription.
  // Wake only albums with pending evidence, keeping their paid backoff intact.
  const fallbackEvidence = `(${latestSuccess}=0 AND ${pendingVisual()})`;
  const [rows] = await db.query(`SELECT * FROM (
    ${timed ? `SELECT /*+ NO_MERGE(media) */ media.*,
      ((lastVisualPhoto<>photoSnapshot AND (latestSuccess>0 OR fallbackEvidence)) OR retryDue) AS localDue,
      (CASE WHEN paidCursor>=${PHOTO_SNAPSHOT} THEN paidCursor<>photoSnapshot ELSE legacyPhotoChanged END) AS photoChanged
    FROM (` : ''}
    SELECT album.id AS projectId, UNIX_TIMESTAMP(album.created_at)*1000 AS createdAt,
      COALESCE(e.id,0) AS eventId, COALESCE(e.name,album.name) AS name, s.name AS sectionName, s.id AS sectionId,
      f.id AS photoId,IF(b.section_id IS NULL,LEFT(album.description,2000),NULL) AS albumDescription,
      DATE_FORMAT(COALESCE(e.event_date,IF(b.section_id IS NULL,album.event_date,NULL)),'%Y-%m-%d') AS eventDate,
      w.fingerprint,w.round_no AS roundNo,w.failures,w.last_success AS lastSuccess,w.last_novel AS lastNovelAt,
      w.next_run AS nextRun,w.last_photo AS lastPhoto,
      COALESCE(w.last_visual_at,base.last_visual_at,0) AS lastVisualAt,
      COALESCE(w.last_visual_photo,base.last_visual_photo,0) AS lastVisualPhoto,
      base.fingerprint AS baseFingerprint,base.round_no AS baseRound,base.failures AS baseFailures,
      base.last_success AS baseSuccess,base.last_novel AS baseNovel,base.last_photo AS basePhoto,base.next_run AS baseNext,
      ${timed ? `${latestSuccess} AS latestSuccess,
      CASE WHEN ${baseNewer} THEN COALESCE(base.next_run,0) ELSE COALESCE(w.next_run,0) END AS effectiveNext,
      CASE WHEN ${baseNewer} THEN COALESCE(base.failures,0) ELSE COALESCE(w.failures,0) END AS effectiveFailures,
      ${photoSnapshot} AS photoSnapshot,${paidCursor} AS paidCursor,
      (w.fingerprint IS NULL OR COALESCE(NOT ${baseNewer},1)) AS ownsPaidCursor,
      ${fallbackEvidence} AS fallbackEvidence,
      (${pendingVisual(retry.sql)} AND EXISTS (SELECT 1 FROM photos p WHERE ${photoScope} AND NULLIF(p.thumb_url,'') IS NOT NULL)) AS retryDue,
      CASE WHEN ${paidCursor}<${PHOTO_SNAPSHOT} THEN f.id<>${paidCursor} OR EXISTS (
        SELECT 1 FROM photos p WHERE ${photoScope}
          AND p.activity_media_version>(${latestSuccess}) AND p.activity_media_version<=?
      ) ELSE 0 END AS legacyPhotoChanged,
      (SELECT MAX(UNIX_TIMESTAMP(h.created_at)*1000) FROM activity_history h
        JOIN activity_assets a ON a.id=h.asset_id AND a.event_id=h.event_id AND a.state='linked'
        WHERE h.event_id=e.id AND h.action='linked'
          AND h.created_at>FROM_UNIXTIME((${latestSuccess})/1000)
          AND h.created_at<=FROM_UNIXTIME(?/1000)
          AND a.published_at IS NOT NULL
          AND DATEDIFF(a.published_at,'1970-01-01')>=FLOOR(((${latestSuccess})+28800000)/86400000)
          AND a.published_at<=?
          AND NOT EXISTS (SELECT 1 FROM activity_history earlier WHERE earlier.event_id=h.event_id
            AND earlier.asset_id=h.asset_id AND earlier.action='linked' AND earlier.id<h.id)
          AND NOT EXISTS (SELECT 1 FROM activity_web_reviews review
            JOIN activity_web_candidates candidate ON candidate.candidate_key=review.candidate_key
            LEFT JOIN activity_web_photo_evidence visual ON visual.candidate_key=review.candidate_key
            WHERE review.asset_id=a.id AND JSON_UNQUOTE(COALESCE(${metadataSql('candidate.blocks', '.textCopy')},
              JSON_EXTRACT(visual.photo_refs,'$.textCopy')))='true')
          AND NOT EXISTS (
            SELECT 1 FROM activity_web_candidates old WHERE old.scope_key=e.scope_key AND old.project_id=album.id
              AND b.section_id IS NULL AND old.event_id=0
              AND (old.fingerprint=base.fingerprint OR old.fingerprint=w.fingerprint) AND old.source_url=a.source_url
          )
      ) AS approvalAt` : '0 AS localDue,0 AS photoChanged,NULL AS approvalAt'}
    FROM projects album CROSS JOIN (SELECT ? AS scopeKey) albumScope
    LEFT JOIN activity_albums b ON b.project_id=album.id AND b.detached=0
    LEFT JOIN activity_events e ON e.id=b.event_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=album.id
    JOIN photos f ON f.id=(${latestPhoto})
    LEFT JOIN activity_web_polls w ON w.project_id=album.id AND w.event_id=COALESCE(b.event_id,0) AND w.scope_key=albumScope.scopeKey
    LEFT JOIN activity_web_polls base ON b.event_id IS NOT NULL AND b.section_id IS NULL
      AND base.scope_key=e.scope_key AND base.project_id=album.id AND base.event_id=0
      AND (w.fingerprint IS NOT NULL OR (e.name=album.name
        AND (e.event_date IS NULL OR album.event_date IS NULL OR e.event_date=album.event_date)))
    WHERE album.organization_id=? AND album.unit_id=? AND album.restricted_to_user_id IS NULL
      AND (e.scope_key=? OR b.event_id IS NULL) AND (b.section_id IS NULL OR s.id IS NOT NULL)
    ${where.map(condition => ' AND ' + condition).join('')}
    ${timed ? ') media' : ''}
  ) jobs` + (timed ? ` WHERE ${localOnly ? 'localDue' : `(localDue OR (
    latestSuccess<=?
    AND (fingerprint<>baseFingerprint OR COALESCE(baseFailures,0) % ${NO_QUERY}<${ATTEMPT_PENDING} OR baseNext<=?)
    AND (COALESCE(failures,0) % ${NO_QUERY}<${ATTEMPT_PENDING} OR nextRun<=?)
    AND (fingerprint IS NULL OR effectiveNext<=? OR (effectiveFailures=0 AND (photoChanged OR approvalAt IS NOT NULL))
      OR (effectiveFailures=${NO_QUERY} AND photoChanged))
  ))`}
    ORDER BY ${localOnly ? 'lastVisualAt' : 'CASE WHEN effectiveNext<=? THEN effectiveNext ELSE ? END, lastVisualAt'},
      createdAt DESC,projectId DESC,eventId LIMIT ?` : ''),
  timed ? [...edition.params, ...retry.params, ...edition.params, now, now, chinaDay(now), ...params,
    ...(localOnly ? [] : [Math.max(0, now - MIN_POLL_MS), now, now, now, now, now]), limit] : params);
  return rows.map(row => {
    // Only the inferred date may leave this process, never the description or photo metadata.
    const date = row.eventDate || albumClues({ name: row.name, albumDescription: row.albumDescription }).date || null;
    const event = { organization: config.organization, name: row.name, date, sectionName: row.sectionName };
    const sectionId = row.sectionId == null ? null : Number(row.sectionId);
    const fingerprint = hash(sectionId == null ? event : [event, sectionId]);
    const state = pollState(row, fingerprint, now);
    const photoSnapshot = timed ? Number(row.photoSnapshot) : null;
    const seedPaidCursor = timed && state.lastSuccess > 0 && row.ownsPaidCursor &&
      Number(row.paidCursor) < PHOTO_SNAPSHOT && !state.photoChanged;
    return { scope, projectId: Number(row.projectId), eventId: Number(row.eventId), sectionId, photoId: row.photoId,
      createdAt: Number(row.createdAt), event, fingerprint, ...state, photoSnapshot, seedPaidCursor };
  });
}

async function remaining(db, scope, day, budget) {
  const [[{ used }]] = await db.query(`SELECT SUM(quota_used) AS used FROM activity_web_polls
    WHERE scope_key=? AND quota_day=?`, [scope, day]);
  return Math.max(0, budget - Number(used));
}

const whereCandidate = 'scope_key=? AND project_id=? AND event_id IN (0,?) AND fingerprint=?';
const values = job => [job.scope, job.projectId, job.eventId, job.fingerprint];

// Exclude obsolete editions before LIMIT and before checking for duplicates.
// In particular, never advance an inaccessible edition's photo cursor. When a
// subscription is restored the pending evidence will be eligible for a refresh.
function currentEdition(keys, candidate = 'w') {
  const blocks = candidate + '.blocks';
  const feed = metadataSql(blocks, '.feed');
  if (!Array.isArray(keys) || !keys.length) return { sql: feed + ' IS NULL', params: [] };
  return {
    sql: `(${feed} IS NULL OR EXISTS (SELECT 1 FROM activity_intel_articles ia
      WHERE ia.id=CAST(JSON_UNQUOTE(${metadataSql(blocks, '.feed.id')}) AS UNSIGNED)
        AND ia.scope_key=${candidate}.scope_key AND ia.feed_key IN (?) AND ia.channel='公众号'
        AND CAST(ia.version AS BINARY)=JSON_UNQUOTE(${metadataSql(blocks, '.feed.version')})
        AND CAST(ia.source_url AS BINARY)=${candidate}.source_url))`,
    params: [keys],
  };
}

// Face indexing may finish after the photo cursor has settled. Only probe
// pending scene pairs and only in an opted-in workspace. Existing pairs get
// one chance on activation, without a new paid request or a face-table scan.
function retryDue(now, groupFaces, w = 'w', v = 'v') {
  const field = path => evidenceSql(path, w + '.blocks', v + '.photo_refs');
  const time = path => 'CAST(JSON_UNQUOTE(' + field(path) + ') AS UNSIGNED)';
  const retry = time('.retryAt') + '<=?';
  if (groupFaces !== true) return { sql: retry, params: [now] };
  return {
    sql: `(${retry} OR (${w}.partial=0 AND JSON_LENGTH(${field('.sceneRefs')})=2
      AND ${field('.groupRevision')} IS NULL AND ${field('.retryAt')} IS NULL
      AND COALESCE(${time('.groupAttempts')},0)<2 AND COALESCE(${time('.groupNext')},0)<=?))`,
    params: [now, now],
  };
}

// Do not send unpublished notes or summaries typed into a manual entry to a provider.
async function confirmedByEvent(db, scope, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const [rows] = await db.query(`SELECT * FROM (
    SELECT a.event_id AS eventId, a.title, DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
      LEFT(c.plain_text,1600) AS plainText,ROW_NUMBER() OVER (PARTITION BY a.event_id ORDER BY a.id DESC) AS positionNo
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_article_archives c ON c.asset_id=a.id AND c.plain_text<>''
    WHERE a.event_id IN (?) AND e.scope_key=? AND a.state='linked'
  ) ranked WHERE positionNo<=3 ORDER BY positionNo`, [ids, scope]);
  for (const { eventId, title, publishedAt, plainText } of rows) {
    const id = Number(eventId);
    if (!out.has(id)) out.set(id, []);
    out.get(id).push({ title, publishedAt, plainText });
  }
  return out;
}

// Match the same beginning, middle and ending used for in-memory copies.
function comparisonText(column) {
  const width = COPY_BODY_LIMIT / 3;
  return `CASE WHEN CHAR_LENGTH(${column})<=${COPY_BODY_LIMIT} THEN ${column}
    ELSE CONCAT(LEFT(${column},${width}),SUBSTRING(${column},1+FLOOR((CHAR_LENGTH(${column})-${width})/2),${width}),
      RIGHT(${column},${width})) END`;
}

function comparisonRow(row) {
  return { ...row, imageUrls: parsed(row.imageUrls, []), photoRefs: parsed(row.photoRefs, []) };
}

async function history(db, job, keys) {
  const edition = currentEdition(keys);
  const [seen] = await db.query(`SELECT w.title,w.source_url AS url,${comparisonText('w.plain_text')} AS plainText,
    JSON_EXTRACT(w.blocks,'$[*].url') AS imageUrls,v.photo_refs AS photoRefs
    FROM activity_web_candidates w LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
    WHERE w.scope_key=? AND w.project_id=? AND w.event_id IN (0,?) AND w.fingerprint=?
      AND ${edition.sql}
    ORDER BY w.discovered_at DESC,w.candidate_key LIMIT 60`, [...values(job), ...edition.params]);
  // Capture the event's indexed history cursor in the same snapshot as its assets.
  const [assets] = job.eventId ? await db.query(`SELECT a.id AS assetId,a.state,a.title,a.source_url AS url,DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
    (SELECT MAX(id) FROM activity_history WHERE event_id=?) AS historyId,
    ${comparisonText('c.plain_text')} AS plainText,JSON_EXTRACT(c.blocks,'$[*].url') AS imageUrls,v.photo_refs AS photoRefs,
    (SELECT MIN(UNIX_TIMESTAMP(h.created_at)*1000) FROM activity_history h
      WHERE h.event_id=a.event_id AND h.asset_id=a.id AND h.action='linked') AS approvedAt
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    LEFT JOIN activity_web_reviews r ON r.asset_id=a.id
    LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=r.candidate_key
    WHERE a.event_id=? AND e.scope_key=? ORDER BY a.id DESC LIMIT 60`, [job.eventId, job.eventId, job.scope]) : [[]];
  const confirmed = (await confirmedByEvent(db, job.scope, [job.eventId].filter(Boolean))).get(job.eventId) || [];
  return { confirmed, previous: [...assets, ...seen].map(comparisonRow), historyId: assets[0]?.historyId ?? 0 };
}

// A pending asset can be linked without receiving a new asset ID.
async function linkedSince(db, job, historyId) {
  if (!job.eventId) return [];
  const [rows] = await db.query(`SELECT a.title,a.source_url AS url,
    ${comparisonText('c.plain_text')} AS plainText,JSON_EXTRACT(c.blocks,'$[*].url') AS imageUrls,v.photo_refs AS photoRefs
    FROM activity_history h JOIN activity_assets a ON a.id=h.asset_id AND a.event_id=h.event_id
    JOIN activity_events e ON e.id=a.event_id
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    LEFT JOIN activity_web_reviews r ON r.asset_id=a.id
    LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=r.candidate_key
    WHERE h.event_id=? AND h.id>? AND h.action='linked' AND a.state='linked' AND e.scope_key=?
    ORDER BY h.id DESC LIMIT 60`, [job.eventId, historyId, job.scope]);
  return rows.map(comparisonRow);
}

// The similarity window is bounded, but an old URL must never cause another
// boost when the article reappears beyond that window.
async function unseen(db, job, links, keys) {
  if (!links.length) return [];
  const edition = currentEdition(keys);
  const urls = links.map(row => row.url);
  const hashes = urls.flatMap(url => [hash(url), hash(otherProtocol(url))]);
  const [rows] = await db.query('SELECT source_url AS url FROM activity_web_candidates w WHERE ' + whereCandidate +
    ' AND source_url IN (?) AND ' + edition.sql +
    ' UNION SELECT source_url FROM activity_assets WHERE event_id=? AND url_hash IN (?)',
  [...values(job), urls, ...edition.params, job.eventId, hashes]);
  const seen = new Set(rows.flatMap(({ url }) => [url, otherProtocol(url)]));
  return links.filter(row => !seen.has(row.url));
}

async function rejectedEditions(db, job) {
  if (!job.eventId) return [];
  const [rows] = await db.query(`SELECT w.reason AS evidence,w.title,LEFT(w.plain_text,12000) AS plainText,
    DATE_FORMAT(w.published_at,'%Y-%m-%d') AS publishedAt,w.discovered_at AS discoveredAt,
    JSON_LENGTH(JSON_SEARCH(w.blocks,'all','image',NULL,'$[*].type')) AS imageCount,
    v.photo_refs AS photoRefs,
    (SELECT UNIX_TIMESTAMP(h.created_at)*1000 FROM activity_history h
      WHERE h.event_id=a.event_id AND h.asset_id=a.id AND h.action='excluded'
      ORDER BY h.id DESC LIMIT 1) AS excludedAt
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_web_reviews r ON r.asset_id=a.id
    JOIN activity_web_candidates w ON w.candidate_key=r.candidate_key
    JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
    WHERE a.event_id=? AND a.state='excluded' AND e.scope_key=?
      AND w.scope_key=e.scope_key AND w.project_id=? AND w.event_id IN (0,a.event_id)
      AND w.fingerprint=? AND w.partial=0 AND CHAR_LENGTH(w.plain_text)<=12000
    ORDER BY a.id DESC LIMIT 60`, [job.eventId, job.scope, job.projectId, job.fingerprint]);
  return rows;
}

// Reuse the stored edition, without repeating text verification or inserting a candidate.
async function refreshableCandidates(db, job, sample, now, keys, groupFaces, { inspectGroup = false } = {}) {
  const edition = currentEdition(keys);
  const retry = retryDue(now, groupFaces);
  // A change elsewhere in a large album can wake the worker. Only reload a
  // previously used off-sample frame if that particular ID or version changed.
  const changedPin = `EXISTS (SELECT 1 FROM JSON_TABLE(${metadataSql('w.blocks', '.pins')},
      '$[*]' COLUMNS (photoId BIGINT PATH '$[0]', mediaVersion BIGINT PATH '$[1]')) pin
    LEFT JOIN photos p ON p.id=pin.photoId AND p.project_id=w.project_id
      AND p.activity_media_version=pin.mediaVersion
    WHERE p.id IS NULL)`;
  // The matcher may finish clustering a face without replacing the photo.
  // Rotate just one pending edition during an existing poll, after actual
  // media changes and failures have been handled.
  const selection = inspectGroup
    ? { sql: `${evidenceSql('.groupRevision')} IS NOT NULL AND ${evidenceSql('.retryAt')} IS NULL`,
      params: [], order: 'CRC32(CONCAT(?,w.candidate_key)),w.candidate_key LIMIT 1', seed: [job.round] }
    : { sql: `COALESCE(JSON_UNQUOTE(${evidenceSql('.sample')}),'')<>? OR ${retry.sql} OR ${changedPin}`,
      params: [sample, ...retry.params], order: 'w.discovered_at DESC,w.candidate_key LIMIT 3', seed: [] };
  const [rows] = await db.query(`SELECT w.candidate_key AS reportKey,w.source_url AS url,w.plain_text AS plainText,
    w.blocks,w.partial,v.photo_refs AS photoRefs FROM activity_web_candidates w
    LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
    WHERE w.scope_key=? AND w.project_id=? AND w.event_id IN (0,?) AND w.fingerprint=?
      AND JSON_SEARCH(w.blocks,'one','image',NULL,'$[*].type') IS NOT NULL
      AND (${selection.sql})
      AND ${pendingEvidence('?', 'w')} AND ${edition.sql}
    ORDER BY ${selection.order}`, [...values(job), ...selection.params, job.eventId, ...edition.params, ...selection.seed]);
  return rows.map(row => {
    const blocks = parsed(row.blocks, []);
    return { ...row, blocks, photoRefs: readEvidence(row.photoRefs, blocks[0]?.activityWebEvidence) };
  });
}

async function writePhotoEvidence(db, key, evidence) {
  const { refs, metadata } = splitEvidence(evidence);
  await db.query(`UPDATE activity_web_candidates SET blocks=JSON_SET(blocks,'${evidencePath}',CAST(? AS JSON))
    WHERE candidate_key=?`, [JSON.stringify(metadata), key]);
  await db.query(`INSERT INTO activity_web_photo_evidence(candidate_key,photo_refs)
    VALUES (?,?) ON DUPLICATE KEY UPDATE photo_refs=VALUES(photo_refs)`, [key, JSON.stringify(refs)]);
}

async function savePhotoEvidence(db, job, changes) {
  for (const { reportKey, evidence } of changes) {
    const [rows] = await db.query(`SELECT w.candidate_key FROM activity_web_candidates w
      WHERE w.scope_key=? AND w.project_id=? AND w.event_id IN (0,?) AND w.fingerprint=? AND w.candidate_key=?
        AND ${pendingEvidence('?', 'w')} FOR UPDATE`, [...values(job), reportKey, job.eventId]);
    if (rows.length) await writePhotoEvidence(db, reportKey, evidence);
  }
}

// Find transitional rows without holding any locks across the scope scan.
async function legacyPhotoEvidence(db, scope) {
  const [rows] = await db.query(`SELECT w.candidate_key AS reportKey
    FROM activity_web_candidates w JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
    WHERE w.scope_key=? AND JSON_TYPE(JSON_EXTRACT(v.photo_refs,'$.refs'))='ARRAY'
      AND JSON_TYPE(JSON_EXTRACT(w.blocks,'$[0]'))='OBJECT'
    ORDER BY w.discovered_at DESC,w.candidate_key LIMIT 20`, [scope]);
  return rows;
}

async function normalizePhotoEvidence(db, scope, rows) {
  for (const { reportKey } of rows) {
    const [[row]] = await db.query(`SELECT v.photo_refs AS photoRefs
      FROM activity_web_candidates w JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
      WHERE w.candidate_key=? AND w.scope_key=? FOR UPDATE`, [reportKey, scope]);
    const evidence = parsed(row?.photoRefs, {});
    if (Array.isArray(evidence.refs)) await writePhotoEvidence(db, reportKey, evidence);
  }
}

// Materialize the inherited schedule without inheriting the old row's quota charge.
async function inheritBoundPoll(db, job, now) {
  await db.query(`INSERT INTO activity_web_polls
    (scope_key,project_id,event_id,fingerprint,next_run,last_success,last_novel,last_photo,round_no,failures,quota_day,quota_used,
      last_visual_at,last_visual_photo)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?) ON DUPLICATE KEY UPDATE fingerprint=fingerprint`,
  [...values(job), job.nextRun, job.lastSuccess, job.lastNovelAt, job.lastPhoto, job.round, storedFailure(job), chinaDay(now),
    job.lastVisualAt, job.lastVisualPhoto]);
}

async function markVisualProgress(db, job, checkedAt, advance = true) {
  // Rotate through early wakeups even if the latest approval has no text,
  // duplicates an old edition, or the remaining candidates need a later pass.
  if (!advance) {
    await db.query(`UPDATE activity_web_polls SET last_visual_at=?
      WHERE scope_key=? AND project_id=? AND event_id=? AND fingerprint=?`,
    [checkedAt, job.scope, job.projectId, job.eventId, job.pollFingerprint]);
    return;
  }
  await db.query(`UPDATE activity_web_polls SET last_visual_at=?,last_visual_photo=?,
    last_photo=CASE WHEN ? AND last_photo=? THEN ? ELSE last_photo END
    WHERE scope_key=? AND project_id=? AND event_id=? AND fingerprint=?`,
  [checkedAt, photoCursor(job), job.seedPaidCursor ? 1 : 0, Number(job.lastPhoto) || 0, photoCursor(job),
    job.scope, job.projectId, job.eventId, job.pollFingerprint]);
}

// Charge before the external request. If finish never commits, the durable
// reservation disables photo wakes and expires after the same 12h floor.
async function reserve(db, job, now) {
  await db.query(`INSERT INTO activity_web_polls
    (scope_key,project_id,event_id,fingerprint,next_run,quota_day,last_photo,failures,quota_used)
    VALUES (?,?,?,?,?,?,?,?,1) ON DUPLICATE KEY UPDATE
      quota_used=IF(quota_day=VALUES(quota_day),quota_used+1,1),quota_day=VALUES(quota_day),
      last_photo=VALUES(last_photo),next_run=VALUES(next_run),failures=VALUES(failures)`,
  [...values(job), now + MIN_POLL_MS, chinaDay(now), photoCursor(job), pendingFailure(job)]);
}

async function finish(db, job, now, schedule, accepted, charged, keys) {
  await db.beginTransaction();
  try {
    // The feed may change while the verifier runs. Pin the surviving editions
    // through the candidate insert and the corresponding poll update.
    if (accepted.some(row => row.feed)) {
      const current = await activeSources(db, job.scope, keys, accepted, { lock: true });
      accepted = accepted.filter(row => !row.feed || current.has(sourceKey(row)));
    }
    const nextRun = schedule(accepted);
    if (nextRun == null) {
      await db.rollback();
      return 0;
    }
    for (const item of accepted) {
      const key = hash([...values(job), item.url, ...(item.feed ? [item.feed.id, item.feed.version] : [])]);
      const blocks = item.photoEvidence && item.blocks.length
        ? withEvidence(item.blocks, splitEvidence(item.photoEvidence).metadata) : item.blocks;
      await db.query(`INSERT INTO activity_web_candidates
        (scope_key,project_id,event_id,fingerprint,candidate_key,title,source_url,published_at,reason,plain_text,blocks,partial,discovered_at,wechat_layout)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE candidate_key=candidate_key`,
      [...values(job), key, item.title, item.url, item.publishedAt, item.evidence,
        item.plainText, JSON.stringify(blocks), item.partial ? 1 : 0, now, item.layout || null]);
      if (item.photoRefs) {
        await db.query(`INSERT INTO activity_web_photo_evidence(candidate_key,photo_refs)
          VALUES (?,?) ON DUPLICATE KEY UPDATE candidate_key=candidate_key`, [key, JSON.stringify(item.photoRefs)]);
      }
    }
    await db.query(`INSERT INTO activity_web_polls
      (scope_key,project_id,event_id,fingerprint,next_run,last_success,last_novel,round_no,failures,quota_day,quota_used,last_photo)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE fingerprint=VALUES(fingerprint),next_run=VALUES(next_run),
      last_photo=VALUES(last_photo),
      last_success=VALUES(last_success),last_novel=VALUES(last_novel),round_no=VALUES(round_no),failures=VALUES(failures)`,
    [...values(job), nextRun, job.lastSuccess, job.lastNovelAt, job.round, storedFailure(job), chinaDay(now), charged ? 1 : 0, photoCursor(job)]);
    await db.commit();
    return accepted.length;
  } catch (error) { await db.rollback(); throw error; }
}

// Use the same candidate predicate for the badge and for review, including
// suggestions found on an album before an editor attached the same event.
async function listPending(db, ctx, options, { exclusions, manualUrl, lock = false } = {}) {
  if (!ctx.web) return [];
  const jobs = await targets(db, ctx.scope, ctx.web, options);
  if (!jobs.length) return [];
  const edition = currentEdition(ctx.intelKeys);
  const [rows] = await db.query(`SELECT t.eventId,t.projectId,w.candidate_key AS reportKey,w.title,w.source_url AS url,
    DATE_FORMAT(w.published_at,'%Y-%m-%d') AS publishedAt,w.reason AS evidence,LEFT(w.plain_text,12000) AS plainText,
    IF(w.partial=0 AND CHAR_LENGTH(w.plain_text)<=12000,1,0) AS completeText,
    v.photo_refs AS photoRefs,${metadataSql('w.blocks')} AS photoMetadata,w.discovered_at AS discoveredAt,w.partial,
    CASE WHEN v.photo_refs IS NOT NULL AND w.partial=0 AND CHAR_LENGTH(w.plain_text)<=12000
      THEN JSON_LENGTH(JSON_SEARCH(w.blocks,'all','image',NULL,'$[*].type')) END AS imageCount FROM (` +
    jobs.map(() => 'SELECT ? AS scopeKey, ? AS projectId, ? AS eventId, ? AS fingerprint').join(' UNION ALL ') +
    `) t JOIN activity_web_candidates w ON w.project_id=t.projectId AND w.scope_key=t.scopeKey
      AND w.event_id IN (0,t.eventId) AND w.fingerprint=t.fingerprint
      LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
      WHERE ${sourceUnassociated('t.eventId', 'w.source_url')} AND ${edition.sql}
      ${manualUrl ? 'AND w.source_url=?' : ''}
      ORDER BY w.discovered_at DESC,w.candidate_key LIMIT 60`,
  [...jobs.flatMap(values), ...edition.params, ...(manualUrl ? [manualUrl] : [])]);
  const eventIds = [...new Set(rows.map(r => Number(r.eventId)).filter(Boolean))];
  const confirmed = await confirmedByEvent(db, ctx.scope, eventIds);
  if (!manualUrl) exclusions ??= await loadExclusions(db, ctx.scope, eventIds);
  // A newly confirmed edition can invalidate earlier hits. Recheck the stored
  // literal quote against today's references before counting, listing or saving.
  const seen = new Set(), pending = [], contexts = new Map(), revisions = new Map();
  const evidenceByRow = new Map(rows.map(row => [row.reportKey, readEvidence(row.photoRefs, row.photoMetadata)]));
  const activeFeeds = await activeSources(db, ctx.scope, ctx.intelKeys,
    rows.map(row => ({ url: row.url, feed: evidenceByRow.get(row.reportKey)?.feed })), { lock });
  let faceAccess;
  for (const { eventId: rawId, projectId, evidence, plainText, completeText, photoRefs, photoMetadata, discoveredAt, partial, imageCount, ...item } of rows) {
    const eventId = Number(rawId);
    const key = eventId + ':' + item.url;
    if (seen.has(key) || (!manualUrl && wasExcluded(exclusions.get(eventId),
      { ...item, copyText: completeText ? plainText : null }))) continue;
    const job = jobs.find(j => j.eventId === eventId && j.projectId === Number(projectId));
    if (!job) continue;
    const stored = evidenceByRow.get(item.reportKey);
    if (stored?.feed && !activeFeeds.has(sourceKey({ url: item.url, feed: stored.feed }))) continue;
    let event = job.event, signals, groupVerified = false;
    // Never download or compare images inside the review request. A moved or
    // removed photograph no longer contributes to its old recommendation.
    if (photoRefs != null) {
      if (!contexts.has(job)) {
        const photos = await albumSample(db, job);
        const day = !job.event.date && photos.length ? await albumDay(db, job) : null;
        const earlier = rows.filter(r => Number(r.eventId) === eventId && Number(r.projectId) === job.projectId)
          .map(r => evidenceByRow.get(r.reportKey));
        const context = await reviewContext(db, job, photos, day, earlier);
        const rejected = !manualUrl && exclusions.get(eventId)?.size ? await rejectedEditions(db, job) : [];
        contexts.set(job, { context, rejected });
      }
      const { context, rejected } = contexts.get(job);
      event = datedEvent(event, context);
      const scene = readSceneRefs(context, stored);
      if (scene.length && stored.groupRevision && ctx.web.groupFaces === true) {
        faceAccess ??= (await require('../face_access').getFacePermissions(ctx.workspace, db)).search;
        if (faceAccess) {
          const pair = JSON.stringify([job.projectId, job.sectionId, ...scene]);
          if (!revisions.has(pair)) revisions.set(pair, await groupRevision(db, job, scene));
          groupVerified = revisions.get(pair) === stored.groupRevision;
        }
      }
      // One ambiguous photo alone gives no geometric fallback. On withdrawal
      // of access or a changed face record, require independent evidence.
      const support = supportFor(context, plainText, readRefs(context, stored), event.date, scene,
        groupVerified ? stored.groupRevision : null, stored?.sceneSet);
      if ((stored?.feed || stored?.directory) && !support.refs.length && !support.sceneRefs) continue;
      if (isRejectedEdition(event, { ...item, plainText, partial, imageCount, discoveredAt }, support, rejected)) continue;
      signals = support.signals;
    }
    const decision = assess(event, confirmed.get(eventId) || [], { ...item, plainText, partial },
      { index: 0, sameEvent: true, evidence }, signals, { groupVerified });
    if (decision) {
      seen.add(key);
      pending.push({ ...item, eventId, summary: plainText.slice(0, 200), reason: decision.reason,
        ...(stored?.feed && { fromSubscription: true }),
        ...(stored?.directory && { fromDirectory: true }) });
    }
  }
  return pending;
}

async function pendingCounts(db, ctx, events, unboundProjectId = null) {
  const eventIds = events.filter(e => e.canEdit).map(e => e.id);
  if (!ctx.web || (!eventIds.length && !unboundProjectId)) return new Map();
  const options = unboundProjectId ? { projectId: unboundProjectId, eventId: 0 } : { eventIds };
  const counts = new Map();
  for (const { eventId } of await listPending(db, ctx, options)) {
    counts.set(eventId, (counts.get(eventId) || 0) + 1);
  }
  return counts;
}

async function recommendations(db, ctx, options, review) {
  const rows = await listPending(db, ctx, options, review);
  return rows.slice(0, 20).map(item => ({ ...item, fromWeb: true, ...webPublication(item.url) }));
}

async function recordReview(db, assetId, key) {
  await db.query('INSERT INTO activity_web_reviews(asset_id,candidate_key) VALUES (?,?)', [assetId, key]);
}

module.exports = { targets, inheritBoundPoll, refreshableCandidates, savePhotoEvidence, markVisualProgress, legacyPhotoEvidence, normalizePhotoEvidence, history, linkedSince, unseen, rejectedEditions, reserve, remaining, finish, recommendations, pendingCounts, recordReview };
