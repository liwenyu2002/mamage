import React from 'react';

export default function useAlbumSelection(photos, recordId, eligibleIndexes) {
  const [selected, setSelected] = React.useState(() => new Set());
  const keys = React.useMemo(() => {
    const fallbackCounts = new Map();
    const eligible = eligibleIndexes && new Set(eligibleIndexes);
    const ids = photos.map((photo, index) => {
      if (eligible && !eligible.has(index)) return null;
      const id = recordId(photo);
      if (id) return 'id:' + id;
      const src = photo?.originalSrc || photo?.url || photo?.thumbSrc;
      if (!src) return photo;
      const key = 'url:' + src;
      fallbackCounts.set(key, (fallbackCounts.get(key) || 0) + 1);
      return key;
    });
    // An unnumbered legacy row sharing its URL cannot be identified across a reload.
    return ids.map((id, index) => fallbackCounts.get(id) > 1 ? photos[index] : id);
  }, [photos, recordId, eligibleIndexes]);

  React.useEffect(() => {
    if (!eligibleIndexes) return;
    const eligibleKeys = new Set(keys);
    setSelected(previous => {
      const next = new Set([...previous].filter(key => eligibleKeys.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [eligibleIndexes, keys]);

  const { selectedMap, selectedIndexes } = React.useMemo(() => {
    const selectedMap = {}, selectedIndexes = [], seen = new Set();
    if (selected.size) keys.forEach((key, index) => {
      if (!selected.has(key)) return;
      selectedMap[index] = true;
      if (!seen.has(key)) selectedIndexes.push(index);
      seen.add(key);
    });
    return { selectedMap, selectedIndexes };
  }, [keys, selected]);

  const clearSelection = React.useCallback(() => setSelected(previous => previous.size ? new Set() : previous), []);
  const replaceSelection = React.useCallback(indexes => {
    setSelected(new Set(indexes.map(index => keys[index]).filter(Boolean)));
  }, [keys]);
  const toggleSelection = React.useCallback(indexes => {
    const group = indexes.map(index => keys[index]).filter(Boolean);
    if (!group.length) return;
    setSelected(previous => {
      const next = new Set(previous);
      const remove = group.every(key => previous.has(key));
      for (const key of group) {
        if (remove) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, [keys]);
  return { selectedMap, selectedIndexes, clearSelection, replaceSelection, toggleSelection };
}
