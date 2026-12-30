import React from 'react';
import { Check, Folder, Globe2, Images, Newspaper, X } from 'lucide-react';
import { GlassButton } from './components/liquid-glass/glass-button';
import { GlassLayer } from './components/liquid-glass/glass-layer';
import { IconSearch } from './ui/icons';

export default function HeaderSearch({ groupRef, inputRef, submitRef, keyword, onChange, onClear, onSearch, onReportSearch, scope, suggestion,
  mobile, active, revealOnSubmit, onActiveChange, personal, location, defaultScope = 'local', keepFocusOnClear }) {
  const [open, setOpen] = React.useState(false);
  const [preferredScope, setPreferredScope] = React.useState(defaultScope);
  const localScopeKey = scope?.key;
  const selected = localScopeKey ? preferredScope : 'global';
  // Erasing the draft leaves the submitted album filter active until it is cleared.
  const hasAlbumQuery = selected === 'local' && scope?.type === 'album' && Boolean(scope.query?.trim());
  const showClear = Boolean(keyword || hasAlbumQuery);
  const localLabel = scope?.type === 'album' ? '当前相册' : scope?.type === 'workspace' ? '当前小组' : '当前文件夹';
  const panelId = React.useId();
  const panelRef = React.useRef(null);
  const composing = React.useRef(false);
  const expanded = open && Boolean(localScopeKey || onReportSearch) && !personal;
  const label = selected === 'local' ? `${localLabel}内智能检索` : '用自然语言搜索项目、照片、人物或场景';
  const placeholder = mobile && !active ? '搜索' : selected === 'local' ? `在${localLabel}内搜索` : `试试：${suggestion}`;

  React.useEffect(() => setOpen(false), [location]);
  // A lazy workspace can attach while the user is typing. Apply its default
  // before the next key event can submit with a stale local scope.
  React.useLayoutEffect(() => setPreferredScope(defaultScope), [localScopeKey, defaultScope]);
  React.useEffect(() => { if (mobile && !active) setOpen(false); }, [mobile, active]);

  function activate() {
    onActiveChange(true);
    setOpen(true);
  }

  function close() {
    setOpen(false);
    onActiveChange(false);
  }

  function submit(target = selected) {
    setPreferredScope(target);
    const suggestionVisible = selected === 'global' && (!mobile || active) && Boolean(suggestion);
    const canSubmitSuggestion = target === 'global' && suggestionVisible;
    const canClearAlbum = target === 'local' && hasAlbumQuery;
    if (revealOnSubmit || (!keyword.trim() && !canSubmitSuggestion && !canClearAlbum)) {
      onActiveChange(true, true);
      setOpen(true);
      return;
    }
    if (target === 'local' && keepFocusOnClear) {
      inputRef.current?.focus({ preventScroll: true });
      setOpen(false);
    } else {
      close();
      if (mobile) inputRef.current?.blur();
    }
    onSearch(target);
  }

  function handleKeyDown(event) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && (expanded || mobile && active)) {
      event.preventDefault();
      event.stopPropagation();
      if (mobile) {
        document.activeElement?.blur();
        if (scope?.type === 'album') submitRef.current?.focus({ preventScroll: true });
      } else inputRef.current?.focus();
      close();
    } else if (expanded && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      const buttons = [...panelRef.current.querySelectorAll('button')];
      const index = buttons.indexOf(event.target);
      if (event.target === inputRef.current || index >= 0) {
        event.preventDefault();
        if (index < 0) buttons.find(button => button.getAttribute('aria-pressed') === 'true')?.focus();
        else buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
      }
    }
  }

  const choices = [{ value: 'global', label: '全局搜索', icon: Globe2 }];
  if (localScopeKey) choices.push({ value: 'local', label: localLabel, icon: scope?.type === 'album' ? Images : Folder });

  return <form ref={groupRef} className="mamage-nav-search-group mamage-header-glass" role={personal ? undefined : 'search'}
    data-personal={personal} data-glass-host={personal ? undefined : ''} data-scope-open={expanded}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
    onKeyDown={handleKeyDown} onSubmit={event => { event.preventDefault(); if (!composing.current) submit(); }}>
    {personal ? <span className="mamage-personal-header-label">MaMage · 个人工具</span> : <GlassLayer material="clear" swell={false} />}
    <div className="mamage-nav-search-field" data-has-keyword={showClear}>
      <input ref={inputRef} className="mamage-nav-search-input" aria-label={label} autoComplete="off"
        aria-controls={expanded ? panelId : undefined} placeholder={placeholder} value={keyword}
        onFocus={activate} onClick={activate} onChange={event => { onChange(event.target.value); activate(); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }} />
      {expanded && <div className="mamage-search-scopes" id={panelId} ref={panelRef} role="group" aria-label="搜索范围">
        {choices.map(({ value, label: title, icon: Icon }) => <button key={value} type="button"
          aria-label={title} aria-pressed={selected === value} onPointerDown={event => {
            if (event.button === 0) event.preventDefault();
          }} onClick={() => submit(value)}>
          <Icon aria-hidden="true" />
          <span className="mamage-search-scope-copy"><strong>{title}</strong>
            {value === 'local' && scope.name && <small title={scope.name}>{scope.name}</small>}
          </span>
          {selected === value && <Check className="mamage-search-scope-check" aria-hidden="true" />}
        </button>)}
        {onReportSearch && <button type="button" aria-label="按报道找相册" aria-haspopup="dialog"
          onPointerDown={event => { if (event.button === 0) event.preventDefault(); }}
          onClick={() => {
            close();
            if (mobile) inputRef.current?.blur();
            onReportSearch(keyword.trim());
          }}>
          <Newspaper aria-hidden="true" />
          <span className="mamage-search-scope-copy"><strong>按报道找相册</strong><small>报道标题、正文、要点或链接</small></span>
        </button>}
      </div>}
      {showClear && <button type="button" className="mamage-search-clear" aria-label="清空搜索"
        onPointerDown={event => { if (keepFocusOnClear && document.activeElement === inputRef.current) event.preventDefault(); }}
        onClick={() => {
          if (keepFocusOnClear) {
            inputRef.current?.focus({ preventScroll: true });
            setOpen(false);
          } else {
            if (mobile) document.activeElement?.blur();
            close();
          }
          onClear();
        }}><X size={15} aria-hidden="true" /></button>}
      <button ref={submitRef} type="submit" className="mamage-search-submit" aria-label="搜索"><IconSearch aria-hidden="true" /></button>
    </div>
    <GlassButton type="submit" material="tinted" size="sm" pull={false}
      className="mamage-desktop-search-button bg-neutral-900 text-white">搜索</GlassButton>
  </form>;
}
