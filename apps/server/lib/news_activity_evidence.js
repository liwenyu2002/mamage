// Compare against approved local copies, never user-supplied article text or a live URL.
// Evidence is read once per check (once per batch response across all channels).
const { withTransaction } = require('./db_transaction');
const { scopeFor } = require('./wechat_monitor_store');
const { resolveWorkspace, WorkspaceAccessError, requirePhotosAccess, positiveId } = require('./workspace_access');
const { getFacePermissions } = require('./face_access');
const { unitRoleAllows, workspacePermission } = require('./access_policy');
const { readJsonColumn } = require('./json_column');
const { linkedSources, visibleConfirmedSources } = require('./queries/activity_writing');
const { findLegacyJobActivitySources, listNewsSourceAlbums, listSharedNewsSourceAlbumIds } = require('./queries/ai_news');
const { findRequestUser } = require('./queries/users');
const { getEvent } = require('./activity_assets');
const { forPhotos, archivedSources, sourceVersion } = require('./activity_writing');

const PHOTO_CONTEXT_MARKER = '\n<<<SRC photo_context>>>\n';
const MAX_REPORTS = 6;
const MAX_CHARS = 20000;
const positive = value => (typeof value === 'string' || typeof value === 'number') &&
  /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const unavailable = () => ({ status: 'unavailable', reports: [] });

const ACTIVITY_SOURCE_UNAVAILABLE = 'ACTIVITY_SOURCE_UNAVAILABLE';
function sourceUnavailable(kind = 'activity') {
  const message = kind === 'activity' ? '活动报道已更新、删除或不可用，请移除旧摘录及引用，或重新选取报道后提交。'
    : '图库材料或写稿权限已变化，请重新选择有权使用的材料后提交。';
  return Object.assign(new Error(message), {
    code: ACTIVITY_SOURCE_UNAVAILABLE, kind,
  });
}

// Validate every explicit reference, even if its URL was edited out of the
// prose. The selection rules below only control post-generation evidence.
function explicitActivitySources(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw sourceUnavailable();
  const refs = new Map();
  for (const ref of raw) {
    if (!positive(ref?.eventId) || !positive(ref.assetId) || typeof ref.url !== 'string' ||
        !ref.url.trim() || ref.url.length > 2048) throw sourceUnavailable();
    const { version, excerpts } = ref;
    if (version !== undefined && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version))) throw sourceUnavailable();
    if (excerpts !== undefined && (!Array.isArray(excerpts) || excerpts.some(text => typeof text !== 'string') ||
        excerpts.reduce((size, text) => size + text.length, 0) > MAX_CHARS)) throw sourceUnavailable();
    const eventId = Number(ref.eventId), assetId = Number(ref.assetId);
    const key = JSON.stringify([eventId, assetId, ref.url, version ?? null]);
    const previous = refs.get(key);
    refs.set(key, { eventId, assetId, url: ref.url, ...(version && { version }),
      ...((excerpts || previous?.excerpts) && { excerpts: [...new Set([...(previous?.excerpts || []), ...(excerpts || [])])] }) });
  }
  return [...refs.values()];
}

async function assertActivitySources(db, workspace, refs) {
  if (!refs.length) return;
  if (!workspace.orgId || (workspace.enabled && !workspace.unitId)) throw sourceUnavailable();
  const eventIds = [...new Set(refs.map(ref => ref.eventId))];
  const assetIds = [...new Set(refs.map(ref => ref.assetId))];
  const rows = await visibleConfirmedSources(db, { workspace, scope: scopeFor(workspace) },
    { eventIds, assetIds, withVersions: refs.some(ref => ref.version) });
  const assets = new Map(rows.map(row => [Number(row.id), row]));
  if (refs.some(ref => {
    const row = assets.get(ref.assetId);
    if (!row || Number(row.eventId) !== ref.eventId || row.url !== ref.url) return true;
    return ref.version && sourceVersion({ id: ref.eventId, name: row.eventName, date: row.eventDate },
      row, row.archiveDigest, row.revisionDigest) !== ref.version;
  })) throw sourceUnavailable();
}

function snapshotNewsSources(photoContext, selectedPhotos = [], projectId) {
  const photos = [...selectedPhotos, ...(photoContext?.photos || [])];
  const photoProjects = new Map();
  for (const photo of photos) {
    if (!positive(photo.id) || !Object.hasOwn(photo, 'projectId')) continue;
    const id = Number(photo.id);
    if (photo.projectId !== null && !positive(photo.projectId)) throw sourceUnavailable('gallery');
    const album = photo.projectId === null ? null : Number(photo.projectId);
    if (photoProjects.has(id) && photoProjects.get(id) !== album) throw sourceUnavailable('gallery');
    photoProjects.set(id, album);
  }
  return {
    photoIds: [...new Set(photos.map(photo => Number(photo.id)).filter(positive))],
    // Ownership is checked even when a collection share grants only the photo.
    photoProjects: [...photoProjects],
    albumIds: [...new Set([projectId, ...(photoContext?.albums || []).map(album => album.id)].map(Number).filter(positive))],
    faceSearch: (photoContext?.photos || []).some(photo => photo.people?.length > 0 || photo.faceNames?.length > 0),
  };
}

function needsPhotoProjectSnapshot(sources) {
  return Boolean(sources?.photoIds?.length && !Array.isArray(sources.photoProjects));
}

function legacyPhotoContext(prompt) {
  const section = PHOTO_CONTEXT_MARKER;
  const start = typeof prompt === 'string' ? prompt.lastIndexOf(section) : -1;
  if (start < 0 || !prompt.endsWith('\n<<<END photo_context>>>')) return null;
  const context = readJsonColumn(prompt.slice(start + section.length, -'\n<<<END photo_context>>>'.length), null);
  if (context?.version !== 1 || !Array.isArray(context.albums) || !Array.isArray(context.photos)) throw sourceUnavailable('gallery');
  return context;
}

function readJobNewsSources(job, options, oldPhotoIds = []) {
  const recorded = options?.newsSourceScope;
  if (recorded && !needsPhotoProjectSnapshot(recorded)) return recorded;
  let context;
  if (options?.purpose === 'wechat-revision') {
    // Legacy revisions embedded server-hydrated evidence in a JSON prompt.
    const prompt = readJsonColumn(job.prompt_text ?? options.revision?.prompt, null);
    context = prompt?.photoContext;
    if (!Array.isArray(prompt?.source?.blocks) || (context != null &&
      (context.version !== 1 || !Array.isArray(context.albums) || !Array.isArray(context.photos)))) {
      throw sourceUnavailable('gallery');
    }
  } else context = legacyPhotoContext(job.prompt_text);
  const recovered = snapshotNewsSources(context,
    [...(options?.selectedPhotos || []), ...oldPhotoIds.map(id => ({ id }))], job.project_id);
  if (!recorded) return recovered;
  return { ...recorded, photoProjects: recovered.photoProjects,
    photoIds: [...new Set([...recorded.photoIds.map(Number), ...recovered.photoIds])],
    albumIds: [...new Set([...recorded.albumIds.map(Number), ...recovered.albumIds])],
    faceSearch: recorded.faceSearch || recovered.faceSearch };
}

async function assertNewsSourceAlbums(db, workspace, albumIds) {
  if (!albumIds.length) return;
  if (albumIds.some(id => !positive(id))) throw sourceUnavailable('gallery');
  const ids = [...new Set(albumIds.map(Number))];
  const albums = await listNewsSourceAlbums(db, ids, workspace.orgId);
  if (albums.length !== ids.length) throw sourceUnavailable('gallery');

  // Match canAccessProject's read policy. Only live album shares can grant
  // access here. Collection shares apply to a photo, not to its album.
  const sharedIds = [];
  for (const album of albums) {
    const unitId = positiveId(album.unit_id);
    if (!workspace.enabled) {
      if (unitId) throw sourceUnavailable('gallery');
      continue;
    }
    if (workspace.collegeAdmin) continue;
    const restrictedUserId = positiveId(album.restricted_to_user_id);
    if (restrictedUserId && restrictedUserId !== workspace.userId) {
      throw sourceUnavailable('gallery');
    }
    if (unitId && !(unitId === workspace.unitId && unitRoleAllows(workspace.role, 'read'))) {
      sharedIds.push(Number(album.id));
    }
  }
  if (sharedIds.length && (!workspace.unitId ||
      (await listSharedNewsSourceAlbumIds(db, sharedIds, workspace)).length !== sharedIds.length)) {
    throw sourceUnavailable('gallery');
  }
}

async function assertNewsSourceAccess(db, workspace, { activitySources, sources }) {
  await assertActivitySources(db, workspace, explicitActivitySources(activitySources ?? sources?.activitySources));
  if (!sources) return;
  const req = { workspace };
  try {
    if (sources.photoIds.length) {
      const rows = await requirePhotosAccess(req, sources.photoIds, 'read', db);
      const pairs = sources.photoProjects;
      if (!Array.isArray(pairs) || pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
          !positive(pair[0]) || (pair[1] !== null && !positive(pair[1])))) throw sourceUnavailable('gallery');
      const ownership = new Map(pairs.map(([id, album]) => [Number(id), album === null ? null : Number(album)]));
      if (ownership.size !== pairs.length || rows.some(row => !ownership.has(Number(row.id)) ||
          ownership.get(Number(row.id)) !== (row.project_id == null ? null : Number(row.project_id)))) {
        throw sourceUnavailable('gallery');
      }
    }
    await assertNewsSourceAlbums(db, workspace, sources.albumIds);
    if (sources.faceSearch && !(await getFacePermissions(workspace, db)).search) throw sourceUnavailable('gallery');
  } catch (error) {
    if (error instanceof WorkspaceAccessError && error.status < 500) throw sourceUnavailable('gallery');
    throw error;
  }
}

async function assertJobActivitySources(db, job, options, workspace) {
  let raw = options?.activitySources;
  let legacy;
  if (job.batch_id && (raw === undefined || !options?.newsSourceScope)) {
    legacy = await findLegacyJobActivitySources(db, job);
    if (!legacy) throw sourceUnavailable();
    if (raw === undefined) raw = readJsonColumn(legacy.activitySources, undefined);
  }
  if (!workspace) {
    const user = await findRequestUser(db, job.user_id);
    if (!job.organization_id || !user || Number(user.organization_id) !== Number(job.organization_id)) throw sourceUnavailable('scope');
    try {
      workspace = await resolveWorkspace({ user, get: () => String(job.unit_id ?? 'legacy') }, db);
    } catch (error) {
      if (error instanceof WorkspaceAccessError && error.status < 500) throw sourceUnavailable('scope');
      throw error;
    }
    if (!workspacePermission(workspace, 'ai.generate', false)) throw sourceUnavailable('scope');
  }
  if (Number(workspace.orgId) !== Number(job.organization_id) ||
      (workspace.unitId ?? null) !== (job.unit_id == null ? null : Number(job.unit_id))) throw sourceUnavailable('scope');
  const oldPhotoIds = readJsonColumn(legacy?.selected_photo_ids, []) || [];
  const sources = readJobNewsSources({ ...job, project_id: job.project_id ?? legacy?.project_id }, options, oldPhotoIds);
  await assertNewsSourceAccess(db, workspace, { activitySources: raw, sources });
}

// Versioned references survive URL edits. Legacy unversioned notes still
// require the URL to select their archive as evidence.
function selectedSources(form) {
  if (!Array.isArray(form?.activitySources) || typeof form.sourceMaterial !== 'string') return [];
  const lines = new Set(form.sourceMaterial.split(/\r?\n/).map(line => line.trim()));
  const selected = new Map();
  for (const ref of form.activitySources) {
    if (!positive(ref?.eventId) || !positive(ref.assetId) || typeof ref.url !== 'string'
      || !ref.url || ref.url.length > 2048 || (!ref.version && !lines.has(ref.url))) continue;
    // Keep the complete set until the event check. A reference after the
    // reading limit may be the only one that belongs to another event.
    selected.set(ref.eventId + ':' + ref.assetId, { eventId: Number(ref.eventId), assetId: Number(ref.assetId), url: ref.url,
      ...(ref.version && { version: ref.version }) });
  }
  return [...selected.values()];
}

async function evidenceFor(db, ctx, refs, photoIds, { validate = refs.filter(ref => ref.version) } = {}) {
  await assertActivitySources(db, ctx.workspace, validate);
  // An off-link legacy reference is still checked. It doesn't authorize
  // selecting unrelated evidence by photos when every URL was removed.
  if (validate.length && !refs.length) return unavailable();
  let eventId;
  if (refs.length) {
    eventId = refs[0].eventId;
    if (refs.some(ref => ref.eventId !== eventId)) return { status: 'ambiguous', reports: [] };
  } else {
    if (!photoIds.length) return null;
    const matches = await forPhotos(db, ctx, photoIds.join(','), { requireAll: true });
    if (matches.ambiguous) return { status: 'ambiguous', reports: [] };
    if (!matches.events.length) return null;
    eventId = matches.events[0].id;
  }
  const event = await getEvent(db, ctx, eventId);
  const wanted = refs.slice(0, MAX_REPORTS);
  const linked = await linkedSources(db, ctx.scope, eventId, wanted.length
    ? { assetIds: wanted.map(ref => ref.assetId) }
    : { limit: MAX_REPORTS + 1 });
  const assets = wanted.length ? wanted.map(ref =>
    linked.find(asset => Number(asset.id) === ref.assetId && asset.url === ref.url)) : linked.slice(0, MAX_REPORTS);
  const eligible = assets.filter(asset => asset && (wanted.length || !asset.stale));
  const savedByAsset = await archivedSources(db, ctx, eventId, eligible.map(asset => Number(asset.id)));
  const reports = [];
  let incomplete = (refs.length || linked.length) > MAX_REPORTS || eligible.length !== assets.length;
  for (const asset of eligible) {
    const saved = savedByAsset.get(Number(asset.id));
    if (!saved) { incomplete = true; continue; }
    const text = (saved.hasOriginal ? saved.original : asset.summary || '').trim();
    if (!text) { incomplete = true; continue; }
    reports.push({
      eventId, eventName: event.name, eventDate: event.date, assetId: Number(asset.id),
      title: asset.title, url: asset.url, channel: asset.channel, text: text.slice(0, MAX_CHARS),
      partial: saved.partial || text.length > MAX_CHARS, summaryOnly: !saved.hasOriginal, stale: Boolean(asset.stale),
    });
  }
  return reports.length ? { status: 'available', mode: refs.length ? 'selected' : 'photos', reports, incomplete } : unavailable();
}

async function loadActivityEvidence(pool, req, form, photoIds, batch) {
  try {
    const validate = explicitActivitySources(form?.activitySources);
    if (!validate.length && !photoIds.length) return null;
    const refs = selectedSources(form);
    const workspace = await resolveWorkspace(req, pool);
    if (batch && (Number(batch.unit_id) || null) !== (workspace.enabled ? workspace.unitId : null)) return unavailable();
    const ctx = { workspace, scope: scopeFor(workspace) };
    return await withTransaction(pool, db => evidenceFor(db, ctx, refs, photoIds, { validate }));
  } catch (error) {
    // Removed links, a workspace switch, or an unavailable archive must not
    // prevent the owner from seeing the draft or its ordinary checks.
    if (error.code === ACTIVITY_SOURCE_UNAVAILABLE) return { status: 'source_changed', reports: [] };
    if (!error.status) console.warn('[news] activity review unavailable', error.code || error.name);
    return unavailable();
  }
}

module.exports = { loadActivityEvidence, evidenceFor, selectedSources, explicitActivitySources, assertActivitySources,
  assertJobActivitySources, assertNewsSourceAccess, snapshotNewsSources, readJobNewsSources, needsPhotoProjectSnapshot, PHOTO_CONTEXT_MARKER, ACTIVITY_SOURCE_UNAVAILABLE };
