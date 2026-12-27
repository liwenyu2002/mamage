export function renderSourceAssetId(source) {
  return source?.assetId || source?.asset_id || source?.serverId;
}

// Object spread preserves this symbol across upload updates. JSON drops it, so
// a restored draft cannot vouch for a reconnected file with the same name.
export const localVideoSelection = Symbol('localVideoSelection');
const localInstances = new WeakMap();
function cutSource(source) {
  const assetId = renderSourceAssetId(source) || source.assetId;
  const { id, productionPhotoId, name, fileFingerprint } = source;
  // Keep the serialized identity of renderable cuts identical to older snapshots.
  if (assetId || productionPhotoId) return { id, assetId, productionPhotoId, name };
  if (typeof fileFingerprint === 'string' && /^sha256:[0-9a-f]{64}$/i.test(fileFingerprint)) {
    return { id, fileFingerprint: fileFingerprint.toLowerCase() };
  }
  const instance = source[localVideoSelection] ?? source;
  if (!localInstances.has(instance)) {
    localInstances.set(instance, globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36));
  }
  return { id, localInstance: localInstances.get(instance) };
}

export function videoCutFingerprint({ aspectRatio, clips, audioClips, captions, sources }) {
  const usedIds = new Set([...clips, ...audioClips].filter(clip => clip?.sourceId != null).map(clip => String(clip.sourceId)));
  const usedSources = sources.filter(source => source && usedIds.has(String(source.id)))
    .map(cutSource)
    // Browser and worker may use different locale collations.
    .sort((a, b) => {
      const left = String(a.id), right = String(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  const json = JSON.stringify([aspectRatio, clips, audioClips, captions, usedSources], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  // Compare the content of a cut. Access and concurrency are checked separately on the server.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new globalThis.TextEncoder().encode(json)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16);
}
