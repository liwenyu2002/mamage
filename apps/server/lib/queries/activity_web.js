const { hash, parsed } = require('../wechat_monitor_content');
const { chinaDay, albumClues } = require('../activity_candidates');
const { assess } = require('../activity_web_policy');
const { loadExclusions, wasExcluded } = require('../activity_candidate_feedback');
const { isRejectedEdition } = require('../activity_web_feedback');
const { MIN_POLL_MS } = require('../activity_web_schedule');
const { albumSample } = require('./activity_web_album');
const { albumContext, datedEvent, readRefs, supportFor } = require('../activity_web_context');

// The scheduler caps consecutive failures at seven. The next bit marks a
// charged attempt whose finish transaction has not committed.
const ATTEMPT_PENDING = 8;

// Also used when presenting and accepting candidates. Re-evaluate the exact
// scope, public album, current section and event on every read.
async function targets(db, scope, config, { now, limit, projectId, eventId, eventIds } = {}) {
  const [org, unit] = scope.split(':').map(Number);
  const params = [scope, org, unit, scope];
  const where = [];
  if (config.projects) { where.push('p.id IN (?)'); params.push(config.projects); }
  if (projectId) { where.push('p.id=?'); params.push(projectId); }
  if (eventId != null) { where.push('COALESCE(e.id,0)=?'); params.push(eventId); }
  if (eventIds) { where.push('b.event_id IN (?)'); params.push(eventIds); }
  if (now) {
    // New photos may advance a slow poll, never a pending retry.
    where.push(`(COALESCE(w.next_run,0)<=? OR
      (w.failures=0 AND f.id>w.last_photo AND w.last_success>0))`);
    // Apply the same floor to photo wakes and stored 2h/6h deadlines.
    where.push('COALESCE(w.last_success,0)<=?');
    // Saving a first article turns event 0 into a bound whole-album event.
    // Do not pay for the same album again at the next scheduler tick.
    where.push(`(b.section_id IS NOT NULL OR b.event_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM activity_web_polls base WHERE base.scope_key=? AND base.project_id=p.id
        AND base.event_id=0 AND (base.last_success>? OR
          (base.failures>=${ATTEMPT_PENDING} AND base.next_run>?))))`);
    const deadline = Math.max(0, now - MIN_POLL_MS);
    params.push(now, deadline, scope, deadline, now, limit);
  }
  const [rows] = await db.query(`SELECT p.id AS projectId, UNIX_TIMESTAMP(p.created_at)*1000 AS createdAt,
      COALESCE(e.id,0) AS eventId, COALESCE(e.name,p.name) AS name, s.name AS sectionName, s.id AS sectionId,
      f.id AS photoId,IF(b.section_id IS NULL,LEFT(p.description,2000),NULL) AS albumDescription,
      DATE_FORMAT(COALESCE(e.event_date,IF(b.section_id IS NULL,p.event_date,NULL)),'%Y-%m-%d') AS eventDate,
      w.fingerprint,w.round_no AS roundNo,w.failures,w.last_success AS lastSuccess,w.last_novel AS lastNovelAt
    FROM projects p
    LEFT JOIN activity_albums b ON b.project_id=p.id AND b.detached=0
    LEFT JOIN activity_events e ON e.id=b.event_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=p.id
    JOIN photos f ON f.id=(SELECT x.id FROM photos x WHERE x.project_id=p.id
      AND (b.section_id IS NULL OR x.timeline_section_id=b.section_id) ORDER BY x.id DESC LIMIT 1)
    LEFT JOIN activity_web_polls w ON w.project_id=p.id AND w.event_id=COALESCE(b.event_id,0) AND w.scope_key=?
    WHERE p.organization_id=? AND p.unit_id=? AND p.restricted_to_user_id IS NULL
      AND (e.scope_key=? OR b.event_id IS NULL) AND (b.section_id IS NULL OR s.id IS NOT NULL)
      ` + where.map(condition => ' AND ' + condition).join('') +
    (now ? ' ORDER BY COALESCE(w.next_run,0),p.created_at DESC,p.id DESC,e.id LIMIT ?' : ''), params);
  return rows.map(row => {
    // Only the inferred date may leave this process, never the description or photo metadata.
    const date = row.eventDate || albumClues({ name: row.name, albumDescription: row.albumDescription }).date || null;
    const event = { organization: config.organization, name: row.name, date, sectionName: row.sectionName };
    const sectionId = row.sectionId == null ? null : Number(row.sectionId);
    const fingerprint = hash(sectionId == null ? event : [event, sectionId]);
    const same = fingerprint === row.fingerprint;
    return { scope, projectId: Number(row.projectId), eventId: Number(row.eventId), sectionId, photoId: row.photoId,
      createdAt: Number(row.createdAt), event, fingerprint,
      round: same ? Number(row.roundNo) : 0, failures: same ? Number(row.failures) % ATTEMPT_PENDING : 0,
      lastSuccess: same ? Number(row.lastSuccess) : 0, lastNovelAt: same ? Number(row.lastNovelAt) : 0 };
  });
}

async function remaining(db, scope, day, budget) {
  const [[{ used }]] = await db.query(`SELECT SUM(quota_used) AS used FROM activity_web_polls
    WHERE scope_key=? AND quota_day=?`, [scope, day]);
  return Math.max(0, budget - Number(used));
}

const whereCandidate = 'scope_key=? AND project_id=? AND event_id IN (0,?) AND fingerprint=?';
const values = job => [job.scope, job.projectId, job.eventId, job.fingerprint];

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

async function history(db, job) {
  const [seen] = await db.query(`SELECT title,source_url AS url,LEFT(plain_text,3000) AS plainText
    FROM activity_web_candidates WHERE ` + whereCandidate + ' ORDER BY discovered_at DESC LIMIT 60', values(job));
  const [assets] = job.eventId ? await db.query(`SELECT a.title,a.source_url AS url,LEFT(c.plain_text,3000) AS plainText
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    WHERE a.event_id=? AND e.scope_key=? ORDER BY a.id DESC LIMIT 60`, [job.eventId, job.scope]) : [[]];
  const confirmed = (await confirmedByEvent(db, job.scope, [job.eventId].filter(Boolean))).get(job.eventId) || [];
  return { confirmed, previous: [...assets, ...seen] };
}

// The similarity window is bounded, but an old URL must never cause another
// boost when the article reappears beyond that window.
async function unseen(db, job, links) {
  if (!links.length) return [];
  const urls = links.map(row => row.url);
  const [rows] = await db.query('SELECT source_url AS url FROM activity_web_candidates WHERE ' + whereCandidate +
    ' AND source_url IN (?) UNION SELECT source_url FROM activity_assets WHERE event_id=? AND source_url IN (?)',
  [...values(job), urls, job.eventId, urls]);
  const seen = new Set(rows.map(row => row.url));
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

// Charge before the external request. If finish never commits, the durable
// reservation disables photo wakes and expires after the same 12h floor.
async function reserve(db, job, now) {
  await db.query(`INSERT INTO activity_web_polls
    (scope_key,project_id,event_id,fingerprint,next_run,quota_day,last_photo,failures,quota_used)
    VALUES (?,?,?,?,?,?,?,?,1) ON DUPLICATE KEY UPDATE
      quota_used=IF(quota_day=VALUES(quota_day),quota_used+1,1),quota_day=VALUES(quota_day),
      last_photo=VALUES(last_photo),next_run=VALUES(next_run),failures=VALUES(failures)`,
  [...values(job), now + MIN_POLL_MS, chinaDay(now), job.photoId, ATTEMPT_PENDING + job.failures]);
}

async function finish(db, job, now, nextRun, accepted, charged) {
  await db.beginTransaction();
  try {
    for (const item of accepted) {
      const key = hash([...values(job), item.url]);
      await db.query(`INSERT INTO activity_web_candidates
        (scope_key,project_id,event_id,fingerprint,candidate_key,title,source_url,published_at,reason,plain_text,blocks,partial,discovered_at,wechat_layout)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE candidate_key=candidate_key`,
      [...values(job), key, item.title, item.url, item.publishedAt, item.evidence,
        item.plainText, JSON.stringify(item.blocks), item.partial ? 1 : 0, now, item.layout || null]);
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
    [...values(job), nextRun, job.lastSuccess, job.lastNovelAt, job.round, job.failures, chinaDay(now), charged ? 1 : 0, job.photoId]);
    await db.commit();
  } catch (error) { await db.rollback(); throw error; }
}

// Use the same candidate predicate for the badge and for review, including
// suggestions found on an album before an editor attached the same event.
async function listPending(db, ctx, options, { exclusions, manualUrl } = {}) {
  if (!ctx.web) return [];
  const jobs = await targets(db, ctx.scope, ctx.web, options);
  if (!jobs.length) return [];
  const [rows] = await db.query(`SELECT t.eventId,t.projectId,w.candidate_key AS reportKey,w.title,w.source_url AS url,
    DATE_FORMAT(w.published_at,'%Y-%m-%d') AS publishedAt,w.reason AS evidence,LEFT(w.plain_text,12000) AS plainText,
    IF(w.partial=0 AND CHAR_LENGTH(w.plain_text)<=12000,1,0) AS completeText,
    v.photo_refs AS photoRefs,w.discovered_at AS discoveredAt,w.partial,
    CASE WHEN v.photo_refs IS NOT NULL AND w.partial=0 AND CHAR_LENGTH(w.plain_text)<=12000
      THEN JSON_LENGTH(JSON_SEARCH(w.blocks,'all','image',NULL,'$[*].type')) END AS imageCount FROM (` +
    jobs.map(() => 'SELECT ? AS scopeKey, ? AS projectId, ? AS eventId, ? AS fingerprint').join(' UNION ALL ') +
    `) t JOIN activity_web_candidates w ON w.project_id=t.projectId AND w.scope_key=t.scopeKey
      AND w.event_id IN (0,t.eventId) AND w.fingerprint=t.fingerprint
      LEFT JOIN activity_web_photo_evidence v ON v.candidate_key=w.candidate_key
      WHERE NOT EXISTS (SELECT 1 FROM activity_assets a WHERE a.event_id=t.eventId AND a.source_url=w.source_url)
      ${manualUrl ? 'AND w.source_url=?' : ''}
      ORDER BY w.discovered_at DESC,w.candidate_key LIMIT 60`,
  [...jobs.flatMap(values), ...(manualUrl ? [manualUrl] : [])]);
  const eventIds = [...new Set(rows.map(r => Number(r.eventId)).filter(Boolean))];
  const confirmed = await confirmedByEvent(db, ctx.scope, eventIds);
  if (!manualUrl) exclusions ??= await loadExclusions(db, ctx.scope, eventIds);
  // A newly confirmed edition can invalidate earlier hits. Recheck the stored
  // literal quote against today's references before counting, listing or saving.
  const seen = new Set(), pending = [], contexts = new Map();
  for (const { eventId: rawId, projectId, evidence, plainText, completeText, photoRefs, discoveredAt, partial, imageCount, ...item } of rows) {
    const eventId = Number(rawId);
    const key = eventId + ':' + item.url;
    if (seen.has(key) || (!manualUrl && wasExcluded(exclusions.get(eventId),
      { ...item, copyText: completeText ? plainText : null }))) continue;
    const job = jobs.find(j => j.eventId === eventId && j.projectId === Number(projectId));
    if (!job) continue;
    let event = job.event, signals;
    // Never download or compare images inside the review request. A moved or
    // removed photograph no longer contributes to its old recommendation.
    if (photoRefs != null) {
      if (!contexts.has(job)) {
        const context = albumContext(await albumSample(db, job));
        const rejected = !manualUrl && exclusions.get(eventId)?.size ? await rejectedEditions(db, job) : [];
        contexts.set(job, { context, rejected });
      }
      const { context, rejected } = contexts.get(job);
      event = datedEvent(event, context);
      const support = supportFor(context, plainText, readRefs(context, parsed(photoRefs, [])), event.date);
      if (isRejectedEdition(event, { ...item, plainText, partial, imageCount, discoveredAt }, support, rejected)) continue;
      signals = support.signals;
    }
    const decision = assess(event, confirmed.get(eventId) || [], { ...item, plainText },
      { index: 0, sameEvent: true, evidence }, signals);
    if (decision) {
      seen.add(key);
      pending.push({ ...item, eventId, summary: plainText.slice(0, 200), reason: decision.reason });
    }
  }
  return pending;
}

async function pendingCounts(db, ctx, events) {
  const eventIds = events.filter(e => e.canEdit).map(e => e.id);
  if (!eventIds.length || !ctx.web) return new Map();
  const counts = new Map();
  for (const { eventId } of await listPending(db, ctx, { eventIds })) {
    counts.set(eventId, (counts.get(eventId) || 0) + 1);
  }
  return counts;
}

async function recommendations(db, ctx, options, review) {
  const rows = await listPending(db, ctx, options, review);
  return rows.slice(0, 20).map(item => ({ ...item, fromWeb: true, channel: '其他', sourceLabel: '全网报道' }));
}

async function recordReview(db, assetId, key) {
  await db.query('INSERT INTO activity_web_reviews(asset_id,candidate_key) VALUES (?,?)', [assetId, key]);
}

module.exports = { targets, history, unseen, rejectedEditions, reserve, remaining, finish, recommendations, pendingCounts, recordReview };
