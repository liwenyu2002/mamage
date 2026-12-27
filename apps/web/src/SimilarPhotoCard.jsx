import React from 'react';
import PhotoStationButton from './PhotoStationButton';
import { buildPhotoFocusUrl } from './utils/photoFocus';
import { photoThumbnailDragProps } from './utils/photoDrag';
import { IconTrash } from './ui/icons';
import { getPhotoAiScore, getPhotoAiLabel, getPhotoAiQuality, getAISelectionLabel, getAISelectionColor, formatAiQualityTooltip } from './utils/photoQuality';
import './SimilarPhotoCard.css';

const similarityDialogs = new WeakMap();
const similarityTabStops = 'button, a[href], input, summary';

function handleSimilarityTab(event) {
  if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const dialog = event.currentTarget;
  if (event.target.closest('[role="dialog"]') !== dialog) return;
  const controls = Array.from(dialog.querySelectorAll(similarityTabStops)).filter(control =>
    !control.matches(':disabled, [tabindex="-1"]') && !control.closest('[inert], [hidden], [aria-hidden="true"]'));
  const current = controls.indexOf(event.target);
  const next = current + (event.shiftKey ? -1 : 1);

  // The shared trap measures every control, which lays out all skipped groups.
  // Keep native Tab scrolling within this dialog and wrap only at its edges.
  event.stopPropagation();
  if (current >= 0 && controls[next]) return;
  event.preventDefault();
  (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
}

function registerSimilarityCard(node) {
  const dialog = node?.closest('.detail-sim-modal');
  if (!dialog) return;
  let registration = similarityDialogs.get(dialog);
  if (!registration) {
    registration = { cards: 0 };
    similarityDialogs.set(dialog, registration);
    dialog.addEventListener('keydown', handleSimilarityTab);
  }
  registration.cards += 1;
  return () => {
    registration.cards -= 1;
    if (registration.cards > 0) return;
    dialog.removeEventListener('keydown', handleSimilarityTab);
    similarityDialogs.delete(dialog);
  };
}

export default function SimilarPhotoCard({ id, photo, projectId, projectTitle, workspaceId, showStationAction, demo, best, tied, selectable, selecting, selected, deleting, onToggle, onDelete, onOpen }) {
  const name = photo?.title || photo?.originalFilename || photo?.name || `#${id}`;
  const thumb = photo?.thumbUrl || photo?.thumbSrc || photo?.url || photo?.originalSrc;
  const sourceAlbum = photo?.projectId ?? photo?.project_id ?? projectId;
  const href = photo && buildPhotoFocusUrl(sourceAlbum, id, { demo });
  const sourceTitle = String(sourceAlbum) === String(projectId) ? projectTitle : undefined;
  const dragProps = photoThumbnailDragProps(demo ? null : photo, { projectId: sourceAlbum, projectTitle: sourceTitle });
  const score = getPhotoAiScore(photo);
  const tier = getPhotoAiLabel(photo);
  const quality = getPhotoAiQuality(photo);
  const reasons = formatAiQualityTooltip(quality, null);
  const label = best ? (tied ? '并列最高' : '组内最高') : getAISelectionLabel(tier).replace(/^AI/, '');
  const scoreLabel = `${label} ${score}`;
  const badgeClass = `similarity-thumb-ai${best ? ' is-best' : ''}`;
  const badgeStyle = best ? undefined : {color:getAISelectionColor(tier)};
  const image = thumb ? <img src={thumb} alt="" loading="lazy" draggable={false} className="similarity-thumb-img" /> : <div className="similarity-thumb-empty" />;
  const toggle = () => onToggle(String(id));

  return <div ref={registerSimilarityCard} className={`similarity-thumb${selected ? ' is-selected' : ''}`}>
    {selecting && selectable
      ? <button type="button" className="similarity-photo-open" aria-label={`选择照片 ${name}`} aria-pressed={selected} onClick={toggle} {...dragProps}>{image}</button>
      : href
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="similarity-photo-open" aria-label={`打开照片 ${name}`} {...dragProps}
          onClick={String(sourceAlbum) === String(projectId) ? event => onOpen(event, thumb) : undefined}>{image}</a>
        : image}
    {selectable && selecting && <label className="similarity-select-mark">
      <input type="checkbox" className="mamage-photo-check-input" checked={selected} onChange={toggle}
        aria-label={`${selected ? '取消选择' : '选择'}${name}`} />
      <span className="mamage-photo-checkmark" aria-hidden="true" />
    </label>}
    <div className="similarity-thumb-foot">
      <div className="similarity-thumb-caption">
        <div className="similarity-thumb-title">{name}</div>
        {href && <a href={href} target="_blank" rel="noopener noreferrer" className="similarity-album-link"
          aria-label={`打开原册并定位 ${name}`} title="在新标签页中打开来源相册">打开原册并定位</a>}
      </div>
      {showStationAction && dragProps.draggable && !selecting && <PhotoStationButton photo={photo} label={name}
        projectId={sourceAlbum} projectTitle={sourceTitle} workspaceId={workspaceId} />}
      {selectable && !selecting && <button type="button" className="similarity-thumb-delete" aria-label={`删除 ${name}`}
        disabled={deleting} onClick={() => onDelete(id, name)}><IconTrash /></button>}
    </div>
    {score !== null && (reasons ? <details className="similarity-quality">
      <summary className={badgeClass} style={badgeStyle} aria-label={`选片依据 · ${name} · ${scoreLabel}`}>{scoreLabel}</summary>
      <p>{reasons}</p>
    </details> : <div className={badgeClass} style={badgeStyle}>{scoreLabel}</div>)}
  </div>;
}
