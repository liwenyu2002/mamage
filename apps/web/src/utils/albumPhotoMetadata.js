import { getPhotoRecordId } from './photoMedia';
import { readPhotoTags } from './photoTags';
import { AI_QUALITY_TAGS, getPhotoAiLabel, getPhotoAiQuality, getPhotoAiScore } from './photoQuality';

const fields = [
  ['tags'], ['description', 'desc'], ['aiQuality', 'ai_quality'], ['aiScore', 'ai_score'],
  ['descriptionSource', 'description_source'], ['tagsSource', 'tags_source'],
];

// Album, upload and search responses may each supply only some of these fields.
export function mergeAlbumPhotoMetadata(previous, photos) {
  let next = previous;
  for (const photo of photos) {
    const id = getPhotoRecordId(photo);
    if (!id) continue;
    const patch = {};
    for (const names of fields) {
      const supplied = names.find(name => Object.hasOwn(photo, name));
      if (supplied) patch[names[0]] = photo[supplied];
    }
    if (!Object.keys(patch).length) continue;
    if (Object.hasOwn(patch, 'description')) patch.description ??= '';
    if (Object.hasOwn(patch, 'tags')) {
      patch.tags = readPhotoTags(patch.tags);
      patch.visibleTags = patch.tags.filter(tag => !AI_QUALITY_TAGS.includes(tag));
    }
    if (Object.hasOwn(patch, 'aiQuality')) patch.aiQuality = getPhotoAiQuality(patch);
    if (Object.hasOwn(patch, 'aiScore')) patch.aiScore = getPhotoAiScore(patch);
    if (next === previous) next = new Map(previous);
    const info = { ...next.get(id), ...patch };
    info.aiLabel = getPhotoAiLabel(info, info.tags || []);
    next.set(id, info);
  }
  return next;
}
