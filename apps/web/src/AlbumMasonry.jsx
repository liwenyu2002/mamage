import React from 'react';

export function metadataAspectRatio(photo) {
  const width = Number(photo?.width ?? photo?.w ?? photo?.imageWidth ?? photo?.naturalWidth ?? photo?.pixelWidth);
  const height = Number(photo?.height ?? photo?.h ?? photo?.imageHeight ?? photo?.naturalHeight ?? photo?.pixelHeight);
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 ? width / height : 1.5;
}

export default function AlbumMasonry({ items, columns, ratioFor, renderItem, timeline = false }) {
  const buckets = React.useMemo(() => {
    const groups = Array.from({ length: columns }, () => []);
    const heights = Array(columns).fill(0);
    for (const item of items) {
      const column = heights.indexOf(Math.min(...heights));
      groups[column].push(item);
      heights[column] += 1 / Math.max(0.2, ratioFor(item.src, item.idx));
    }
    return groups;
  }, [items, columns, ratioFor]);
  return <div className={`detail-masonry-columns${timeline ? ' detail-timeline-masonry' : ''}`} style={{ '--masonry-cols':columns }}>
    {buckets.map((items, column) => <div className="detail-masonry-column" key={column}>
      {items.map(({src, idx}) => renderItem(src, idx))}
    </div>)}
  </div>;
}
