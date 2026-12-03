// Keep the editor's final choices separate from the groups initially proposed by the preview.
export function faceSplitSelection(preview, movedIds, seeds) {
  if (!preview) return null;
  const seen = new Set(), adjusted = new Set(), undecided = new Set();
  const moveList = [], keepList = [], keepFaceIds = [], seedFaceIds = [];
  for (const [group, faces] of [['move', preview.moveFaces], ['keep', preview.keepFaces], ['undecided', preview.undecidedFaces]]) {
    for (const face of faces || []) {
      const id = String(face?.faceId || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const moved = movedIds.has(id);
      if (group === 'undecided') undecided.add(id);
      if (moved !== (group === 'move')) adjusted.add(id);
      if (moved) {
        moveList.push(face);
        if (seeds.has(id)) seedFaceIds.push(id);
      } else {
        keepList.push(face);
        if (group !== 'undecided') keepFaceIds.push(id);
      }
    }
  }
  const totalFaces = Number(preview.stats?.totalFaces) || seen.size;
  return { moveList, keepList, adjusted, undecided, totalFaces,
    visibleTotal: Number(preview.stats?.visibleTotal) || totalFaces,
    assignments: {moveFaceIds: moveList.map(face => String(face.faceId)), keepFaceIds, seedFaceIds, adjustedFaceIds:[...adjusted]},
  };
}
