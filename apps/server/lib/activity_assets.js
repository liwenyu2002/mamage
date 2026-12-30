const dao = require('./queries/activity_assets');
const web = require('./queries/activity_web');
const { listTimelineSectionsByProjects } = require('./queries/projects');
const { metadataEditScope, canAccessProject } = require('./workspace_access');
const { hash, invalid } = require('./wechat_monitor_content');
const { id, field, date, assetValues, normalizeUrl, webPublication, materialText } = require('./activity_values');
const { albumClues, findCandidates, readCandidate, rankCandidates } = require('./activity_candidates');
const { suggestions } = require('./activity_intel_matches');
const { loadExclusions, wasExcluded } = require('./activity_candidate_feedback');
const { loadArchives, archiveLinked, legacySearchText } = require('./activity_article_archive');
const { reportPhotoHits } = require('./activity_report_search');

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
  const reports = options.reports && await dao.reportsByEvent(db, ctx, ids, options.query, options.legacyBodies);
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

function unboundTarget(projectId, project) {
  return { projectId, name: project.name, albumTitle: project.name, date: project.albumDate,
    albumDescription: project.albumDescription };
}

async function localCandidates(db, ctx, event, excluded = new Set(), { exclusions, manualUrl, lock } = {}) {
  const prior = exclusions?.get(event.id);
  const eligible = (item, copyText) => manualUrl ? item.url === manualUrl : !wasExcluded(prior, { ...item, copyText });
  const rows = await findCandidates(db, ctx.scope, event, excluded, {
    withCopyText: Boolean(prior?.size),
    accept: (item, row) => eligible(item, row.copyText),
  });
  if (ctx.reports?.size) {
    const reports = rankCandidates(event, ctx.reports.values(), excluded, {
      accept: (item, row) => eligible(item, row.blocks?.map(block => block.text).filter(Boolean).join('\n')),
    });
    rows.push(...withoutDuplicates(reports.map(item => withSource(ctx, item)), rows));
  }
  const targets = event.id ? { eventId: event.id } : { projectId: event.projectId, eventId: 0 };
  const found = await web.recommendations(db, ctx, targets, { manualUrl, exclusions, lock });
  const available = found.filter(row => !excluded.has(row.url));
  if (!event.id && !manualUrl && rows.length && available.length) {
    // Keep the original ranking but retain the revalidated web key for direct album review.
    const byUrl = new Map(rows.map(row => [row.url, row]));
    for (const row of available) byUrl.set(row.url, row);
    return [...byUrl.values()];
  }
  return [...rows, ...withoutDuplicates(available, rows)];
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
    const target = unboundTarget(projectId, project);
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
    const unbound = !events.length && editable(ctx.workspace, project);
    const pending = await web.pendingCounts(db, ctx, events, unbound ? projectId : null);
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
      articles: rows.map(({ id, title, channel, url, publishedAt, eventId, webId, publisher, revisionId, editionVersion }) => withSource(ctx,
        { id, title, channel, url, publishedAt, ...(webId && webPublication(url)), ...(publisher && { sourceLabel: publisher }),
          eventId: Number(eventId),
          ...(revisionId || editionVersion ? { edition: hash([revisionId, editionVersion]) } : {}),
          sectionId: bindings.get(Number(eventId)).sectionId, sectionName: bindings.get(Number(eventId)).sectionName })),
    };
  }

  if (assetId && !rows.length) throw missing();
  if (assetId) {
    rows[0].canEditArchive = bindings.get(Number(rows[0].eventId)) && editable(ctx.workspace, project) &&
      events.some(event => event.id === Number(rows[0].eventId) && event.canEdit);
    await loadArchives(db, ctx, rows, rows[0].canEditArchive ? options : { ...options, persist: false, capture: false });
    return rows[0];
  }
  await loadArchives(db, ctx, rows, { ...options, persist: false, matchVersion: true });
  const sections = new Set();
  for (const article of rows) {
    const binding = bindings.get(Number(article.eventId));
    article.sectionId = binding.sectionId;
    if (binding.needsReview) { article.unavailable = true; continue; }
    if (!article.archive && !article.blocks && !article.intelId && !article.illustrationUrls) article.unavailable = true;
    else sections.add(binding.sectionId);
  }
  const input = { scope: ctx.scope, projectId, articles: rows,
    ownPhotoUserId: ctx.workspace.ownPhotosOnly ? ctx.workspace.userId : null };
  if (sections.size && typeof withPhotos === 'function') {
    input.photoRevision = await dao.albumPhotoRevision(db, ctx.workspace, projectId, [...sections]);
  }
  if (typeof withPhotos !== 'function' || withPhotos(input)) {
    input.photos = sections.size ? await dao.albumThumbnails(db, ctx.workspace, projectId, [...sections]) : [];
  }
  return input;
}

async function articleMatchInput(db, ctx, projectId, assetId, { withPhotos = true } = {}) {
  await album(db, ctx, projectId);
  const eventId = await dao.linkedArticleEvent(db, ctx.scope, projectId, assetId);
  if (!eventId) throw missing();
  const event = await getEvent(db, ctx, eventId);
  const [article] = await dao.linkedArticles(db, ctx.scope, [eventId], assetId);
  if (!article) throw missing();
  const binding = event.albums.find(album => album.projectId === projectId);
  const input = { scope: ctx.scope, projectId, ownPhotoUserId: ctx.workspace.ownPhotosOnly ? ctx.workspace.userId : null,
    articles: [] };
  if (!binding || binding.needsReview) return input;
  await loadArchives(db, ctx, [article], { persist: false, matchVersion: true });
  article.sectionId = binding.sectionId;
  input.articles.push(article);
  if (typeof withPhotos === 'function' ? await withPhotos(input) : withPhotos) {
    input.photos = await dao.albumThumbnails(db, ctx.workspace, projectId, [binding.sectionId]);
  }
  return input;
}

async function articleImage(db, ctx, projectId, assetId, key) {
  const image = await dao.authorizedArticleImage(db, ctx, projectId, assetId, /^[0-9a-f]{64}$/.test(key) ? key : null);
  if (!image) throw missing();
  if (image.bytes) return image.bytes;
  throw invalid('IMAGE_NOT_FOUND', '该配图未存档或已不可用', 404);
}

async function attach(db, ctx, projectId, body) {
  const sectionId = body.sectionId == null || body.sectionId === '' ? null : id(body.sectionId);
  const project = await album(db, ctx, projectId, true);
  if (sectionId && !await dao.lockSection(db, projectId, sectionId)) {
    throw invalid('INVALID_SECTION', '请选择本相册的有效环节');
  }
  if (body.eventId == null) return createAndBind(db, ctx, projectId, sectionId, body);

  const eventId = id(body.eventId);
  const event = await getEvent(db, ctx, eventId, true, true);
  if (event.albums.some(a => a.projectId === projectId)) throw invalid('ALREADY_ATTACHED', '本相册已关联该活动', 409);
  if (await dao.hasDifferentVisibility(db, eventId, ctx.workspace.userId, project.restricted_to_user_id)) {
    throw invalid('DIFFERENT_VISIBILITY', '只能关联可见范围相同的相册', 403);
  }
  await dao.bindAlbum(db, eventId, projectId, sectionId);
  await dao.record(db, ctx, eventId, 'attach', { projectId, sectionId });
  return { id: eventId };
}

async function createAndBind(db, ctx, projectId, sectionId, body) {
  const name = field(body.name, '活动名称', 200).replace(/[\r\n]+/g, ' ');
  const eventDate = date(body.date);
  const eventId = await dao.createEventIfAbsent(db, ctx.scope, ctx.workspace.userId, projectId, sectionId, name, eventDate);
  if (eventId == null) throw invalid('DUPLICATE_ACTIVITY', '此范围已有同名同日的活动，请选择已有活动', 409);
  await dao.bindAlbum(db, eventId, projectId, sectionId);
  await dao.record(db, ctx, eventId, 'create', { projectId, sectionId });
  return { id: eventId };
}

async function detach(db, ctx, projectId, eventId) {
  const event = await getEvent(db, ctx, eventId, true);
  const current = event.albums.find(a => a.projectId === projectId);
  if (!current) throw missing();
  // Only the last detaching editor can recover an otherwise unbound event.
  await dao.detachAlbum(db, eventId, projectId, event.albums.length === 1 ? ctx.workspace.userId : null);
  await dao.record(db, ctx, eventId, 'detach', current);
  return { id: eventId };
}

async function search(db, ctx, value, { reports = false, attachMode = false, preview = false, projectId = null } = {}) {
  if (projectId != null) {
    if (!reports || !preview) throw invalid('INVALID_SEARCH_SCOPE', '相册筛选仅用于报道预览');
    await album(db, ctx, projectId);
  }
  let query = field(value, '搜索词', reports ? 8192 : 200, !reports);
  if (reports && /^https?:\/\//i.test(query)) query = normalizeUrl(query);
  let legacyBodies;
  if (reports && !/^https?:\/\//i.test(query)) {
    // Only read local, approved legacy WeChat copies with missing text. Search
    // uses the same edition/image checks as the reader, without writing archives.
    const catalogUrls = [...(ctx.reports?.values() || [])].filter(report => report.publisher).map(report => report.url);
    const candidates = await dao.legacyReportCandidates(db, ctx, query, catalogUrls, { preview, projectId });
    legacyBodies = candidates.flatMap(article => {
      const text = legacySearchText(article);
      return text ? [{ id: article.id, text }] : [];
    });
  }
  if (reports && preview) {
    const photos = await reportPhotoHits(db, ctx, query, legacyBodies, projectId);
    return { events: await dao.previewReports(db, ctx, query, legacyBodies, projectId, photos) };
  }
  const events = await list(db, ctx, { query, reports, recovery: attachMode, legacyBodies });
  return { events: attachMode ? events.filter(e => e.canEdit) : events };
}

async function detail(db, ctx, eventId) {
  const event = await getEvent(db, ctx, eventId);
  const assets = await dao.assets(db, ctx.scope, eventId);
  const visible = event.canEdit ? assets : assets.filter(a => a.state === 'linked');
  return { ...event, assets: visible.map(asset => withSource(ctx, asset)) };
}

async function candidates(db, ctx, eventId) {
  const event = await getEvent(db, ctx, eventId);
  if (!event.canEdit) throw denied();
  return { candidates: await eventCandidates(db, ctx, event) };
}

async function eventCandidates(db, ctx, event, manualUrl) {
  const eventIds = [event.id];
  const exclusions = manualUrl ? new Map() : await loadExclusions(db, ctx.scope, eventIds);
  const local = await candidatesForReview(db, ctx, event, { exclusions, manualUrl, lock: Boolean(manualUrl) });
  const intel = await suggestions(db, ctx, { eventIds }, { exclusions, manualUrl });
  return [...local, ...withoutDuplicates(intel.get(event.id) || [], local)];
}

async function candidatesForReview(db, ctx, event, { exclusions, manualUrl, lock } = {}) {
  exclusions ??= await loadExclusions(db, ctx.scope, [event.id]);
  const assets = await dao.assets(db, ctx.scope, event.id);
  const urls = new Set(assets.map(a => a.url));
  const articles = new Set(assets.map(a => a.articleId).filter(Boolean));
  const whole = event.albums.length === 1 && event.albums[0].sectionId == null
    ? await dao.project(db, event.albums[0].projectId) : null;
  const rows = await localCandidates(db, ctx, { id: event.id, name: event.name, date: event.date || whole?.albumDate,
    albumDescription: whole?.albumDescription,
    albumTitle: event.albums.map(a => a.title).join(' '),
    sectionName: event.albums.filter(a => !a.needsReview && a.sectionName).map(a => a.sectionName).join(' ') }, urls,
  { exclusions, manualUrl, lock });
  return rows.filter(c => !articles.has(c.articleId));
}

async function add(db, ctx, eventId, body) {
  const event = await getEvent(db, ctx, eventId, true);
  return addToEvent(db, ctx, event, body);
}

// A selected candidate comes only from discovery on the already locked event.
async function addToEvent(db, ctx, event, body, selected) {
  const eventId = event.id;
  let state = 'pending', articleId = null, revisionId = null, source = body;
  if (body.reportKey != null) {
    if (body.articleId != null || body.intelId != null || !['linked', 'excluded'].includes(body.state) ||
        typeof body.reportKey !== 'string' || !/^[0-9a-f]{64}$/.test(body.reportKey)) {
      throw invalid('INVALID_STATE', '请选择有效报道并确认或排除');
    }
    const match = selected ?? (await candidatesForReview(db, ctx, event, { lock: true })).find(row => row.reportKey === body.reportKey);
    source = match?.fromWeb ? match : match && ctx.reports?.get(match.url);
    if (!source) throw changed();
    state = body.state;
  } else if (body.intelId != null) {
    const intelId = id(body.intelId);
    if (body.articleId != null || !['linked', 'excluded'].includes(body.state)) throw invalid('INVALID_STATE', '请选择确认或排除');
    source = selected;
    if (!source) {
      const intel = await suggestions(db, ctx, { eventIds: [eventId] });
      source = intel.get(eventId)?.find(row => row.intelId === intelId && row.version === body.version);
    }
    if (!source) throw changed();
    if (await dao.lockIntelVersion(db, ctx.scope, intelId) !== source.version) throw changed();
    state = body.state;
  } else if (body.articleId != null) {
    articleId = id(body.articleId);
    revisionId = id(body.revisionId);
    if (!['linked', 'excluded'].includes(body.state)) throw invalid('INVALID_STATE', '请选择确认或排除');
    state = body.state;
    const exclusions = selected ? null : (await loadExclusions(db, ctx.scope, [eventId])).get(eventId);
    source = await readCandidate(db, ctx.scope, articleId, revisionId, {
      withCopyText: Boolean(exclusions?.size),
      accept: (item, row) => !wasExcluded(exclusions, { ...item, copyText: row.copyText }),
    });
    if (!source) throw changed();
  }
  return insertAsset(db, ctx, eventId, assetValues(source), state, {
    articleId, revisionId, intelId: body.intelId != null && source.intelId, version: source.version,
    webKey: body.reportKey && source.fromWeb && body.reportKey,
    approvedReport: body.reportKey && !source.fromWeb ? source : undefined,
  });
}

async function insertAsset(db, ctx, eventId, a, state,
  { articleId = null, revisionId = null, intelId, version, webKey, approvedReport } = {}) {
  const assetId = await dao.createAsset(db, eventId, a, { state, articleId, revisionId, urlHash: hash(a.url) });
  if (intelId) await dao.recordIntelReview(db, assetId, intelId, version);
  if (webKey) await web.recordReview(db, assetId, webKey);
  const archiveCapture = state === 'linked' ? await archiveLinked(db, ctx, eventId, assetId, { capture: true, approvedReport }) : undefined;
  const approvalId = await dao.record(db, ctx, eventId, state, { assetId });
  return { id: assetId, state, ...(archiveCapture && { archiveCapture: { ...archiveCapture, eventId, approvalId } }) };
}

async function update(db, ctx, eventId, assetId, { state, previousState }) {
  await getEvent(db, ctx, eventId, true);
  const [a] = await dao.assets(db, ctx.scope, eventId, assetId, true);
  if (!a) throw missing();
  if (previousState !== a.state) throw changed();
  if (!(a.state === 'pending' ? ['linked', 'excluded'].includes(state) : state === 'pending')) {
    throw invalid('INVALID_STATE', '请先恢复为待核对，再确认或排除');
  }
  return changeState(db, ctx, eventId, assetId, state, { capture: a.state === 'pending' });
}

async function changeState(db, ctx, eventId, assetId, state, options) {
  await dao.setAssetState(db, eventId, assetId, state);
  const archiveCapture = state === 'linked' ? await archiveLinked(db, ctx, eventId, assetId, options) : undefined;
  const approvalId = await dao.record(db, ctx, eventId, state, { assetId });
  return { id: assetId, state, ...(archiveCapture && { archiveCapture: { ...archiveCapture, eventId, approvalId } }) };
}

async function articleTarget(db, ctx, projectId, body) {
  const event = await getEvent(db, ctx, id(body.eventId), true);
  if (!event.albums.some(a => a.projectId === projectId)) throw missing();
  if (body.version !== targetVersion(event)) throw changed();
  return event;
}

// This is an explicit editorial decision in the album, separate from submitting
// a draft for review. A first link and its whole-album event commit together.
async function linkArticle(db, ctx, projectId, body) {
  const project = await album(db, ctx, projectId, true);
  // A review is an approval of the exact snapshot the editor saw. Never fall
  // back to a pasted link when a source, photo or album changed in between.
  const review = body.url == null && body.reportKey != null;
  if (review && (Object.keys(body).length !== 1 || typeof body.reportKey !== 'string' ||
      !/^[0-9a-f]{64}$/.test(body.reportKey))) throw invalid('INVALID_STATE', '请选择一篇待核对报道');
  const url = review ? null : normalizeUrl(body.url);
  let event;
  if (body.eventId != null) {
    event = await articleTarget(db, ctx, projectId, body);
  } else {
    if (await dao.hasBinding(db, projectId)) throw changed();
    const target = unboundTarget(projectId, project);
    let selected;
    if (review) {
      const hints = await localCandidates(db, ctx, target, new Set(), { lock: true });
      selected = hints.find(row => row.fromWeb && row.reportKey === body.reportKey);
      if (!selected) throw changed();
    }
    const { date } = albumClues(target);
    const { id: eventId } = await createAndBind(db, ctx, projectId, null, { name: project.name, date: project.albumDate || date });
    event = await getEvent(db, ctx, eventId, true);
    if (review) {
      const result = await addToEvent(db, ctx, event, { reportKey: body.reportKey, state: 'linked' }, selected);
      return { ...result, eventId };
    }
  }
  const eventId = event.id;
  const existing = await dao.byUrl(db, eventId, hash(url));
  if (body.previousState != null && body.previousState !== existing?.state) throw changed();
  if (existing) {
    if (existing.state === 'linked') throw invalid('DUPLICATE_ASSET', '这篇文章已关联到本场活动', 409);
    if (!body.previousState) throw existing.state === 'excluded'
      ? invalid('ARTICLE_EXCLUDED', '该链接曾被移除。恢复后将沿用原有标题和存档。', 409)
      : invalid('ARTICLE_PENDING', '该链接已在待核对列表中。确认后将使用已有记录。', 409);
    return changeState(db, ctx, eventId, existing.id, 'linked', { capture: true });
  }
  // Reuse a matching source's snapshot and provenance. Never fetch a pasted URL
  // or accept source IDs, HTML, or image URLs from the form.
  const match = (await eventCandidates(db, ctx, event, url)).find(item => item.url === url);
  if (match) return addToEvent(db, ctx, event, { ...match, state: 'linked' }, match);
  return insertAsset(db, ctx, eventId, assetValues(body), 'linked');
}

async function unlinkArticle(db, ctx, projectId, assetId, body) {
  await album(db, ctx, projectId, true);
  const { id: eventId } = await articleTarget(db, ctx, projectId, body);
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

module.exports = { forAlbum, articles, articleImage, articleMatchInput, linkArticle, unlinkArticle, attach, detach, search, detail, candidates, add, update, material,
  album, list, getEvent, canSuggestAlbums };
