// Compare against approved local copies, never user-supplied article text or a live URL.
// Evidence is read once per check (once per batch response across all channels).
const { withTransaction } = require('./db_transaction');
const { scopeFor } = require('./wechat_monitor_store');
const { resolveWorkspace, WorkspaceAccessError, requirePhotosAccess, requireProjectAccess } = require('./workspace_access');
const { getFacePermissions } = require('./face_access');
const { workspacePermission } = require('./access_policy');
const { readJsonColumn } = require('./json_column');
const { visibleConfirmedSources } = require('./queries/activity_writing');
const { findLegacyJobActivitySources } = require('./queries/ai_news');
const { findRequestUser } = require('./queries/users');
const { detail } = require('./activity_assets');
const { forPhotos, archivedSource } = require('./activity_writing');

const MAX_REPORTS = 6;
const MAX_CHARS = 20000;
const positive = value => (typeof value === 'string' || typeof value === 'number') &&
  /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const unavailable = () => ({ status: 'unavailable', reports: [] });

const ACTIVITY_SOURCE_UNAVAILABLE = 'ACTIVITY_SOURCE_UNAVAILABLE';
function sourceUnavailable(kind = 'activity') {
  const message = kind === 'activity' ? '有活动报道无法用于写稿，请删除旧报道及引用，或重新选取可用报道后提交。'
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
    const eventId = Number(ref.eventId), assetId = Number(ref.assetId);
    refs.set(JSON.stringify([eventId, assetId, ref.url]), { eventId, assetId, url: ref.url });
  }
  return [...refs.values()];
}

async function assertActivitySources(db, workspace, refs) {
  if (!refs.length) return;
  if (!workspace.orgId || (workspace.enabled && !workspace.unitId)) throw sourceUnavailable();
  const eventIds = [...new Set(refs.map(ref => ref.eventId))];
  const assetIds = [...new Set(refs.map(ref => ref.assetId))];
  const rows = await visibleConfirmedSources(db, { workspace, scope: scopeFor(workspace) }, { eventIds, assetIds });
  const assets = new Map(rows.map(row => [Number(row.id), row]));
  if (refs.some(ref => {
    const row = assets.get(ref.assetId);
    return !row || Number(row.eventId) !== ref.eventId || row.url !== ref.url;
  })) throw sourceUnavailable();
}

function snapshotNewsSources(photoContext, selectedPhotos = [], projectId) {
  return {
    photoIds: [...new Set([...selectedPhotos, ...(photoContext?.photos || [])].map(photo => Number(photo.id)).filter(positive))],
    albumIds: [...new Set([projectId, ...(photoContext?.albums || []).map(album => album.id)].map(Number).filter(positive))],
    faceSearch: (photoContext?.photos || []).some(photo => photo.people?.length > 0 || photo.faceNames?.length > 0),
  };
}

function legacyPhotoContext(prompt) {
  const section = '\n<<<SRC photo_context>>>\n';
  const start = typeof prompt === 'string' ? prompt.lastIndexOf(section) : -1;
  if (start < 0 || !prompt.endsWith('\n<<<END photo_context>>>')) return null;
  const context = readJsonColumn(prompt.slice(start + section.length, -'\n<<<END photo_context>>>'.length), null);
  if (context?.version !== 1 || !Array.isArray(context.albums) || !Array.isArray(context.photos)) throw sourceUnavailable('gallery');
  return context;
}

function readJobNewsSources(job, options, oldPhotoIds = []) {
  return options?.newsSourceScope || snapshotNewsSources(legacyPhotoContext(job.prompt_text),
    [...(options?.selectedPhotos || []), ...oldPhotoIds.map(id => ({ id }))], job.project_id);
}

async function assertNewsSourceAccess(db, workspace, { activitySources, sources }) {
  await assertActivitySources(db, workspace, explicitActivitySources(activitySources));
  if (!sources) return;
  const req = { workspace };
  try {
    if (sources.photoIds.length) await requirePhotosAccess(req, sources.photoIds, 'read', db);
    for (const id of sources.albumIds) await requireProjectAccess(req, id, 'read', db);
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

// IDs are hints, not authorization. The link must still be a separate line in
// the editable material and match the database record at review time.
function selectedSources(form) {
  if (!Array.isArray(form?.activitySources) || typeof form.sourceMaterial !== 'string') return [];
  const lines = new Set(form.sourceMaterial.split(/\r?\n/).map(line => line.trim()));
  const selected = new Map();
  for (const ref of form.activitySources) {
    if (!positive(ref?.eventId) || !positive(ref.assetId) || typeof ref.url !== 'string'
      || !ref.url || ref.url.length > 2048 || !lines.has(ref.url)) continue;
    // Keep the complete set until the event check. A reference after the
    // reading limit may be the only one that belongs to another event.
    selected.set(ref.eventId + ':' + ref.assetId, { eventId: Number(ref.eventId), assetId: Number(ref.assetId), url: ref.url });
  }
  return [...selected.values()];
}

async function evidenceFor(db, ctx, refs, photoIds) {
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
  const event = await detail(db, ctx, eventId);
  const linked = event.assets.filter(asset => asset.state === 'linked');
  const assets = refs.length ? refs.slice(0, MAX_REPORTS).map(ref =>
    linked.find(a => Number(a.id) === ref.assetId && a.url === ref.url)) : linked.slice(0, MAX_REPORTS);
  const reports = [];
  let incomplete = (refs.length || linked.length) > MAX_REPORTS;
  for (const asset of assets) {
    if (!asset || (!refs.length && asset.stale)) { incomplete = true; continue; }
    const saved = await archivedSource(db, ctx, eventId, asset.id);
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
  const refs = selectedSources(form);
  if (!refs.length && !photoIds.length) return null;
  try {
    const workspace = await resolveWorkspace(req, pool);
    if (batch && (Number(batch.unit_id) || null) !== (workspace.enabled ? workspace.unitId : null)) return unavailable();
    const ctx = { workspace, scope: scopeFor(workspace) };
    return await withTransaction(pool, db => evidenceFor(db, ctx, refs, photoIds));
  } catch (error) {
    // Removed links, a workspace switch, or an unavailable archive must not
    // prevent the owner from seeing the draft or its ordinary checks.
    if (!error.status) console.warn('[news] activity review unavailable', error.code || error.name);
    return unavailable();
  }
}

module.exports = { loadActivityEvidence, evidenceFor, selectedSources, explicitActivitySources, assertActivitySources,
  assertJobActivitySources, assertNewsSourceAccess, snapshotNewsSources, readJobNewsSources, ACTIVITY_SOURCE_UNAVAILABLE };
