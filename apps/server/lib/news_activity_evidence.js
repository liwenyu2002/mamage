// Compare against approved local copies, never user-supplied article text or a live URL.
// Evidence is read once per check (once per batch response across all channels).
const { withTransaction } = require('./db_transaction');
const { scopeFor } = require('./wechat_monitor_store');
const { resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');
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
function sourceUnavailable() {
  return Object.assign(new Error('有活动报道无法用于写稿，请删除旧报道及引用，或重新选取可用报道后提交。'), {
    code: ACTIVITY_SOURCE_UNAVAILABLE,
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

async function assertJobActivitySources(db, job, options, workspace) {
  let raw = options?.activitySources;
  if (raw === undefined && job.batch_id) {
    const legacy = await findLegacyJobActivitySources(db, job);
    if (!legacy) throw sourceUnavailable();
    raw = readJsonColumn(legacy.activitySources, undefined);
  }
  const refs = explicitActivitySources(raw);
  if (!refs.length) return;
  if (!workspace) {
    const user = await findRequestUser(db, job.user_id);
    if (!user || Number(user.organization_id) !== Number(job.organization_id)) throw sourceUnavailable();
    try {
      workspace = await resolveWorkspace({ user, get: () => String(job.unit_id ?? 'legacy') }, db);
    } catch (error) {
      if (error instanceof WorkspaceAccessError && error.status < 500) throw sourceUnavailable();
      throw error;
    }
    if (!workspacePermission(workspace, 'ai.generate', false)) throw sourceUnavailable();
  }
  if (Number(workspace.orgId) !== Number(job.organization_id) ||
      (workspace.unitId ?? null) !== (job.unit_id == null ? null : Number(job.unit_id))) throw sourceUnavailable();
  await assertActivitySources(db, workspace, refs);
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
  assertJobActivitySources, ACTIVITY_SOURCE_UNAVAILABLE };
