import React from 'react';
import { getNavigation } from './utils/navigation';
import { createClientRequestId } from './utils/clientRequestId';

function storedRevision(raw) {
  if (raw === null) return null;
  const revision = typeof raw === 'string' ? JSON.parse(raw)?.localDraftRevision : undefined;
  return typeof revision === 'string' && revision ? revision : undefined;
}

export function serializeNewsDraft(draft) {
  return JSON.stringify({ ...draft, localDraftRevision: createClientRequestId() });
}

function sameDraftContent(previous, next) {
  const content = draft => JSON.stringify({ ...draft, savedAt: undefined, localDraftRevision: undefined });
  try { return content(previous) === content(next); }
  catch { return false; } // Let storeDraft report a serialization failure.
}

// The writer is keyed by user, workspace, channel and (for WeChat) article.
// Check the exact version read by this instance before every replacement.
export default function useNewsDraftStorage(key, onSaved, snapshotHandle) {
  const snapshot = React.useRef(null);
  const stored = React.useRef();
  const saved = React.useRef(null);
  const baselinePending = React.useRef(false);
  const [failure, setFailure] = React.useState('');

  const readDraft = React.useCallback((initialDraft) => {
    const raw = localStorage.getItem(key);
    if (raw === null || initialDraft) {
      stored.current = raw;
      baselinePending.current = !initialDraft;
      return { raw, draft: initialDraft || null };
    }
    // A malformed value must survive an attempted restore. Leave 'stored'
    // unset on parse failure so an empty mounted editor cannot overwrite it.
    const draft = JSON.parse(raw);
    if (draft !== null && (typeof draft !== 'object' || Array.isArray(draft))) throw new Error('Invalid draft');
    stored.current = raw;
    baselinePending.current = true;
    return { raw, draft };
  }, [key]);

  const storeDraft = React.useCallback(draft => {
    if (!key) return;
    // A migration or explicit write before the first render must still be retried on failure.
    baselinePending.current = false;
    try {
      if (localStorage.getItem(key) !== stored.current) {
        setFailure('conflict');
        onSaved?.(false, 'conflict');
        return false;
      }
      if (draft && saved.current === draft) return true;
      const serialized = draft === undefined ? null : serializeNewsDraft(draft);
      if (serialized === null) localStorage.removeItem(key);
      else if (serialized !== stored.current) localStorage.setItem(key, serialized);
      saved.current = draft;
      stored.current = serialized;
      setFailure('');
      onSaved?.(true, undefined, draft);
      return true;
    } catch (error) {
      setFailure('storage');
      onSaved?.(false);
      throw error;
    }
  }, [key, onSaved]);

  const flush = React.useCallback(() => {
    if (!key || !snapshot.current || saved.current === snapshot.current) return true;
    try { return storeDraft(snapshot.current) !== false; } catch { return false; }
  }, [key, storeDraft]);

  React.useImperativeHandle(snapshotHandle, () => ({
    read: () => snapshot.current,
    flush,
    prepareRestore() {
      if (!key || !flush()) return null;
      try {
        const baseRaw = localStorage.getItem(key);
        return baseRaw === stored.current ? { baseRaw, baseRevision: storedRevision(baseRaw) } : null;
      } catch { return null; }
    },
  }), [key, flush]);

  const canRestoreDraft = React.useCallback(request => {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== stored.current) return false;
      if (Object.hasOwn(request, 'baseRaw')) return request.baseRaw === raw;
      return Object.hasOwn(request, 'baseRevision') && request.baseRevision === storedRevision(raw);
    } catch { return false; }
  }, [key]);

  const publish = React.useCallback((draft, applyingRestore = false) => {
    const first = baselinePending.current;
    baselinePending.current = false;
    // A fresh editor may publish its defaults again with a new timestamp.
    // Compare only until the first edit, never while typing or clearing a saved draft.
    const pristine = stored.current === null && saved.current && snapshot.current === saved.current;
    snapshot.current = draft;
    if (!applyingRestore && (first || (pristine && sameDraftContent(saved.current, draft)))) {
      saved.current = draft;
      return;
    }
    const timer = setTimeout(flush, 350);
    return () => clearTimeout(timer);
  }, [flush]);

  React.useLayoutEffect(() => {
    if (!key) return;
    const unblock = getNavigation().block(() => flush() ||
      window.confirm('本页修改尚未保存，建议先下载副本。仍要离开吗？'));
    const beforeUnload = event => {
      if (flush()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onHidden = () => { if (document.hidden) flush(); };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      unblock();
      flush();
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }, [key, flush]);
  return { snapshot, readDraft, publish, storeDraft, failure, flush, canRestoreDraft,
    savedRecord: () => ({ key, raw: stored.current }) };
}
