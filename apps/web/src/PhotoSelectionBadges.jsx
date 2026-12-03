import React from 'react';
import { formatAiQualityTooltip, getAISelectionColor, getAISelectionLabel, getPhotoAiQuality, getPhotoAiScore } from './utils/photoQuality';

const viewerColors = { recommended:'viewer-chip--good', medium:'viewer-chip--medium', rejected:'viewer-chip--bad' };

export default function PhotoSelectionBadges({ photo, aiLabel, recommended, viewer = false }) {
  if (!aiLabel && !recommended) return null;
  const base = viewer ? 'viewer-chip viewer-topbar-chip' : 'detail-photo-chip detail-photo-chip--floating';
  const score = aiLabel ? getPhotoAiScore(photo) : null;
  return <>
    {aiLabel && <span className={viewer ? `${base} ${viewerColors[aiLabel] || ''}` : base}
      style={viewer ? undefined : { right:8, top:8, color:getAISelectionColor(aiLabel) }}
      title={formatAiQualityTooltip(getPhotoAiQuality(photo), score) || undefined}>
      {getAISelectionLabel(aiLabel)}{score !== null && ` ${score}`}
    </span>}
    {recommended && <span className={viewer ? `${base} viewer-chip--recommend` : base}
      style={viewer ? undefined : { right:8, top:aiLabel ? 40 : 8 }}>推荐</span>}
  </>;
}
