import React from 'react';
import { createPortal } from 'react-dom';
import { Check, Scan } from 'lucide-react';
import { IconPlus, IconMoreStroked, IconTrash } from './ui/icons';
import { GlassButtonGroup, GlassButtonGroupItem } from './components/liquid-glass/glass-button-group';
import { GlassPopover, GlassPopoverTrigger } from './components/liquid-glass/glass-popover';
import './AlbumActionBar.css';

const notchPath = 'M30 0H118C128 0 130 9 134 18C140 32 154 38 170 38C186 38 200 32 206 18C210 9 212 0 222 0H310A30 30 0 0 1 340 30A30 30 0 0 1 310 60H30A30 30 0 0 1 0 30A30 30 0 0 1 30 0Z';
const notchMask = `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 60" preserveAspectRatio="none"><path fill="white" d="${notchPath}"/></svg>`)}")`;

// Matching path commands let the capsule become a notch without swapping surfaces.
function adaptiveOutline(expanded) {
  const r = expanded ? 30 / 340 : 26 / 128;
  const depth = expanded ? 1 : 0;
  return `M${r} 0H.347 C.376 0 .382 ${.15 * depth} .394 ${.3 * depth} C.412 ${.533 * depth} .453 ${.633 * depth} .5 ${.633 * depth} C.547 ${.633 * depth} .588 ${.533 * depth} .606 ${.3 * depth} C.618 ${.15 * depth} .624 0 .653 0 H${1 - r} A${r} .5 0 0 1 1 .5 A${r} .5 0 0 1 ${1 - r} 1 H${r} A${r} .5 0 0 1 0 .5 A${r} .5 0 0 1 ${r} 0Z`;
}

export default function AlbumActionBar({
  label = '相册底部操作', selecting, selectedCount = 0, onSelect, onFunctions, functionsOpen, functionsRef,
  primaryLabel, primaryHint, primaryDisabled = false, primaryProps = {}, dragActive = false, hovered = false,
  variant = 'joined', inactive = false, onDelete, deleteDisabled = false, selectionContent,
  renderFunctions, onFunctionsOpenChange, selectionActions,
}) {
  const clipId = `album-dock-${React.useId().replace(/:/g, '')}`;
  const reader = variant === 'reader-album';
  const albumDock = reader || variant === 'adaptive-album';
  const workspace = variant === 'workspace';
  const adaptive = variant === 'adaptive' || variant === 'adaptive-album';
  const expanded = adaptive && (selecting || albumDock);
  const previousSelection = React.useRef(selecting);
  const selectButton = React.useRef(null);
  React.useLayoutEffect(() => {
    if (albumDock && !selecting && previousSelection.current && document.activeElement === document.body) {
      selectButton.current?.focus({ preventScroll: true });
    }
  }, [albumDock, selecting]);
  const [morphing, setMorphing] = React.useState(false);
  React.useEffect(() => {
    const changed = previousSelection.current !== selecting;
    previousSelection.current = selecting;
    if (variant !== 'adaptive' || !changed || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setMorphing(false); return undefined;
    }
    setMorphing(true);
    const timer = setTimeout(() => setMorphing(false), 640);
    return () => clearTimeout(timer);
  }, [variant, selecting]);
  if (selecting && selectionContent) return inactive ? null : selectionContent;
  if (renderFunctions || workspace) return <GlassAlbumActionBar {...{
    label, inactive, reader, workspace, onSelect, selectButton, functionsOpen, functionsRef, renderFunctions, onFunctionsOpenChange,
    primaryProps, primaryLabel, primaryHint, primaryDisabled, dragActive, selecting, selectedCount, selectionActions,
  }} />;
  const outline = adaptiveOutline(expanded);
  return createPortal(<nav data-glass={reader ? 'readable' : undefined} className={reader ? 'album-reader-bar' : `detail-bottom-nav${variant === 'notched' ? ' detail-bottom-nav--notched' : ''}${adaptive ? ' detail-bottom-nav--adaptive' : ''}${expanded ? ' is-expanded' : ''}${morphing ? ' is-morphing' : ''}${adaptive && selecting ? ' is-selecting' : ''}${dragActive ? ' is-drag-active' : ''}`}
    aria-label={label} inert={inactive} aria-hidden={inactive || undefined}
    style={{ visibility: inactive ? 'hidden' : undefined, '--album-dock-mask': variant === 'notched' ? notchMask : undefined,
      '--album-dock-clip': adaptive ? `url(#${clipId})` : undefined, '--album-dock-outline': adaptive ? `path('${outline}')` : undefined }}>
    {adaptive && <>
      <svg className="album-dock-defs" aria-hidden="true"><defs><clipPath id={clipId} clipPathUnits="objectBoundingBox"><path className="album-dock-outline" d={outline} /></clipPath></defs></svg>
      <span className="album-dock-morph-surface" aria-hidden="true">
        <svg className="album-dock-shadow" viewBox="0 0 1 1" preserveAspectRatio="none"><path className="album-dock-outline" d={outline} vectorEffect="non-scaling-stroke" /></svg>
        <svg className="album-dock-rim" viewBox="0 0 1 1" preserveAspectRatio="none"><path className="album-dock-outline" d={outline} vectorEffect="non-scaling-stroke" /><path className="album-dock-outline album-dock-glint" d={outline} vectorEffect="non-scaling-stroke" /></svg>
      </span>
    </>}
    {variant === 'notched' && <span className="detail-bottom-nav-surface" aria-hidden="true">
      <svg viewBox="0 0 340 60" preserveAspectRatio="none"><path d={notchPath} vectorEffect="non-scaling-stroke" /></svg>
    </span>}
    <button type="button" ref={selectButton} className={`detail-bottom-nav-item detail-bottom-nav-item--select${selecting ? ' is-active' : ''}`}
      onClick={onSelect} aria-pressed={Boolean(selecting)} aria-label={adaptive && selecting ? `完成选择${selectedCount ? `，已选 ${selectedCount} 项` : ''}` : undefined}>
      <span className="detail-bottom-nav-icon detail-bottom-nav-icon--select" aria-hidden="true">{selecting ? '\u2713' : ''}</span>
      <span>{selecting ? (adaptive ? '完成' : (selectedCount ? `已选 ${selectedCount}` : '完成')) : '选择'}</span>
      {adaptive && selecting && selectedCount > 0 && <span className="album-dock-count">{selectedCount}</span>}
    </button>
    {!reader && <button {...primaryProps} type="button" disabled={primaryDisabled} aria-label={primaryLabel}
      data-glass={adaptive ? 'floating' : undefined}
      title={primaryProps.title || primaryLabel}
      className={`detail-bottom-upload${primaryDisabled ? ' is-disabled' : ''}${dragActive ? ' is-drag-active' : ''}${hovered ? ' is-hovered' : ''}`}>
      <IconPlus /><span className="detail-bottom-upload-hint">{primaryHint}</span>
    </button>}
    {adaptive ? <button type="button" className="detail-bottom-nav-item detail-bottom-nav-item--delete"
      onClick={onDelete} disabled={!selecting || !selectedCount || deleteDisabled || !onDelete}
      tabIndex={selecting ? undefined : -1} aria-hidden={!selecting || undefined} aria-label="删除所选内容"
      title={selectedCount ? '删除所选内容' : '请先选择内容'}>
      <span className="detail-bottom-nav-icon" aria-hidden="true"><IconTrash /></span><span>删除</span>
    </button> : <button type="button" className={`detail-bottom-nav-item detail-bottom-nav-item--actions${functionsOpen ? ' is-active' : ''}`}
      ref={functionsRef} onClick={onFunctions} aria-expanded={Boolean(functionsOpen)} aria-label="打开功能">
      <span className="detail-bottom-nav-icon" aria-hidden="true"><IconMoreStroked /></span><span>功能</span>
    </button>}
    {albumDock && adaptive && <button type="button" className={`detail-bottom-nav-item detail-bottom-nav-item--functions${functionsOpen ? ' is-active' : ''}`}
      ref={functionsRef} onClick={onFunctions} aria-expanded={Boolean(functionsOpen)} aria-label="打开功能"
      tabIndex={selecting ? -1 : undefined} aria-hidden={selecting || undefined} disabled={selecting}>
      <span className="detail-bottom-nav-icon" aria-hidden="true"><IconMoreStroked /></span><span>功能</span>
    </button>}
  </nav>, document.body);
}

function GlassAlbumActionBar({ label, inactive, reader, workspace, onSelect, selectButton, functionsOpen, functionsRef,
  renderFunctions, onFunctionsOpenChange, primaryProps, primaryLabel, primaryHint, primaryDisabled, dragActive,
  selecting, selectedCount, selectionActions = [] }) {
  const [dock, setDock] = React.useState(null);
  const main = <GlassButtonGroup aria-label={selecting ? '所选内容操作' : '主要操作'} size="lg"
    className={workspace ? "album-action-bar__toolbar album-action-bar__main" : "album-action-bar__main"} tempo="quick">
    <GlassButtonGroupItem asChild ref={selectButton} className="album-action-bar__select">
      <button type="button" aria-label={selecting ? `完成选择${selectedCount ? `，已选 ${selectedCount} 项` : ''}` : '选择'}
        aria-pressed={Boolean(selecting)} onClick={onSelect}>
        {selecting ? <Check aria-hidden="true" /> : workspace ? <Scan aria-hidden="true" />
          : <span className="detail-bottom-nav-icon detail-bottom-nav-icon--select" aria-hidden="true" />}
        <span>{selecting ? '完成' : '选择'}</span>
        {selecting && selectedCount > 0 && <span className="album-action-bar__selection-count" aria-hidden="true">
          {selectedCount > 99 ? '99+' : selectedCount}
        </span>}
      </button>
    </GlassButtonGroupItem>
    {!reader && !selecting && <GlassButtonGroupItem {...primaryProps} aria-label={primaryLabel} disabled={primaryDisabled}
      className="album-action-bar__primary" data-drag-active={dragActive || undefined}>
      <IconPlus aria-hidden="true" />{!workspace && <span>{primaryHint}</span>}
    </GlassButtonGroupItem>}
    {selecting && selectionActions.map(({ key, label: actionLabel, compactLabel, ariaLabel, icon, onClick, disabled, danger }) => (
      <GlassButtonGroupItem key={key} asChild
        className={`album-action-bar__selection-action${icon ? ' has-icon' : ''}${danger ? ' is-danger' : ''}`}>
        <button type="button" aria-label={ariaLabel || actionLabel} title={ariaLabel || actionLabel}
          onClick={onClick} disabled={disabled}>
          {icon}
          <span className={compactLabel ? 'album-action-bar__selection-label has-compact-label' : 'album-action-bar__selection-label'}>{actionLabel}</span>
          {compactLabel && <span className="album-action-bar__compact-label" aria-hidden="true">{compactLabel}</span>}
        </button>
      </GlassButtonGroupItem>
    ))}
  </GlassButtonGroup>;
  return createPortal(
    <nav ref={setDock} className={workspace ? 'album-action-bar album-action-bar--workspace' : 'album-action-bar'}
      data-contextual-selection={selecting || undefined} aria-label={label} inert={inactive} aria-hidden={inactive || undefined}>
      {workspace ? main : <GlassButtonGroup className="album-action-bar__toolbar" aria-label="相册底部按钮" tempo="quick">
        {main}
        {/* Grow keeps the press light at the dock as the glass opens over the photos. */}
        {renderFunctions && <GlassPopover opening="grow" tempo="quick" modal="trap-focus" open={Boolean(functionsOpen && !inactive)}
          onOpenChange={onFunctionsOpenChange} softwarePanelPixelRatio={0}>
          <GlassButtonGroup aria-label="其他操作" size="lg" className="album-action-bar__functions">
            <GlassPopoverTrigger asChild>
              <GlassButtonGroupItem ref={functionsRef} aria-label="打开功能" title="相册操作">
                <IconMoreStroked aria-hidden="true" /><span>功能</span>
              </GlassButtonGroupItem>
            </GlassPopoverTrigger>
          </GlassButtonGroup>
          {dock && renderFunctions(dock)}
        </GlassPopover>}
      </GlassButtonGroup>}
    </nav>,
    document.body,
  );
}
