import { activityRequest } from '../activityAssetsApi';
import { parseRecordId } from './recordId';

export function videoActivityReport(intent) {
  const eventId = parseRecordId(intent?.eventId);
  const assetId = parseRecordId(intent?.assetId);
  return eventId && assetId ? { eventId, assetId, projectId: parseRecordId(intent.projectId) } : null;
}

// The reader passes its chosen album. A search result may only carry a list of matches.
export function videoSourceAlbum(intent) {
  const matches = intent?.matchAlbums;
  const single = Array.isArray(matches) && matches.length === 1 && !matches[0]?.needsReview ? matches[0] : null;
  const report = videoActivityReport({ ...intent, projectId: intent?.projectId ?? single?.projectId });
  if (!report?.projectId) return null;
  // A known whole-album binding (null) differs from an older handoff without a section.
  const sectionId = intent.sectionId !== undefined ? intent.sectionId
    : parseRecordId(single?.projectId) === report.projectId ? single.sectionId : undefined;
  if (sectionId == null) return { ...report, sectionId };
  const id = parseRecordId(sectionId);
  return id ? { ...report, sectionId: id } : null;
}

export async function readVideoActivityReport({ eventId, assetId }, { signal, version } = {}) {
  const query = new URLSearchParams({ assetId, versioned: '1' });
  if (version) query.set('ifVersion', version);
  const report = await activityRequest(`/events/${eventId}/material?${query}`, { signal });
  if (version && report.unchanged === true) return report;
  if (typeof report.version !== 'string' || !report.version || typeof report.text !== 'string' ||
      !report.text.trim() || !report.url) throw new Error('没有可核对的报道存档');
  return report;
}

export async function readVideoActivityAlbums(eventId, signal, assetId) {
  const event = await activityRequest(`/events/${eventId}`, { signal });
  if (parseRecordId(event.id) !== eventId || !Array.isArray(event.albums)) throw new Error('无法核对活动相册');
  // A video-only transfer has no excerpt version check. Verify the report in the same event snapshot.
  if (assetId != null && !(Array.isArray(event.assets) &&
      event.assets.some(asset => asset?.state === 'linked' && parseRecordId(asset.id) === assetId))) {
    throw new Error('找不到对应报道');
  }
  return event.albums.flatMap(album => {
    const projectId = parseRecordId(album.projectId);
    const sectionId = parseRecordId(album.sectionId);
    if (!projectId || album.needsReview || (album.sectionId != null && !sectionId)) return [];
    return [{ projectId, sectionId, title: album.title || `相册 ${projectId}`, sectionName: album.sectionName || '' }];
  });
}
