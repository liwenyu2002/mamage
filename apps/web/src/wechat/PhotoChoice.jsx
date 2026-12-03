import React from 'react';
import { Check } from 'lucide-react';

export default function PhotoChoice({ item, onPick, selected, used }) {
  const label = item.description || item.title || `照片 #${item.id}`;
  const album = item.projectTitle && item.projectTitle !== label ? item.projectTitle : '';
  return <button type="button" className="wxc-photopick-thumb" onClick={() => onPick(item)}
    aria-pressed={selected} title={[label, album].filter(Boolean).join(' · ')}>
    {item.thumbUrl ? <img src={item.thumbUrl} alt="" loading="lazy" /> :
      <span className="wxc-photopick-fallback" aria-hidden="true">#{item.id}</span>}
    <span className="wxc-photopick-label">{label}</span>
    {album && <span className="wxc-photopick-album">{album}</span>}
    {used && <span className="wxc-photopick-used">稿中已用</span>}
    {selected && <span className="wxc-photopick-check" aria-hidden="true"><Check size={14} strokeWidth={3} /></span>}
  </button>;
}
