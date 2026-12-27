export function renderSourceAssetId(source) {
  return source?.assetId || source?.asset_id || source?.serverId;
}

export function videoCutFingerprint({ aspectRatio, clips, audioClips, captions, sources }) {
  const usedIds = new Set([...clips, ...audioClips].filter(clip => clip?.sourceId != null).map(clip => String(clip.sourceId)));
  const usedSources = sources.filter(source => source && usedIds.has(String(source.id)))
    .map(source => ({ id: source.id, assetId: renderSourceAssetId(source) || source.assetId,
      productionPhotoId: source.productionPhotoId, name: source.name }))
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
