export function videoCutFingerprint({ aspectRatio, clips, audioClips, captions, sources }) {
  const usedIds = new Set([...clips, ...audioClips].map(clip => clip.sourceId));
  const usedSources = sources.filter(source => usedIds.has(source.id))
    .map(({ id, assetId, productionPhotoId, name }) => ({ id, assetId, productionPhotoId, name }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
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
