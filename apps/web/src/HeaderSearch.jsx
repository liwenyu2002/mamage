import React from 'react';
import { Globe2, Folder, Images, Search } from 'lucide-react';
import { GlassLayer } from './components/liquid-glass/glass-layer';
import { isComposingKey } from './utils/keyboard';

export default function HeaderSearch({ groupRef, inputRef, submitRef, keyword, onChange, onClear, onSubmit,
  onOpen, onClose, holdFocus, mobile, active, collapsedAlbum, personal, localLabel, location, suggestion }) {
  const [scope, setScope] = React.useState('local');
  const [focused, setFocused] = React.useState(false);
  const panelId = React.useId();
  const selectGlobal = Boolean(localLabel && scope === 'global');
  const showScopes = Boolean(localLabel && focused && (!mobile || active) && !personal);
  const LocalIcon = collapsedAlbum ? Images : Folder;

  React.useEffect(() => { setScope('local'); }, [location, localLabel]);

  return <form className="mamage-nav-search-group mamage-header-glass" ref={groupRef}
    data-glass-host={personal ? undefined : ''} data-personal={personal} role={personal ? undefined : 'search'}
    onFocus={() => setFocused(true)}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) {
        setFocused(false);
        onClose();
      }
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || isComposingKey(event) || (!active && !showScopes)) return;
      event.preventDefault();
      event.stopPropagation();
      setFocused(false);
      onClose();
      if (mobile && collapsedAlbum) submitRef.current?.focus({ preventScroll: true });
      else if (mobile) inputRef.current?.blur();
      else inputRef.current?.focus({ preventScroll: true });
    }}
    onSubmit={event => {
      event.preventDefault();
      onSubmit(selectGlobal ? 'global' : 'local');
    }}>
    {personal ? <span className="mamage-personal-header-label">MaMage · 个人工具</span> : <GlassLayer swell={false} />}
    <div className="mamage-nav-search-field" data-has-keyword={Boolean(keyword)}>
      <input ref={inputRef} className="mamage-nav-search-input"
        aria-label={localLabel && !selectGlobal ? `${localLabel}内智能检索` : '用自然语言搜索项目、照片、人物或场景'}
        aria-controls={showScopes ? panelId : undefined}
        placeholder={mobile && !active ? collapsedAlbum ? '找图' : '搜索' : localLabel && !selectGlobal ? `在${localLabel}内搜索` : `试试：${suggestion}`}
        value={keyword} onFocus={() => { if (mobile) onOpen(); }} onChange={event => onChange(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && isComposingKey(event)) event.preventDefault(); }} />
      {keyword && <button type="button" className="mamage-search-clear" aria-label="清空搜索"
        onPointerDown={holdFocus} onClick={onClear}>×</button>}
      {(!collapsedAlbum || mobile) && <button type="submit" className="mamage-search-submit" ref={submitRef} aria-label="搜索"
        onPointerDown={holdFocus} onClick={event => {
          if (!collapsedAlbum || !mobile || active) return;
          event.preventDefault();
          onOpen(true);
        }}><Search size={18} aria-hidden="true" /></button>}
    </div>
    <button type="submit" className="mamage-action-button is-primary mamage-desktop-search-button">搜索</button>
    {showScopes && <div className="mamage-header-search-scopes" id={panelId} role="group" aria-label="搜索范围">
      <button type="button" aria-pressed={!selectGlobal} onClick={() => { setScope('local'); inputRef.current?.focus(); }}>
        <LocalIcon size={16} aria-hidden="true" />{localLabel}
      </button>
      <button type="button" aria-pressed={selectGlobal} onClick={() => { setScope('global'); inputRef.current?.focus(); }}>
        <Globe2 size={16} aria-hidden="true" />全局搜索
      </button>
    </div>}
  </form>;
}
