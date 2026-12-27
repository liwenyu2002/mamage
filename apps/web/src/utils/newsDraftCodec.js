import { isSocialChannel } from './mediaPlatforms.js';
import { NEWS_EDIT_LIMIT, newsDraftKey } from './newsWriterState.js';
import { parseRecordId } from './recordId.js';

const branches = ['history', 'redoHistory'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Never compress shared keys, secondary results, article IDs, or auxiliary records.
function standaloneSocialDraft(draft, key) {
  const name = draft?.activeChannelKey;
  if (!isSocialChannel(name) || typeof key !== 'string' || !Array.isArray(draft.selectedChannels) ||
      draft.selectedChannels.length !== 1 || draft.selectedChannels[0] !== name ||
      !record(draft.channelContent) || Object.keys(draft.channelContent).length !== 1 ||
      !record(draft.channelContent[name])) return false;
  const [, user, workspace] = key.split(':');
  const userId = parseRecordId(user);
  const workspaceId = workspace === 'legacy' ? workspace : parseRecordId(workspace);
  return Boolean(userId && workspaceId && key === newsDraftKey(userId, workspaceId, name));
}

// A detached undo entry must never present a reference as an array of photos.
// Its ordered IDs are a consistency check, not an equality test for compression.
function photoReference(photos) {
  if (!Array.isArray(photos) || !photos.length) return null;
  const ids = Array.from(photos, photo => parseRecordId(photo?.id));
  if (ids.includes(null) || new Set(ids).size !== ids.length) return null;
  return 'v1:' + ids.join(',');
}

function mapHistory(draft, unpack, storageKey) {
  if (storageKey !== undefined && record(draft) && Object.hasOwn(draft, 'newsPhotoRef')) {
    throw new Error('Invalid news draft: detached history entry');
  }
  const channels = draft?.channelContent;
  if (!record(channels)) return draft;
  const scoped = storageKey !== undefined && standaloneSocialDraft(draft, storageKey);
  if (!unpack && storageKey !== undefined && !scoped) return draft;
  // JSON turns holes into null. Reject them before saving, but keep explicit
  // null slots from older JSON readable. includes visits holes, unlike some.
  const invalidPhotos = value => value != null && (!Array.isArray(value) || (!unpack && value.includes(undefined)));
  let result = draft;
  for (const [key, content] of Object.entries(channels)) {
    if (!isSocialChannel(key) || !record(content)) continue;
    const photos = content.photos;
    if (scoped && (Object.hasOwn(content, 'newsPhotoRef') || invalidPhotos(photos))) throw new Error('Invalid news photos');
    let reference, json, referenceSize, lastPhotos, matches;
    let next = content;
    for (const branch of branches) {
      const entries = content[branch];
      if (entries == null) continue;
      if (!Array.isArray(entries)) {
        if (scoped) throw new Error('Invalid news history');
        continue;
      }
      let updated = entries;
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (scoped && (!record(entry) || (entry.photos !== photos && invalidPhotos(entry.photos)) ||
            invalidPhotos(entry.restorePhotos))) {
          throw new Error('Invalid news history entry');
        }
        if (!record(entry)) continue;
        const linked = Object.hasOwn(entry, 'newsPhotoRef');
        if (linked && storageKey !== undefined && (!scoped || !unpack)) {
          throw new Error('Invalid news photo reference scope');
        }
        let replacement;
        if (unpack) {
          if (!linked) continue;
          reference ??= photoReference(photos);
          if (!reference || entry.newsPhotoRef !== reference || Object.hasOwn(entry, 'photos') ||
              entries.length > NEWS_EDIT_LIMIT) throw new Error('Invalid news photo reference');
          const { newsPhotoRef, ...version } = entry;
          // Independent snapshots, including nested crop/metadata fields.
          json ??= JSON.stringify(photos);
          replacement = { ...version, photos: JSON.parse(json) };
        } else {
          const saved = entry.photos;
          if (!Array.isArray(saved) || !saved.length || saved.length !== photos?.length ||
              entries.length > NEWS_EDIT_LIMIT || linked) continue;
          reference ??= photoReference(photos);
          if (!reference) continue;
          json ??= JSON.stringify(photos);
          referenceSize ??= JSON.stringify(reference).length + ('newsPhotoRef'.length - 'photos'.length);
          if (json.length <= referenceSize) continue;
          // A photo change can leave a run of text edits sharing the previous array.
          if (saved !== lastPhotos) {
            lastPhotos = saved;
            matches = saved === photos || JSON.stringify(saved) === json;
          }
          if (!matches) continue;
          const { photos: omitted, ...version } = entry;
          replacement = { ...version, newsPhotoRef: reference };
        }
        if (updated === entries) updated = entries.slice();
        updated[index] = replacement;
      }
      if (updated !== entries) next = { ...next, [branch]: updated };
    }
    if (next !== content) {
      if (result === draft) result = { ...draft, channelContent: { ...channels } };
      result.channelContent[key] = next;
    }
  }
  return result;
}

export function packNewsDraft(draft, storageKey) {
  return mapHistory(draft, false, storageKey);
}

export function unpackNewsDraft(draft, storageKey) {
  return mapHistory(draft, true, storageKey);
}
