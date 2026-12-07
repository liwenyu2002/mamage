import React from 'react';
import { Tag } from './ui';
import { IconClose } from './ui/icons';
import { GlassPopoverClose, GlassPopoverContent, GlassPopoverTitle } from './components/liquid-glass/glass-popover';
import { GlassTabs } from './components/liquid-glass/glass-tabs';
import './AlbumFunctionsPopover.css';

export default function AlbumFunctionsPopover({ anchor, count, mediaFilter, mediaOptions, onMediaChange,
  ownerFilter, aiMarkings, actions, dates, description, tags, onClose }) {
  const content = <>
    <header className="album-functions-heading">
      <div>
        {anchor ? <GlassPopoverTitle>相册操作</GlassPopoverTitle> : <h2>相册操作</h2>}
        <p aria-live="polite">{count}</p>
      </div>
      {anchor
        ? <GlassPopoverClose variant="icon" className="detail-sheet-close" aria-label="关闭"><IconClose aria-hidden="true" /></GlassPopoverClose>
        : <button type="button" className="detail-sheet-close album-functions-close" aria-label="关闭" onClick={onClose}><IconClose aria-hidden="true" /></button>}
    </header>
    <GlassTabs className="album-functions-media" size="md" aria-label="媒体类型筛选"
      value={mediaFilter} onValueChange={onMediaChange} onReselect={onMediaChange}
      options={mediaOptions.map(({ key, label, count: total }) => ({
        value: key, 'aria-label': `${label} ${total}`,
        label: <>{label}<span className="album-functions-count">{total}</span></>,
      }))} />
    {ownerFilter && <label className="album-functions-toggle">
      只看我上传的 <span className="album-functions-count" aria-hidden="true">{ownerFilter.count}</span>
      <input type="checkbox" aria-label="只看我上传的" checked={ownerFilter.checked} onChange={ownerFilter.onChange} />
    </label>}
    <div className="album-functions-grid">
      {actions.map(({ key, label, ariaLabel, icon, onClick, note, pressed }) => {
        const Action = anchor ? GlassPopoverClose : 'button';
        return <Action type="button" key={key} className="album-functions-action" aria-label={ariaLabel || label}
          aria-pressed={pressed} onClick={onClick}>
          <span className="album-functions-action-icon" aria-hidden="true">{icon}</span>
          <span className="album-functions-action-copy">{label}{note && <small>{note}</small>}</span>
        </Action>;
      })}
    </div>
    <label className="album-functions-toggle">
      显示 AI 选片标记 <input type="checkbox" checked={aiMarkings.checked} onChange={aiMarkings.onChange} />
    </label>
    {(dates.length > 0 || description || tags?.length > 0) && <div className="album-functions-info">
      {dates.length > 0 && <div className="album-functions-dates">{dates.map(text => <span key={text}>{text}</span>)}</div>}
      {description && <p>{description}</p>}
      {tags?.length > 0 && <div className="album-functions-dates">
        {tags.map((tag, index) => <Tag key={index} size="small" type="light" color="grey">{tag}</Tag>)}
      </div>}
    </div>}
  </>;

  if (!anchor) return <div className="album-functions-body">{content}</div>;
  return <GlassPopoverContent over="edge" side="top" sideOffset={10} align="center" anchor={anchor}
    initialFocus=".detail-sheet-close" aria-modal="true" className="album-functions-popover mamage-scrollable-glass-menu">
    {content}
  </GlassPopoverContent>;
}
