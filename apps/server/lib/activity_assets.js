const dao = require('./queries/activity_assets');
const web = require('./queries/activity_web');
const { listTimelineSectionsByProjects } = require('./queries/projects');
const { metadataEditScope, canAccessProject } = require('./workspace_access');
const { hash, invalid } = require('./wechat_monitor_content');
const { id, field, date, assetValues, normalizeUrl, materialText } = require('./activity_values');
const { albumClues, findCandidates, readCandidate, rankCandidates } = require('./activity_candidates');
const { suggestions } = require('./activity_intel_matches');
const { loadArchives, archiveLinked } = require('./activity_article_archive');

const missing = () => invalid('ACTIVITY_NOT_FOUND', '找不到对应活动或相册', 404);
const denied = () => invalid('ACTIVITY_READ_ONLY', '需要所有关联相册的信息编辑权限', 403);
const changed = () => invalid('ACTIVITY_CHANGED', '资料已变化，请刷新后再试', 409);

// Only native albums in the active workspace are eligible. A cross-unit photo
// share does not confer access to editorial material.
function editable(workspace, p) {
  const scope = metadataEditScope(workspace);
  return scope === 'organization' || scope === 'unit' ||
    (scope === 'own' && Number(p.admin_id) === workspace.userId);
}

function canSuggestAlbums({ workspace: w }, project) {
  return Boolean(w.enabled && w.unitId && !w.ownPhotosOnly && project.restricted_to_user_id == null &&
    Number(project.organization_id) === Number(w.orgId) && Number(project.unit_id) === Number(w.unitId) &&
    ['unit', 'organization'].includes(metadataEditScope(w)));
}

async function album(db, ctx, projectId, write = false) {
  const p = await dao.project(db, projectId, write);
  const w = ctx.workspace;
  if (!p || Number(p.unit_id) !== Number(w.unitId) || !await canAccessProject(w, p, 'read', db)) throw missing();
  if (write && !editable(w, p)) throw denied();
  return p;
}

function binding(row) {
  const needsReview = row.sectionId != null && row.sectionName == null;
  return { projectId: Number(row.id), title: row.name, sectionId: row.sectionId,
    sectionName: needsReview ? '原环节已删除，待重新选定' : row.sectionName, needsReview };
}

async function list(db, ctx, options) {
  const groups = new Map();
  for (const row of await dao.eventRows(db, ctx, options)) {
    if (!groups.has(row.eventId)) groups.set(row.eventId, []);
    groups.get(row.eventId).push(row);
  }
  const events = [];
  for (const rows of groups.values()) {
    const first = rows[0], active = rows.filter(r => !r.detached);
    // Never reveal an event or its counts through a partial set of permissions.
    if (active.length !== Number(first.bindingCount)) continue;
    const canEdit = rows.every(row => editable(ctx.workspace, row));
    if (!active.length && !canEdit) continue;
    events.push({ id: Number(first.eventId), name: first.eventName, date: first.eventDate, canEdit,
      albums: active.map(binding) });
  }
  if (options.eventId) return events;
  const ids = events.map(e => e.id);
  const counts = await dao.counts(db, ctx.scope, ids);
  const reports = options.reports && await dao.reportsByEvent(db, ctx.scope, ids, options.query, options.preview);
  return events.map(event => ({ ...event, linkedCount: counts.get(event.id) || 0,
    ...(reports && { reports: reports.get(event.id) || [] }) }));
}

async function getEvent(db, ctx, eventId, write = false, recovery = false) {
  const [event] = await list(db, ctx, { eventId, lock: write, recovery });
  if (!event) throw missing();
  if (write && !event.canEdit) throw denied();
  return event;
}

function withSource(ctx, item) {
  const report = ctx.reports?.get(item.url);
  return report ? { ...item, ...(item.reportKey && { channel: report.channel }), sourceLabel: report.sourceLabel } : item;
}

async function localCandidates(db, ctx, event, excluded = new Set()) {
  const rows = await findCandidates(db, ctx.scope, event, excluded);
  if (ctx.reports?.size) {
    const reports = rankCandidates(event, ctx.reports.values(), excluded);
    rows.push(...withoutDuplicates(reports.map(item => withSource(ctx, item)), rows));
  }
  const found = await web.recommendations(db, ctx, event.id ? { eventId: event.id } : { projectId: event.projectId, eventId: 0 });
  return [...rows, ...withoutDuplicates(found.filter(row => !excluded.has(row.url)), rows)];
}

function withoutDuplicates(rows, existing) {
  const seen = new Set(existing.map(row => row.url));
  return rows.filter(row => !seen.has(row.url) && seen.add(row.url));
}

async function forAlbum(db, ctx, projectId) {
  const project = await album(db, ctx, projectId);
  const sections = await listTimelineSectionsByProjects(db, [projectId]);
  const events = await list(db, ctx, { projectId });
  const canEdit = editable(ctx.workspace, project);
  const ids = events.filter(e => e.canEdit).map(e => e.id);
  const pending = await web.pendingCounts(db, ctx, events);
  const intel = canEdit && (!events.length || ids.length)
    ? await suggestions(db, ctx, events.length ? { eventIds: ids } : { projectId }) : new Map();
  const hints = {};
  if (canEdit && !events.length) {
    const target = { projectId, name: project.name, albumTitle: project.name, date: project.albumDate,
      albumDescription: project.albumDescription };
    const { date } = albumClues(target);
    if (date) hints.suggestedEvent = { name: project.name, date };
    const local = await localCandidates(db, ctx, target);
    if (local.length) hints.monitorHints = local;
    const other = withoutDuplicates(intel.get(0) || [], local);
    if (other.length) hints.intelHints = other;
  }
  return { canEdit, ...(canSuggestAlbums(ctx, project) && { canSuggestAlbums: true }),
    sections: sections.map(({ id, name }) => ({ id, name })), ...hints,
    events: events.map(({ albums, ...event }) => {
      const { sectionId, sectionName, needsReview } = albums.find(a => a.projectId === projectId);
      return { ...event, sectionId, sectionName, needsReview,
        ...(pending.has(event.id) && { webCount: pending.get(event.id) }),
        ...(intel.has(event.id) && { intelCount: intel.get(event.id).length }) };
    }) };
}

// A change of linked albums or sections invalidates an open confirmation dialog.
const targetVersion = event => hash([event.id, event.albums.map(a => [a.projectId, a.sectionId])]);

async function articles(db, ctx, projectId, withPhotos = false, assetId = null, options) {
  const project = await album(db, ctx, projectId);
  const events = await list(db, ctx, { projectId });
  const bindings = new Map(events.map(event => [event.id, event.albums.find(a => a.projectId === projectId)]));
  const rows = await dao.linkedArticles(db, ctx.scope, [...bindings.keys()], assetId);
  if (!withPhotos && !assetId) {
    const pending = await web.pendingCounts(db, ctx, events);
    const pendingWeb = [...pending.values()].reduce((sum, n) => sum + n, 0);
    const editableEvents = events.filter(event => event.canEdit).map(event => ({
      id: event.id, name: event.name, date: event.date, sectionName: bindings.get(event.id).sectionName,
      albumCount: event.albums.length, version: targetVersion(event),
    }));
    return {
      ...(rows.length && canSuggestAlbums(ctx, project) && { canSuggestAlbums: true }),
      ...(pendingWeb && { pendingWeb }),
      ...(editable(ctx.workspace, project) && (!events.length || editableEvents.length) && { canReview: true }),
      ...(editableEvents.length && { editableEvents }),
      articles: rows.map(({ id, title, channel, url, publishedAt, eventId, webId, publisher }) => withSource(ctx,
        { id, title, channel, url, publishedAt, ...((publisher || webId) && { sourceLabel: publisher || '全网报道' }),
          eventId: Number(eventId),
          sectionName: bindings.get(Number(eventId)).sectionName })),
    };
  }

  if (assetId && !rows.length) throw missing();
  await loadArchives(db, ctx, rows, options);
  if (assetId) return rows[0];
  const sections = new Set();
  for (const article of rows) {
    const binding = bindings.get(Number(article.eventId));
    article.sectionId = binding.sectionId;
    if (binding.needsReview) { article.unavailable = true; continue; }
    if (!article.archive && !article.blocks && !article.intelId && !article.illustrationUrls) article.unavailable = true;
    else sections.add(binding.sectionId);
  }
  const photos = sections.size ? await dao.albumThumbnails(db, ctx.workspace, projectId, [...sections]) : [];
  return { scope: ctx.scope, projectId, articles: rows, photos };
}

async function attach(db, ctx, projectId, body) {
  const sectionId = body.sectionId == null || body.sectionId === '' ? null : id(body.sectionId);
  const project = await album(db, ctx, projectId, true);
  if (sectionId) {
    const [rows] = await db.query('SELECT id FROM project_timeline_sections WHERE project_id=? AND id=? FOR UPDATE', [projectId, sectionId]);
    if (!rows.length) throw invalid('INVALID_SECTION', '请选择本相册的有效环节');
  }
  let eventId;
  if (body.eventId != null) {
    eventId = id(body.eventId);
    const event = await getEvent(db, ctx, eventId, true, true);
    if (event.albums.some(a => a.projectId === projectId)) throw invalid('ALREADY_ATTACHED', '本相册已关联该活动', 409);
    const [mixed] = await db.query(`SELECT 1 FROM activity_albums b JOIN projects p ON p.id=b.project_id
      WHERE b.event_id=? AND (b.detached=0 OR b.detached_by=?) AND NOT (p.restricted_to_user_id <=> ?) LIMIT 1`,
    [eventId, ctx.workspace.userId, project.restricted_to_user_id]);
    if (mixed.length) throw invalid('DIFFERENT_VISIBILITY', '只能关联可见范围相同的相册', 403);
  } else {
    const name = field(body.name, '活动名称', 200).replace(/[\r\n]+/g, ' ');
    const eventDate = date(body.date);
    const [duplicate] = await db.query(`SELECT 1 FROM activity_events e JOIN activity_albums b ON b.event_id=e.id
      WHERE e.scope_key=? AND b.project_id=? AND b.detached=0 AND b.section_id <=> ? AND e.name=? AND e.event_date <=> ? LIMIT 1`,
    [ctx.scope, projectId, sectionId, name, eventDate]);
    if (duplicate.length) throw invalid('DUPLICATE_ACTIVITY', '此范围已有同名同日的活动，请选择已有活动', 409);
    const [result] = await db.query('INSERT INTO activity_events (scope_key,name,event_date,created_by) VALUES (?,?,?,?)',
      [ctx.scope, name, eventDate, ctx.workspace.userId]);
    eventId = result.insertId;
  }
  await db.query(`INSERT INTO activity_albums(event_id,project_id,section_id) VALUES (?,?,?)
    ON DUPLICATE KEY UPDATE section_id=?, detached=0, detached_by=NULL`, [eventId, projectId, sectionId, sectionId]);
  await dao.record(db, ctx, eventId, body.eventId == null ? 'create' : 'attach', { projectId, sectionId });
  return { id: eventId };
}

async function detach(db, ctx, projectId, eventId) {
  const event = await getEvent(db, ctx, eventId, true);
  const current = event.albums.find(a => a.projectId === projectId);
  if (!current) throw missing();
  // Only the last detaching editor can recover an otherwise unbound event.
  await db.query('UPDATE activity_albums SET detached_by=NULL WHERE event_id=? AND detached=1', [eventId]);
  await db.query('UPDATE activity_albums SET detached=1,detached_by=? WHERE project_id=? AND event_id=?',
    [event.albums.length === 1 ? ctx.workspace.userId : null, projectId, eventId]);
  await dao.record(db, ctx, eventId, 'detach', current);
  return { id: eventId };
}

async function search(db, ctx, value, { reports = false, attachMode = false, preview = false } = {}) {
  let query = field(value, '搜索词', reports ? 8192 : 200, !reports);
  if (reports && /^https?:\/\//i.test(query)) query = normalizeUrl(query);
  const events = await list(db, ctx, { query, reports, recovery: attachMode, preview });
  if (preview) return { events: events.filter(event => event.reports.length) };
  return { events: attachMode ? events.filter(e => e.canEdit) : events };
}

async function detail(db, ctx, eventId) {
  const event = await getEvent(db, ctx, eventId);
  const assets = await dao.assets(db, ctx.scope, eventId);
  const visible = event.canEdit ? assets : assets.filter(a => a.state === 'linked');
  return { ...event, assets: visible.map(asset => withSource(ctx, asset)) };
}

async function candidates(db, ctx, eventId) {
  const event = await detail(db, ctx, eventId);
  if (!event.canEdit) throw denied();
  const urls = new Set(event.assets.map(a => a.url));
  const articles = new Set(event.assets.map(a => a.articleId).filter(Boolean));
  const whole = event.albums.length === 1 && event.albums[0].sectionId == null
    ? await dao.project(db, event.albums[0].projectId) : null;
  const rows = await localCandidates(db, ctx, { id: event.id, name: event.name, date: event.date || whole?.albumDate,
    albumDescription: whole?.albumDescription,
    albumTitle: event.albums.map(a => a.title).join(' '),
    sectionName: event.albums.filter(a => !a.needsReview && a.sectionName).map(a => a.sectionName).join(' ') }, urls);
  const local = rows.filter(c => !articles.has(c.articleId));
  const intel = await suggestions(db, ctx, { eventIds: [eventId] });
  return { candidates: [...local, ...withoutDuplicates(intel.get(eventId) || [], local)] };
}

async function add(db, ctx, eventId, body) {
  await getEvent(db, ctx, eventId, true);
  let state = 'pending', articleId = null, revisionId = null, source = body;
  if (body.reportKey != null) {
    if (body.articleId != null || body.intelId != null || !['linked', 'excluded'].includes(body.state) ||
        typeof body.reportKey !== 'string' || !/^[0-9a-f]{64}$/.test(body.reportKey)) {
      throw invalid('INVALID_STATE', '请选择有效报道并确认或排除');
    }
    const pending = await candidates(db, ctx, eventId);
    const match = pending.candidates.find(row => row.reportKey === body.reportKey);
    source = match?.fromWeb ? match : match && ctx.reports?.get(match.url);
    if (!source) throw changed();
    state = body.state;
  } else if (body.intelId != null) {
    const intelId = id(body.intelId);
    if (body.articleId != null || !['linked', 'excluded'].includes(body.state)) throw invalid('INVALID_STATE', '请选择确认或排除');
    const intel = await suggestions(db, ctx, { eventIds: [eventId] });
    source = intel.get(eventId)?.find(row => row.intelId === intelId && row.version === body.version);
    if (!source) throw changed();
    const [[current]] = await db.query('SELECT version FROM activity_intel_articles WHERE scope_key=? AND id=? FOR UPDATE',
      [ctx.scope, intelId]);
    if (current?.version !== source.version) throw changed();
    state = body.state;
  } else if (body.articleId != null) {
    articleId = id(body.articleId);
    revisionId = id(body.revisionId);
    if (!['linked', 'excluded'].includes(body.state)) throw invalid('INVALID_STATE', '请选择确认或排除');
    state = body.state;
    source = await readCandidate(db, ctx.scope, articleId, revisionId);
    if (!source) throw changed();
  }
  return insertAsset(db, ctx, eventId, assetValues(source), state, {
    articleId, revisionId, intelId: body.intelId != null && source.intelId, version: source.version,
    webKey: body.reportKey && source.fromWeb && body.reportKey,
  });
}

async function insertAsset(db, ctx, eventId, a, state,
  { articleId = null, revisionId = null, intelId, version, webKey } = {}) {
  const [result] = await db.query(`INSERT INTO activity_assets
    (event_id,article_id,revision_id,channel,title,source_url,url_hash,published_at,summary,state)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
  [eventId, articleId, revisionId, a.channel, a.title, a.url, hash(a.url), a.publishedAt, a.summary, state]);
  if (intelId) {
    await db.query('INSERT INTO activity_intel_reviews(asset_id,intel_id,version) VALUES (?,?,?)',
      [result.insertId, intelId, version]);
  }
  if (webKey) await web.recordReview(db, result.insertId, webKey);
  if (state === 'linked') await archiveLinked(db, ctx, eventId, result.insertId);
  await dao.record(db, ctx, eventId, state, { assetId: result.insertId });
  return { id: result.insertId, state };
}

async function update(db, ctx, eventId, assetId, { state, previousState }) {
  await getEvent(db, ctx, eventId, true);
  const [a] = await dao.assets(db, ctx.scope, eventId, assetId, true);
  if (!a) throw missing();
  if (previousState !== a.state) throw changed();
  if (!(a.state === 'pending' ? ['linked', 'excluded'].includes(state) : state === 'pending')) {
    throw invalid('INVALID_STATE', '请先恢复为待核对，再确认或排除');
  }
  return changeState(db, ctx, eventId, assetId, state);
}

async function changeState(db, ctx, eventId, assetId, state) {
  await db.query('UPDATE activity_assets SET state=? WHERE id=? AND event_id=?', [state, assetId, eventId]);
  if (state === 'linked') await archiveLinked(db, ctx, eventId, assetId);
  await dao.record(db, ctx, eventId, state, { assetId });
  return { id: assetId, state };
}

async function articleTarget(db, ctx, projectId, body) {
  const event = await getEvent(db, ctx, id(body.eventId), true);
  if (!event.albums.some(a => a.projectId === projectId)) throw missing();
  if (body.version !== targetVersion(event)) throw changed();
  return event.id;
}

// This is an explicit editorial decision in the album, separate from submitting
// a draft for review. A first link and its whole-album event commit together.
async function linkArticle(db, ctx, projectId, body) {
  const project = await album(db, ctx, projectId, true);
  const url = normalizeUrl(body.url);
  let eventId;
  if (body.eventId != null) {
    eventId = await articleTarget(db, ctx, projectId, body);
  } else {
    if (await dao.hasBinding(db, projectId)) throw changed();
    const { date } = albumClues({ name: project.name, date: project.albumDate, albumDescription: project.albumDescription });
    ({ id: eventId } = await attach(db, ctx, projectId, { name: project.name, date: project.albumDate || date }));
  }
  const existing = await dao.byUrl(db, eventId, hash(url));
  if (body.previousState != null && body.previousState !== existing?.state) throw changed();
  if (existing) {
    if (existing.state === 'linked') throw invalid('DUPLICATE_ASSET', '这篇文章已关联到本场活动', 409);
    if (!body.previousState) throw existing.state === 'excluded'
      ? invalid('ARTICLE_EXCLUDED', '该链接曾被移除。恢复后将沿用原有标题和存档。', 409)
      : invalid('ARTICLE_PENDING', '该链接已在待核对列表中。确认后将使用已有记录。', 409);
    return changeState(db, ctx, eventId, existing.id, 'linked');
  }
  // Reuse a matching source's snapshot and provenance. Never fetch a pasted URL
  // or accept source IDs, HTML, or image URLs from the form.
  const match = (await candidates(db, ctx, eventId)).candidates.find(item => item.url === url);
  if (match) return add(db, ctx, eventId, { ...match, state: 'linked' });
  return insertAsset(db, ctx, eventId, assetValues(body), 'linked');
}

async function unlinkArticle(db, ctx, projectId, assetId, body) {
  await album(db, ctx, projectId, true);
  const eventId = await articleTarget(db, ctx, projectId, body);
  const [asset] = await dao.assets(db, ctx.scope, eventId, assetId, true);
  if (!asset) throw missing();
  if (asset.state !== 'linked') throw changed();
  // Keep the canonical URL decision so future discovery skips this association.
  return changeState(db, ctx, eventId, assetId, 'excluded');
}

async function material(db, ctx, eventId) {
  const event = await detail(db, ctx, eventId);
  return { text: materialText(event, event.assets) };
}

module.exports = { forAlbum, articles, linkArticle, unlinkArticle, attach, detach, search, detail, candidates, add, update, material,
  album, list, getEvent, canSuggestAlbums };
