import React from 'react';
import { getToken, subscribeSessionChange } from '../services/sessionToken';
import { listVideoPublications, saveVideoPublication } from '../services/videoPublications';
import { mergePublicationVersions } from '../utils/videoPublicationDraft.mjs';
import { videoPublicationPlatforms } from '../utils/videoPublication.mjs';
import { pendingPublicationWrites, publicationCheckpoint as checkpoint, trackPublicationClose } from '../utils/videoPublicationReceipt.mjs';
import { cloudPublicationDraft } from './videoPublicationPayload';

const platforms = Object.keys(videoPublicationPlatforms);
const debounceMs = 700;
const draftLimit = 256 * 1024;
const comparable = draft => JSON.stringify(cloudPublicationDraft(draft));
const receiptsByClose = new WeakMap();

function validItem(item, platform) {
  return item?.platform === platform && Number.isSafeInteger(item.revision) && item.revision > 0 && cloudPublicationDraft(item.draft);
}

function publicationSync({ projectId, headers, storageKey, getLocal, adopt, emit, token }) {
  const slots = Object.fromEntries(platforms.map(platform => [platform, {
    remote: null, base: checkpoint(storageKey, platform), writes: 0,
  }]));
  let readRequest, loaded = false, suspended = false, closed = false, closing = false;
  let unsubscribe, releaseClosing, closeReceipts;
  const currentSession = () => !suspended && getToken() === token;
  function status(platform, phase) {
    const slot = slots[platform];
    slot.phase = phase;
    if (!closed) emit(platform, { phase, item: slot.remote });
  }
  function acknowledge(platform, item, head) {
    const base = { revision: item.revision, head };
    slots[platform].base = base;
    checkpoint(storageKey, platform, base);
    if (closeReceipts) closeReceipts[platform] = base;
  }
  const stopTimers = () => platforms.forEach(platform => clearTimeout(slots[platform].timer));
  function stop() {
    suspended = true;
    stopTimers();
    readRequest?.abort();
    platforms.forEach(platform => slots[platform].request?.abort());
    unsubscribe?.();
    releaseClosing?.();
  }
  unsubscribe = subscribeSessionChange(() => {
    if (getToken() === token) return;
    stop();
    platforms.forEach(platform => status(platform, 'unavailable'));
  });

  function reconcile(platform) {
    const slot = slots[platform];
    if (!loaded || slot.request || !currentSession()) return;
    const local = getLocal(platform);
    const remote = slot.remote;
    const base = slot.base;
    if (local.blocked) return status(platform, 'local-conflict');
    if (remote && comparable(local.draft) === comparable(remote.draft)) {
      acknowledge(platform, remote, local.head);
      return status(platform, 'synced');
    }
    if (remote && (!local.head || (local.head === base?.head && remote.revision > base.revision))) {
      if (closed || closing) return;
      const head = adopt(platform, remote.draft);
      if (!head) return status(platform, 'local-conflict');
      acknowledge(platform, remote, head);
      return status(platform, 'synced');
    }
    if ((remote && remote.revision !== base?.revision) || (!remote && base?.revision > 0)) {
      slot.conflictHead = local.head;
      return status(platform, 'conflict');
    }
    return status(platform, local.head ? 'pending' : 'empty');
  }

  function finishClosed() {
    if (closed && platforms.every(platform => !slots[platform].request && !slots[platform].queued)) stop();
  }

  function schedule(platform) {
    const slot = slots[platform];
    clearTimeout(slot.timer);
    if (closing) void send(platform);
    else slot.timer = setTimeout(() => { void send(platform); }, debounceMs);
  }

  async function send(platform) {
    const slot = slots[platform];
    if (!loaded || !currentSession() || slot.request || !slot.queued) return;
    const queued = slot.queued;
    const local = getLocal(platform);
    const remoteRevision = slot.remote?.revision ?? 0;
    const base = slot.base;
    if (local.blocked || local.head !== queued.head ||
      ((remoteRevision || base?.revision) && queued.expected !== remoteRevision && base?.revision !== remoteRevision)) {
      slot.queued = null;
      reconcile(platform);
      finishClosed();
      return;
    }
    const draft = cloudPublicationDraft(local.draft);
    if (!draft || new TextEncoder().encode(JSON.stringify(draft)).byteLength > draftLimit) {
      slot.queued = null;
      status(platform, 'too-large');
      finishClosed();
      return;
    }
    const controller = new AbortController();
    slot.request = controller;
    slot.writes++;
    status(platform, 'saving');
    let failed = false;
    try {
      const { item } = await saveVideoPublication(projectId, platform, { expectedRevision: remoteRevision, draft },
        headers, { signal: controller.signal });
      if (!currentSession()) return;
      if (!validItem(item, platform) || comparable(item.draft) !== comparable(draft)) throw Error('Invalid publication receipt');
      slot.remote = item;
      acknowledge(platform, item, queued.head);
    } catch (error) {
      failed = true;
      if (!currentSession()) return;
      slot.queued = null;
      if (error.status === 409 && error.details?.error === 'VIDEO_PUBLICATION_CHANGED' &&
        (error.details.item === null || validItem(error.details.item, platform))) {
        slot.remote = error.details.item;
        if (slot.remote && comparable(slot.remote.draft) === comparable(draft)) {
          acknowledge(platform, slot.remote, queued.head);
          failed = false;
        } else {
          slot.conflictHead = getLocal(platform).head;
          status(platform, 'conflict');
        }
      } else status(platform, error.status === 413 ? 'too-large' : 'unavailable');
    } finally {
      slot.request = null;
      if (slot.queued === queued) slot.queued = null;
      if (currentSession() && !failed) {
        reconcile(platform);
        if (slot.queued) schedule(platform);
      }
      finishClosed();
    }
  }

  async function load(retryPlatform) {
    if (!currentSession() || closed || readRequest) return;
    const controller = new AbortController();
    readRequest = controller;
    const writesAtStart = platforms.map(platform => slots[platform].writes);
    platforms.forEach(platform => {
      if (!slots[platform].request && (!loaded || platform === retryPlatform)) status(platform, 'loading');
    });
    try {
      // A panel reopened in this tab should read after its earlier close-time PUTs.
      const preceding = pendingPublicationWrites(storageKey);
      if (preceding && !closing) {
        await preceding;
        if (!currentSession() || closed) return;
        // Checkpoints are shared across tabs. Only follow this close's exact acknowledgements.
        for (const [platform, receipt] of Object.entries(receiptsByClose.get(preceding) ?? {})) {
          const confirmed = checkpoint(storageKey, platform);
          if (confirmed && confirmed.head === receipt.head && confirmed.revision === receipt.revision) {
            slots[platform].base = confirmed;
          }
        }
      }
      const { items } = await listVideoPublications(projectId, headers, { signal: controller.signal });
      if (!currentSession() || closed) return;
      if (!Array.isArray(items) || items.some(item => !platforms.includes(item?.platform) || !validItem(item, item.platform)) ||
        new Set(items.map(item => item.platform)).size !== items.length) throw Error('Invalid publication list');
      loaded = true;
      for (const [index, platform] of platforms.entries()) {
        const slot = slots[platform];
        if (slot.request || slot.writes !== writesAtStart[index]) continue;
        slot.remote = items.find(item => item.platform === platform) ?? null;
        reconcile(platform);
        if (slot.phase === 'pending' && (slot.queued || retryPlatform === platform)) {
          slot.queued = { head: getLocal(platform).head };
          schedule(platform);
        } else slot.queued = null;
      }
    } catch {
      if (currentSession() && !closed) {
        platforms.forEach((platform, index) => {
          const slot = slots[platform];
          if (!slot.request && slot.writes === writesAtStart[index] && (!loaded || platform === retryPlatform)) status(platform, 'unavailable');
        });
      }
    } finally { readRequest = null; }
  }

  return {
    load,
    queue(platform, head) {
      if (!currentSession()) return;
      const slot = slots[platform];
      slot.queued = { head };
      if (!loaded) return;
      if (!slot.request) reconcile(platform);
      if (slot.request || slot.phase === 'pending') schedule(platform);
      else slot.queued = null;
    },
    retry(platform) {
      if (!slots[platform].request) void load(platform);
    },
    choose(platform, side) {
      const slot = slots[platform];
      const local = getLocal(platform);
      if (slot.phase !== 'conflict' || !currentSession()) return;
      if (local.blocked || local.head !== slot.conflictHead) { reconcile(platform); return; }
      const cloud = slot.remote?.draft;
      const chosen = side === 'remote' ? cloud : local.draft;
      if (!chosen) return;
      const other = side === 'remote' ? local.draft : cloud;
      const combined = other ? mergePublicationVersions(chosen, [other]) : chosen;
      const head = adopt(platform, combined);
      if (!head) return status(platform, 'local-conflict');
      slot.queued = { head, expected: slot.remote?.revision ?? 0 };
      void send(platform);
    },
    flush() {
      if (closing) return;
      closing = true;
      if (loaded && platforms.some(platform => slots[platform].request || slots[platform].queued)) {
        releaseClosing = trackPublicationClose(storageKey);
        closeReceipts = {};
        receiptsByClose.set(pendingPublicationWrites(storageKey), closeReceipts);
      }
      for (const platform of platforms) {
        clearTimeout(slots[platform].timer);
        if (loaded) void send(platform);
      }
    },
    dispose() {
      closed = true;
      readRequest?.abort();
      if (!closing || !loaded) stop();
      else finishClosed();
    },
  };
}

export default function useVideoPublicationSync({ projectId, scopeHeaders, workspaceId, storageKey, getLocal, adopt }) {
  const [states, setStates] = React.useState({});
  const sync = React.useRef(null);
  const callbacks = React.useRef({ getLocal, adopt, storageKey });
  callbacks.current = { getLocal, adopt, storageKey };
  const unit = scopeHeaders?.['x-mamage-unit-id'];
  const expectedUnit = workspaceId === undefined ? null : String(workspaceId || 'legacy');
  React.useEffect(() => {
    setStates({});
    const token = getToken();
    if (!projectId || !storageKey || !unit || unit !== expectedUnit || !token) return;
    const engine = publicationSync({
      projectId, storageKey, token, headers: { 'x-mamage-unit-id': unit, Authorization: `Bearer ${token}` },
      getLocal: platform => callbacks.current.storageKey === storageKey ? callbacks.current.getLocal(platform) : { blocked: true },
      adopt: (platform, draft) => callbacks.current.storageKey === storageKey && callbacks.current.adopt(platform, draft),
      emit: (platform, state) => setStates(current => ({ ...current, [platform]: state })),
    });
    sync.current = engine;
    void engine.load();
    return () => { sync.current = null; engine.dispose(); };
  }, [projectId, storageKey, unit, expectedUnit]);
  return { states, sync };
}
