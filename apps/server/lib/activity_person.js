const dao = require('./queries/activity_person');
const { workspacePermission, unitRoleAllows } = require('./access_policy');
const { getFacePermissions } = require('./face_access');
const { WorkspaceAccessError } = require('./workspace_access');
const { scopeFor } = require('./wechat_monitor_store');
const { id } = require('./activity_values');

const MAX_EVENTS = 40;
const MAX_ALBUMS = 200;
const MAX_REPORTS = 10;

// Use the activity route's transaction for both authorization and lookup.
async function forPerson(db, ctx, personId) {
  const target = id(personId);
  const w = ctx.workspace;
  if (ctx.scope !== scopeFor(w) || (!w.enabled && w.unitId != null) ||
      (w.enabled && !w.collegeAdmin && !unitRoleAllows(w.role, 'read')) ||
      !workspacePermission(w, 'ai.generate', false) || !await dao.canViewPhotos(db, w)) {
    throw new WorkspaceAccessError('forbidden');
  }
  if (!(await getFacePermissions(w, db)).search) throw new WorkspaceAccessError('FACE_SEARCH_GRANT_REQUIRED');

  const rows = await dao.eventAlbums(db, ctx, target, MAX_ALBUMS + 1);
  const events = new Map();
  // Never publish a partial photo count if the row limit splits an event.
  const overflow = rows[MAX_ALBUMS];
  let truncated = Boolean(overflow);
  for (const row of rows) {
    if (overflow && row.eventId === overflow.eventId) break;
    const eventId = Number(row.eventId);
    if (!events.has(eventId)) {
      if (events.size === MAX_EVENTS) { truncated = true; break; }
      events.set(eventId, { id: eventId, name: row.name, date: row.eventDate, albums: [], photoCount: 0, reports: [] });
    }
    const event = events.get(eventId);
    event.albums.push({ projectId: Number(row.projectId), title: row.title,
      sectionId: row.sectionId == null ? null : Number(row.sectionId), sectionName: row.sectionName });
    event.photoCount += Number(row.photoCount);
  }

  if (events.size) {
    const reports = await dao.linkedReports(db, ctx.scope, [...events.keys()], MAX_REPORTS + 1);
    for (const row of reports) {
      const event = events.get(Number(row.eventId));
      if (event.reports.length === MAX_REPORTS) { truncated = true; continue; }
      event.reports.push({ id: Number(row.id), title: row.title, url: row.url,
        channel: row.channel, publishedAt: row.publishedAt });
    }
  }
  return { events: [...events.values()], ...(truncated && { truncated }) };
}

module.exports = { forPerson };
