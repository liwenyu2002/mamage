const { BEFORE, AFTER, ALBUM_DESCRIPTION_LIMIT, TEXT_LIMIT, chinaDay, albumClues, rankCandidates } = require('./activity_candidates');
const { hash, dateTimestamp, parsed } = require('./wechat_monitor_content');
const { isDuplicate } = require('./activity_web_policy');
const { loadExclusions, wasExcluded } = require('./activity_candidate_feedback');
const { webPhoto } = require('./queries/activity_web_album');

const DAY = 86400000;
const shift = (day, delta) => chinaDay(dateTimestamp(day) + delta * DAY);

const eligiblePhoto = alias => `${webPhoto.replaceAll('p.', alias + '.')}
  AND (${alias}.timeline_section_id IS NULL OR EXISTS (
    SELECT 1 FROM project_timeline_sections ps WHERE ps.id=${alias}.timeline_section_id AND ps.project_id=${alias}.project_id))`;

// Do not scan image data or queue work inside the upload request. The last inserted
// photo in the actual binding is a cheap change signal, not the event date.
async function targets(db, scope, keys, today, { projectId, eventIds } = {}) {
  const [org, unit] = scope.split(':').map(Number);
  const conditions = [], params = [scope, org, unit, scope];
  if (projectId) { conditions.push('p.id=? AND b.event_id IS NULL'); params.push(projectId); }
  if (eventIds) { conditions.push('b.event_id IN (?)'); params.push(eventIds); }
  const [rows] = await db.query(`SELECT p.id AS projectId,p.name AS albumTitle,
    CASE WHEN b.section_id IS NULL THEN SUBSTR(p.description, 1, ${ALBUM_DESCRIPTION_LIMIT}) END AS albumDescription,
    DATE_FORMAT(p.event_date,'%Y-%m-%d') AS albumDate, e.id AS eventId, e.name AS eventName,
    DATE_FORMAT(e.event_date,'%Y-%m-%d') AS eventDate, b.section_id AS sectionId, s.name AS sectionName,
    f.id AS photoId, DATE_FORMAT(f.capture_time,'%Y-%m-%d') AS captureDate,
    m.fingerprint AS previous${projectId || eventIds ? ', m.suggestions' : ''}
    FROM projects p
    LEFT JOIN activity_albums b ON b.project_id=p.id AND b.detached=0
    LEFT JOIN activity_events e ON e.id=b.event_id
    LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=p.id
    LEFT JOIN photos f ON f.id=(SELECT x.id FROM photos x IGNORE INDEX (PRIMARY) WHERE x.project_id=p.id
      AND x.organization_id=p.organization_id AND x.unit_id=p.unit_id
      AND (b.section_id IS NULL OR x.timeline_section_id=b.section_id) AND ${eligiblePhoto('x')}
      ORDER BY x.id DESC LIMIT 1)
    LEFT JOIN activity_intel_matches m ON m.project_id=p.id AND m.event_id=COALESCE(e.id,0) AND m.scope_key=?
    WHERE p.organization_id=? AND p.unit_id=? AND p.restricted_to_user_id IS NULL
      AND (e.scope_key=? OR (b.event_id IS NULL AND f.id IS NOT NULL))
      AND (b.section_id IS NULL OR s.id IS NOT NULL)
      ${conditions.map(c => ' AND ' + c).join('')} ORDER BY f.id DESC, p.id DESC`, params);

  return rows.map(row => {
    const { projectId, eventId, eventName, eventDate, albumTitle, albumDate, sectionName, sectionId, photoId } = row;
    const registeredDate = eventDate || (sectionId == null ? albumDate : null);
    const knownDate = registeredDate || row.captureDate;
    // Camera folders often start with MMDD or YYYYMMDD. Only strip a prefix
    // consistent with the metadata. Never derive the year from an upload.
    const compact = knownDate?.replaceAll('-', '');
    let name = eventName || albumTitle;
    if (compact && name === albumTitle) name = name.replace(new RegExp(`^(?:${compact}|${compact.slice(4)})(?!\\d)[\\s_-]*`), '');
    const event = { name, date: knownDate, albumTitle, sectionName };
    if (sectionId == null && row.albumDescription) {
      event.albumDescription = row.albumDescription.slice(0, ALBUM_DESCRIPTION_LIMIT);
      const hint = !knownDate && albumClues(event).date;
      if (hint) {
        event.date = hint;
        event.dateFromDescription = true;
      }
    }
    const { date } = event;
    const from = shift(date || today, date ? -BEFORE : -44);
    const to = date ? shift(date, AFTER) : today;
    // Either record can supply the start day, but conflicting dates make the series uncertain.
    const wholeConference = !!registeredDate && (!albumDate || registeredDate === albumDate) && sectionId == null &&
      (!eventName || eventName === albumTitle) && /大会|论坛|对话|主会场|峰会|年会|研讨会/.test(name);
    const evidence = [keys, event, sectionId, photoId, from, to, wholeConference];
    const fingerprint = hash(['reports-v4', ...evidence]);
    return { projectId, eventId: eventId || 0, event, from, to, fingerprint, wholeConference,
      // A change in ranking invalidates matches, not the feed's historical coverage.
      changed: row.previous && row.previous !== fingerprint &&
        !['reports-v3', 'reports-v2'].some(version => row.previous === hash([version, ...evidence])),
      cached: row.previous === fingerprint ? parsed(row.suggestions, []) : null };
  });
}

// Do not widen the publication window. Require a short unbroken series of
// well-supported dates starting on the stated day, never just two outliers.
async function laterDays(db, scope, target) {
  if (!target.wholeConference) return [];
  const [org, unit] = scope.split(':').map(Number);
  const [days] = await db.query(`SELECT DATE_FORMAT(p.capture_time,'%Y-%m-%d') AS shotDay, COUNT(*) AS n
    FROM photos p WHERE p.project_id=? AND p.organization_id=? AND p.unit_id=?
      AND p.capture_time IS NOT NULL AND ${eligiblePhoto('p')} GROUP BY shotDay ORDER BY shotDay LIMIT 8`,
  [target.projectId, org, unit]);
  if (days.length < 2 || days.length > 7 ||
      days.some(({ shotDay, n }, i) => n < 3 || shotDay !== shift(target.event.date, i))) return [];
  return days.slice(1).map(row => row.shotDay);
}

// Different reports often share a title, a short intro or a common abstract.
// Only collapse substantial copies, and keep the original decision per event.
function repeated(row, prior) {
  return row.plainText?.length >= 200 && isDuplicate(row, prior.filter(other => other.plainText?.length >= 200));
}

// Older feeds omit original_text when it equals the complete ranking text.
const copyColumn = `LEFT(COALESCE(NULLIF(original_text,''),
  IF(CHAR_LENGTH(plain_text) BETWEEN 201 AND 1999,plain_text,NULL)),12001) AS copyText`;

// Keep the two sides of the event date separate so notices cannot crowd out follow-ups.
async function recommend(db, scope, keys, target, { manualUrl, excluded } = {}) {
  const { event, from, to } = target;
  // An editor selected this exact URL. Don't discard its scoped reading copy
  // just because the album's name or date is too vague for automatic ranking.
  if (manualUrl) {
    const [selected] = await db.query(`SELECT id AS intelId, version
      FROM activity_intel_articles WHERE scope_key=? AND feed_key IN (?) AND url_hash=? AND source_url=?
      ORDER BY CHAR_LENGTH(plain_text) DESC, (original_text IS NOT NULL) DESC, id DESC LIMIT 1`,
    [scope, keys, hash(manualUrl), manualUrl]);
    return selected;
  }
  const columns = `SELECT id AS intelId,version,channel,title,source_url AS url,
    DATE_FORMAT(published_at,'%Y-%m-%d') AS publishedAt,summary,SUBSTR(plain_text, 1, ${TEXT_LIMIT}) AS plainText
    ${excluded?.size ? ', ' + copyColumn : ''}
    FROM activity_intel_articles`;
  const filters = 'scope_key=? AND feed_key IN (?) AND published_at BETWEEN ? AND ?';
  const params = (start, end) => [scope, keys, start, end];
  let rows;
  if (keys.length > 1) {
    // Ingestion hashes the normalized source URL. Pick one concrete feed row
    // across the entire window before dividing the limits by publication date.
    const editions = `WITH editions AS (
      SELECT id,published_at,ROW_NUMBER() OVER (PARTITION BY url_hash ORDER BY
        CHAR_LENGTH(plain_text) DESC,(original_text IS NOT NULL) DESC,id DESC) AS edition
      FROM activity_intel_articles WHERE ${filters}
    ), retained AS (${event.date ? `(SELECT id FROM editions WHERE edition=1 AND published_at<?
      ORDER BY published_at DESC,id DESC LIMIT 90) UNION ALL
      (SELECT id FROM editions WHERE edition=1 AND published_at>=? ORDER BY published_at ASC,id ASC LIMIT 180)`
      : 'SELECT id FROM editions WHERE edition=1 ORDER BY published_at DESC,id DESC LIMIT 270'})`;
    [rows] = await db.query(`${editions} ${columns} JOIN retained USING (id)`,
      [...params(from, to), ...(event.date ? [event.date, event.date] : [])]);
  } else {
    const window = (order, max) => `${columns} WHERE ${filters} ORDER BY published_at ${order},id ${order} LIMIT ${max}`;
    [rows] = event.date
      ? await db.query(`(${window('DESC', 90)}) UNION ALL (${window('ASC', 180)})`,
        [...params(from, shift(event.date, -1)), ...params(event.date, to)])
      : await db.query(window('DESC', 270), params(from, to));
  }
  if (!rows.length) return [];
  return rankCandidates(event, rows, undefined, {
    captureDays: await laterDays(db, scope, target), duplicate: repeated,
    accept: (item, row) => !wasExcluded(excluded, { ...item, copyText: row.copyText }),
  });
}

async function refresh(db, scope, keys, pending, limit = 50) {
  let total = 0;
  for (const target of pending) {
    if (target.cached) continue;
    const found = await recommend(db, scope, keys, target);
    const refs = found.map(({ intelId, version, reason, captureDay }) => ({ intelId, version, reason, captureDay }));
    const data = [scope, target.fingerprint, target.from, target.to, JSON.stringify(refs)];
    await db.query(`INSERT INTO activity_intel_matches
      (project_id,event_id,scope_key,fingerprint,from_day,to_day,suggestions) VALUES (?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE scope_key=?,fingerprint=?,from_day=?,to_day=?,suggestions=?`,
    [target.projectId, target.eventId, ...data, ...data]);
    if (++total >= limit) break;
  }
  return total;
}

// The API only passes events for which the caller can edit every linked album.
// Revalidate source, binding, version, and previous decisions inside its transaction.
async function suggestions(db, ctx, options, { exclusions, manualUrl } = {}) {
  const { scope, intelKeys: keys } = ctx;
  const groups = new Map();
  if (!keys?.length) return groups;
  const selected = await targets(db, scope, keys, chinaDay(Date.now()), options);
  const ids = new Set();
  const eventIds = [...new Set(selected.map(target => target.eventId).filter(Boolean))];
  if (!manualUrl) exclusions ??= await loadExclusions(db, scope, eventIds);
  for (const target of selected) {
    // A just-created event can immediately reuse the previously downloaded
    // reports. Never issue an external request on behalf of an album reader.
    // Cached ranking may have collapsed an independent article into the excluded
    // article's cluster. Apply feedback before deduplication and the result cap.
    const excluded = exclusions?.get(target.eventId);
    if (manualUrl || excluded?.size || !target.cached) {
      target.cached = await recommend(db, scope, keys, target, { manualUrl, excluded });
    } else if (target.cached.some(item => item.captureDay)) {
      // Deletion or EXIF correction can leave the last photo ID unchanged.
      const days = await laterDays(db, scope, target);
      target.cached = target.cached.filter(item => !item.captureDay || days.includes(item.captureDay));
    }
    for (const item of target.cached) ids.add(item.intelId);
  }
  if (!ids.size) return groups;
  const [articles] = await db.query(`SELECT id AS intelId, version, channel, title, source_url AS url,
    DATE_FORMAT(published_at,'%Y-%m-%d') AS publishedAt,summary,SUBSTR(plain_text,1,${TEXT_LIMIT}) AS plainText
    ${exclusions?.size ? ', ' + copyColumn : ''}
    FROM activity_intel_articles WHERE scope_key=? AND feed_key IN (?) AND id IN (?)`, [scope, keys, [...ids]]);
  const index = new Map(articles.map(item => [Number(item.intelId), item]));
  const [known] = eventIds.length ? await db.query(
    `SELECT a.event_id,a.source_url AS url,a.title,a.state,
       SUBSTR(COALESCE(r.plain_text,i.plain_text),1,${TEXT_LIMIT}) AS plainText
     FROM activity_assets a LEFT JOIN activity_article_archives r ON a.id=r.asset_id
     LEFT JOIN activity_intel_reviews v ON v.asset_id=a.id
     LEFT JOIN activity_intel_articles i ON i.id=v.intel_id AND i.version=v.version AND i.scope_key=? AND i.feed_key IN (?)
     WHERE a.event_id IN (?)`, [scope, keys, eventIds]) : [[]];
  const seen = new Set(known.map(row => row.event_id + ':' + row.url));
  const history = new Map();
  for (const { eventId, cached } of selected) {
    const group = groups.get(eventId) || [];
    if (!history.has(eventId)) history.set(eventId, known.filter(row => Number(row.event_id) === eventId && row.state !== 'excluded'));
    const prior = history.get(eventId);
    for (const { intelId, version, reason } of cached) {
      const row = index.get(intelId);
      if (!row || row.version !== version || group.length === 20) continue;
      if (manualUrl ? row.url !== manualUrl : wasExcluded(exclusions.get(eventId), row)) continue;
      const key = eventId + ':' + row.url;
      if (seen.has(key) || (!manualUrl && repeated(row, prior))) continue;
      const { plainText, copyText, ...preview } = row;
      group.push({ ...preview, reason });
      prior.push(row);
      seen.add(key);
    }
    groups.set(eventId, group);
  }
  return groups;
}

module.exports = { shift, targets, refresh, suggestions };
