import { isComposingKey } from './utils/keyboard';
import React from 'react';
import { Toast } from './ui';
import { IconClose, IconPlus } from './ui/icons';
import { appendTagDraft } from './utils/photoTags';

export default function TagEditor({ id, tags, onChange, draft, onDraftChange, disabled = false, album = false }) {
  const limit = album ? 20 : Infinity;
  const removeLabel = album ? '删除标签' : '移除标签';

  function commit() {
    if (!draft || disabled) return;
    const next = appendTagDraft(tags, draft);
    if (next.length > tags.length) {
      if (next.length > limit) Toast.warning(`最多添加 ${limit} 个标签`);
      if (tags.length < limit) onChange(next.slice(0, limit));
    }
    onDraftChange('');
  }

  return <div className={album ? 'album-tag-editor' : 'viewer-edit-tags'} onBlur={event => {
    if (album && !event.currentTarget.contains(event.relatedTarget)) commit();
  }}>
    {tags.map((tag, index) => <span className={album ? 'album-tag' : 'viewer-edit-tag'} key={`${tag}-${index}`}>
      <span>{tag}</span>
      <button type="button" className={album ? undefined : 'viewer-edit-tag-remove'} disabled={disabled}
        onClick={() => onChange(tags.filter(item => item !== tag))} aria-label={`${removeLabel} ${tag}`} title={`${removeLabel} ${tag}`}>
        <IconClose />
      </button>
    </span>)}
    <input id={id} className={album ? undefined : 'viewer-edit-tag-input'} value={draft}
      disabled={disabled || tags.length >= limit} onChange={event => onDraftChange(event.target.value)}
      onKeyDown={event => {
        if (isComposingKey(event)) return;
        if (['Enter', ',', '，', ';', '；'].includes(event.key)) {
          event.preventDefault();
          commit();
        }
      }} placeholder={album ? (tags.length ? '继续添加标签' : '输入标签后按回车') : '添加标签'} />
    {album && draft.trim() && <button type="button" className="album-tag-add" onClick={commit}
      disabled={disabled} aria-label="添加标签" title="添加标签"><IconPlus /></button>}
  </div>;
}
