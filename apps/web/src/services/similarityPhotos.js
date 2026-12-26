import { parseRecordId } from '../utils/recordId.js';

const STATION_BATCH_SIZE = 200;
const photoId = photo => parseRecordId(photo?.id ?? photo?.photoId ?? photo?.photo_id);

function displayPhoto(photo, id) {
  return { ...photo, id: String(id), thumbUrl: photo.thumbSrc || photo.thumbUrl || photo.thumb_url || photo.url,
    url: photo.originalSrc || photo.url || photo.thumbSrc };
}

export async function readSimilarityPhotos(projectId, snapshot, request, { readOnly = false, headers, signal, checkScope } = {}) {
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
    checkScope?.();
  };
  const read = async (path, options) => {
    check();
    const response = await request(path, { ...options, headers, signal, cache: 'no-store' });
    check();
    return response;
  };
  const readGroups = async () => {
    const result = await read('/api/similarity/groups/simple', { data: { projectId, ...(readOnly ? { demo: 1 } : {}) } });
    if (!Array.isArray(result?.groups) || result.groups.some(group => !Array.isArray(group) || group.some(id => !parseRecordId(id)))) {
      throw new Error('分组数据不完整，请重试');
    }
    return result.groups;
  };

  const groups = await readGroups();
  const known = new Map((snapshot || []).map(photo => [photoId(photo), photo]));
  const photos = {}, missing = [];
  for (const id of new Set(groups.flat().map(parseRecordId))) {
    const photo = known.get(id);
    if (photo) photos[id] = displayPhoto(photo, id);
    else if (!readOnly) missing.push(id);
  }
  for (let start = 0; start < missing.length; start += STATION_BATCH_SIZE) {
    const photoIds = missing.slice(start, start + STATION_BATCH_SIZE);
    const result = await read('/api/photos/station-items', { method: 'POST', data: { photoIds } });
    if (!Array.isArray(result?.items)) throw new Error('暂时无法核对相似照片，请重试');
    const requested = new Set(photoIds);
    for (const item of result.items) {
      const id = photoId(item);
      if (requested.has(id) && (item.url || item.thumbUrl)) photos[id] = { ...displayPhoto(item, id), previewOnly: true };
    }
  }
  // Batches can outlive a permission change or an album edit. Recheck the
  // grouping before exposing any of the earlier snapshot or fetched rows.
  if (missing.length && JSON.stringify((await readGroups()).map(group => group.map(String))) !==
      JSON.stringify(groups.map(group => group.map(String)))) {
    throw new Error('相似照片分组已变化，请重试');
  }
  check();
  return { groups, photos };
}
