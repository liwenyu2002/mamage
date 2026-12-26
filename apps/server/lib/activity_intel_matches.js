const { BEFORE, AFTER, ALBUM_DESCRIPTION_LIMIT, TEXT_LIMIT, chinaDay, albumClues, rankCandidates } = require('./activity_candidates');
const { hash, dateTimestamp, parsed } = require('./wechat_monitor_content');

const DAY = 86400000;
const shift = (day, delta) => chinaDay(dateTimestamp(day) + delta * DAY);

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
    LEFT JOIN photos f ON f.id=(SELECT x.id FROM photos x WHERE x.project_id=p.id
      AND (b.section_id IS NULL OR x.timeline_section_id=b.section_id) ORDER BY x.id DESC LIMIT 1)
    LEFT JOIN activity_intel_matches m ON m.project_id=p.id AND m.event_id=COALESCE(e.id,0) AND m.scope_key=?
    WHERE p.organization_id=? AND p.unit_id=? AND p.restricted_to_user_id IS NULL
      AND (e.scope_key=? OR (b.event_id IS NULL AND f.id IS NOT NULL))
      AND (b.section_id IS NULL OR s.id IS NOT NULL)
      ${conditions.map(c => ' AND ' + c).join('')} ORDER BY f.id DESC, p.id DESC`, params);

  return rows.map(row => {
    const { projectId, eventId, eventName, albumTitle, sectionName, sectionId, photoId } = row;
    const knownDate = row.eventDate || (sectionId != null ? row.captureDate : row.albumDate || row.captureDate);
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
    const fingerprint = hash([keys, event, sectionId, photoId, from, to]);
    return { projectId, eventId: eventId || 0, event, from, to, fingerprint, changed: row.previous && row.previous !== fingerprint,
      cached: row.previous === fingerprint ? parsed(row.suggestions, []) : null };
  });
}

// Read a bounded excerpt per article. Keep the two sides of the event date
// separate so that frequent notices cannot crowd all follow-up reports out.
async function recommend(db, scope, keys, target) {
  const { event, from, to } = target;
  const columns = `SELECT id AS intelId,version,channel,title,source_url AS url,
    DATE_FORMAT(published_at,'%Y-%m-%d') AS publishedAt,summary,SUBSTR(plain_text, 1, ${TEXT_LIMIT}) AS plainText
    FROM activity_intel_articles WHERE scope_key=? AND feed_key IN (?) AND published_at BETWEEN ? AND ?`;
  const [rows] = event.date
    ? await db.query(`(${columns} ORDER BY published_at DESC,id DESC LIMIT 90)
        UNION ALL (${columns} ORDER BY published_at ASC,id ASC LIMIT 180)`,
    [scope, keys, from, shift(event.date, -1), scope, keys, event.date, to])
    : await db.query(`${columns} ORDER BY published_at DESC,id DESC LIMIT 270`, [scope, keys, from, to]);
  return rankCandidates(event, rows);
}

async function refresh(db, scope, keys, pending, limit = 50) {
  let total = 0;
  for (const target of pending) {
    if (target.cached) continue;
    const found = await recommend(db, scope, keys, target);
    const refs = found.map(({ intelId, version, reason }) => ({ intelId, version, reason }));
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
async function suggestions(db, ctx, options) {
  const { scope, intelKeys: keys } = ctx;
  const groups = new Map();
  if (!keys?.length) return groups;
  const selected = await targets(db, scope, keys, chinaDay(Date.now()), options);
  const ids = new Set(), eventIds = new Set();
  for (const target of selected) {
    if (target.eventId) eventIds.add(target.eventId);
    // A just-created event can immediately reuse the previously downloaded
    // reports. Never issue an external request on behalf of an album reader.
    if (!target.cached) target.cached = await recommend(db, scope, keys, target);
    for (const item of target.cached) ids.add(item.intelId);
  }
  if (!ids.size) return groups;
  const [articles] = await db.query(`SELECT id AS intelId, version, channel, title, source_url AS url,
    DATE_FORMAT(published_at,'%Y-%m-%d') AS publishedAt,summary
    FROM activity_intel_articles WHERE scope_key=? AND feed_key IN (?) AND id IN (?)`, [scope, keys, [...ids]]);
  const index = new Map(articles.map(item => [Number(item.intelId), item]));
  const [known] = eventIds.size ? await db.query(
    'SELECT event_id,source_url FROM activity_assets WHERE event_id IN (?)', [[...eventIds]]) : [[]];
  const seen = new Set(known.map(row => row.event_id + ':' + row.source_url));
  for (const { eventId, cached } of selected) {
    const group = groups.get(eventId) || [];
    for (const { intelId, version, reason } of cached) {
      const row = index.get(intelId);
      if (!row || row.version !== version || group.length === 20) continue;
      const key = eventId + ':' + row.url;
      if (seen.has(key)) continue;
      group.push({ ...row, reason });
      seen.add(key);
    }
    groups.set(eventId, group);
  }
  return groups;
}

module.exports = { shift, targets, refresh, suggestions };
