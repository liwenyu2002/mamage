import React from 'react';
import { getNavigation } from './utils/navigation';
import { createClientRequestId } from './utils/clientRequestId';
import { packNewsDraft, unpackNewsDraft } from './utils/newsDraftCodec';

function storedRevision(raw) {
  if (raw === null) return null;
  const revision = typeof raw === 'string' ? JSON.parse(raw)?.localDraftRevision : undefined;
  return typeof revision === 'string' && revision ? revision : undefined;
}

export function serializeNewsDraft(draft, key) {
  // Dispatch receipts without a key already contain the on-disk representation.
  const value = key ? packNewsDraft(draft, key) : draft;
  return JSON.stringify({ ...value, localDraftRevision: createClientRequestId() });
}

function sameDraftContent(previous, next) {
  const content = draft => JSON.stringify({ ...draft, savedAt: undefined, localDraftRevision: undefined });
  try { return content(previous) === content(next); }
  catch { return false; } // Let storeDraft report a serialization failure.
}

function sameFields(a, b, equal = Object.is) {
  if (!a || !b || Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key], key));
}

// The writer rebuilds the form and resets processed IDs after dispatch.
// All other immutable data, including photos and history, must still match by identity.
function sameReceipt(previous, next) {
  return sameFields(previous, next, (a, b, key) => {
    if (key === 'savedAt' || Object.is(a, b)) return true;
    if (key === 'formValues') return sameFields(a, b);
    return key === 'processedJobIds' && Array.isArray(a) && Array.isArray(b) && !a.length && !b.length;
  });
}

// The writer is keyed by user, workspace, channel and (for WeChat) article.
// Check the exact version read by this instance before every replacement.
export default function useNewsDraftStorage(key, onSaved, snapshotHandle) {
  const snapshot = React.useRef(null);
  const stored = React.useRef();
  const saved = React.useRef(null);
  const receiptPending = React.useRef(false);
  const baselinePending = React.useRef(false);
  const [failure, setFailure] = React.useState('');
  const [persisted, setPersisted] = React.useState(null);

  const readDraft = React.useCallback((initialDraft) => {
    // Another tab can edit or delete the article between recovery and writer mount.
    const recovery = initialDraft?.[Symbol.for('mamage.wechatRecovery')];
    const raw = recovery && recovery.key === key ? stored.current ?? recovery.raw : localStorage.getItem(key);
    if (raw === null || initialDraft) {
      stored.current = raw;
      baselinePending.current = !initialDraft;
      return { raw, draft: initialDraft || null };
    }
    // A malformed value must survive an attempted restore. Leave 'stored'
    // unset on parse failure so an empty mounted editor cannot overwrite it.
    const parsed = JSON.parse(raw);
    if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('Invalid draft');
    const draft = unpackNewsDraft(parsed, key);
    stored.current = raw;
    baselinePending.current = true;
    return { raw, draft };
  }, [key]);

  const storeDraft = React.useCallback((draft, fromFlush = false) => {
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
      // Dispatch writes the live snapshot immediately. Its subsequent autosave
      // must still check the stored revision before reusing that write.
      if (!(fromFlush && receiptPending.current && sameReceipt(saved.current, draft))) {
        const serialized = draft === undefined ? null : serializeNewsDraft(draft, key);
        if (serialized === null) localStorage.removeItem(key);
        else if (serialized !== stored.current) localStorage.setItem(key, serialized);
        stored.current = serialized;
      }
      receiptPending.current = Boolean(!fromFlush && draft === snapshot.current && draft?.batchId && draft.batchStatus === 'pending');
      saved.current = draft;
      setPersisted(draft ? true : null);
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
    try { return storeDraft(snapshot.current, true) !== false; } catch { return false; }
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
    if (first || applyingRestore) receiptPending.current = false;
    baselinePending.current = false;
    // A fresh editor may publish its defaults again with a new timestamp.
    // Compare only until the first edit, never while typing or clearing a saved draft.
    const pristine = stored.current === null && saved.current && snapshot.current === saved.current;
    snapshot.current = draft;
    if (!applyingRestore && (first || (pristine && sameDraftContent(saved.current, draft)))) {
      saved.current = draft;
      if (stored.current !== null) setPersisted(true);
      return;
    }
    if (key) setPersisted(false);
    const timer = setTimeout(flush, 350);
    return () => clearTimeout(timer);
  }, [flush, key]);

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
  return { snapshot, readDraft, publish, storeDraft, failure, flush, canRestoreDraft, persisted,
    savedRecord: () => ({ key, raw: stored.current }) };
}
