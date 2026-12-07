import React from 'react';
import { GlassLayer } from '../components/liquid-glass/glass-layer';
import { IconClose, IconSearch, IconSparkleAI } from '../ui/icons';

export default function FolderSearchForm({ folder, draft, onDraft, onSearch, columns = false }) {
  return <form className={columns ? 'acp-column-search' : 'acp-search'} role="search" data-glass-host=""
    onSubmit={event => { event.preventDefault(); onSearch(draft); }}>
    <GlassLayer tint={0.24} swell={false} />
    {!columns && <IconSparkleAI />}
    <input aria-label={folder ? '文件夹内智能检索' : '小组空间智能检索'}
      placeholder={folder ? `在「${folder.name}」内搜索` : '搜索照片、人物、场景'} value={draft}
      onChange={event => { const text = event.target.value; if (text) onDraft(text); else onSearch(''); }} />
    {draft && <button className="acp-icon" type="button" aria-label="清空搜索" title="清空搜索"
      onClick={() => onSearch('')}><IconClose /></button>}
    <button className="acp-icon" type="submit" aria-label="搜索" title="搜索"><IconSearch /></button>
  </form>;
}
