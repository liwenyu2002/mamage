import { getToken } from './sessionToken';
import { getMediaKind, getOriginalFilename, getPhotoId, parsePhotoId } from '../utils/photoMedia';
import { readPhotoTags } from '../utils/photoTags';
import { extractFaceNames } from '../utils/photoPeople';
// src/services/transferStore.js
// 中转站选择仓库：每桶最多 1000 张，跨页面、跨会话（localStorage）
// 上限须与服务端 PHOTO_ZIP_MAX_IDS 保持一致，否则存得下却打不了包（zip 接口返 413）

const LEGACY_KEY = 'photo-transfer-selection';
let accountKey = null;
let storageKey = null;
const MAX_COUNT = 1000;
export function canDragStationPhotos() {
  return typeof window !== 'undefined' && window.innerWidth > 900 && !window.matchMedia?.('(pointer: coarse)')?.matches;
}

let selection = [];

let lastStored;
let scopeVersion = 0;
let unsaved = new Map();
const unsavedByBucket = new Map();
const itemKey = item => String(item.id || item.url);

function load() {
  if (!storageKey) return false;
  // A failed read differs from an unchanged bucket: the cached selection may be stale.
  let raw;
  try { raw = localStorage.getItem(storageKey) ?? null; } catch { return null; }
  if (raw === lastStored) return false;
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return false;
    const current = new Map();
    for (const item of parsed) {
      const id = item && (getPhotoId(item) || item.id || item.url);
      if (id) current.set(String(id), { ...item, id });
    }
    for (const [key, item] of unsaved) {
      // Once another tab persisted the same edit, its later undo must also win.
      if (current.has(key) === (item !== null)) unsaved.delete(key);
      else if (item === null) current.delete(key);
    }
    for (const [key, item] of unsaved) {
      if (item && current.size < MAX_COUNT) current.set(key, item);
    }
    selection = [...current.values()];
    lastStored = raw;
    return true;
  } catch {
    return false;
  }
}

function persist() {
  if (!storageKey) return false;
  try {
    const raw = selection.length ? JSON.stringify(selection) : null;
    if (raw) localStorage.setItem(storageKey, raw);
    else localStorage.removeItem(storageKey);
    lastStored = raw;
    unsaved.clear();
    return true;
  } catch {
    return false;
  }
}

// An exclusive IndexedDB transaction also works on plain HTTP intranet origins.
// It coordinates the existing localStorage key without storing a second copy of the photos.
async function withStationWriteLock(key, apply) {
  if (!key || typeof window === 'undefined') return Promise.resolve(apply());
  let entered = false;
  try {
    if (window.navigator?.locks) return await window.navigator.locks.request(key, () => {
      entered = true;
      return apply();
    });
  } catch (error) {
    if (entered) throw error;
  }
  return new Promise((resolve, reject) => {
    let started = false;
    const run = () => {
      if (started) return;
      started = true;
      try { resolve(apply()); } catch (error) { reject(error); }
    };
    try {
      if (!window.indexedDB) { run(); return; }
      const opening = window.indexedDB.open('mamage-station-locks', 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore('writers');
      opening.onerror = opening.onblocked = run;
      opening.onsuccess = () => {
        const db = opening.result;
        try {
          const tx = db.transaction('writers', 'readwrite');
          tx.onabort = run;
          tx.objectStore('writers').get(key).onsuccess = run;
        } catch { run(); }
        finally { db.close(); }
      };
    } catch { run(); }
  });
}

function changeSelection(change) {
  if (!storageKey) return null;
  const version = scopeVersion, token = getToken();
  return withStationWriteLock(storageKey, () => {
    if (version !== scopeVersion || token !== getToken()) return null;
    const refreshed = load();
    const result = change();
    const changed = unsaved.size > 0;
    const saved = !changed || (refreshed !== null && persist());
    if (changed || refreshed) notify();
    return { result, saved };
  });
}

const listeners = [];

function notify() {
  const snapshot = selection.slice();
  listeners.forEach(fn => {
    try {
      fn(snapshot);
    } catch (e) {
      console.warn('[transferStore] listener error', e);
    }
  });
}

function subscribe(fn) {
  if (typeof fn === 'function') {
    listeners.push(fn);
    fn(selection.slice());
  }
  return () => {
    const idx = listeners.indexOf(fn);
    if (idx >= 0) listeners.splice(idx, 1);
  };
}

function getAll() {
  return selection.slice();
}

function getCount() {
  return selection.length;
}

function normalizeItem(photo) {
  if (!photo || typeof photo !== 'object') return null;
  const url = photo.url || photo.originalSrc || photo.fullUrl || photo.cosUrl || photo.src || photo.original || null;
  const id = getPhotoId(photo) || photo.id || url;
  if (!id) return null;
  const faceNames = extractFaceNames(photo);
  return {
    id, url, thumbSrc: photo.thumbSrc || photo.thumb || photo.thumbUrl || url,
    originalFilename: getOriginalFilename(photo),
    description: photo.description ?? photo.caption ?? '', title: photo.title || '',
    altText: photo.altText ?? photo.alt,
    tags: readPhotoTags(photo.tags ?? photo.tagList),
    projectId: photo.projectId || photo.project_id || null,
    projectTitle: photo.projectTitle || photo.source || '',
    eventDate: photo.eventDate || null,
    photographerId: photo.photographerId || photo.photographer_id || null,
    photographerName: photo.photographerName || photo.photographer_name || '',
    faceNames, personNames: faceNames,
    mediaType: getMediaKind(photo),
    mimeType: photo.mimeType || photo.mime_type || photo.contentType || photo.content_type || '',
  };
}

export async function addMany(photos) {
  const changes = await changeSelection(() => {
    const counts = { added: 0, duplicates: 0, full: 0, invalid: 0 };
    const keys = new Set(selection.map(itemKey));
    for (const photo of photos) {
      const item = normalizeItem(photo);
      if (!item) { counts.invalid++; continue; }
      const key = itemKey(item);
      if (keys.has(key)) { counts.duplicates++; continue; }
      if (selection.length >= MAX_COUNT) { counts.full++; continue; }
      keys.add(key);
      selection.push(item);
      unsaved.set(key, item);
      counts.added++;
    }
    return counts;
  });
  if (!changes) return null;
  return changes.saved ? changes.result : { ...changes.result, memoryOnly: true };
}

async function clear(ids = getAll().map(itemKey)) {
  const keys = new Set(ids.map(String));
  const changes = await changeSelection(() => {
    selection = selection.filter(item => {
      const key = itemKey(item);
      if (!keys.has(key)) return true;
      unsaved.set(key, null);
      return false;
    });
  });
  return changes?.saved ?? null;
}

function removeById(idOrUrl) {
  return clear([idOrUrl]);
}

// Entries from the old shared key have no verified owner.
try { localStorage.removeItem(LEGACY_KEY); } catch { /* Storage can be disabled. */ }

function stationStorageKey(previousKey, scope) {
  // An omitted scope is the original account-wide API. A pending scope must stay empty.
  if (!previousKey || scope === undefined) return previousKey;
  if (scope?.unitId === undefined) return null;
  const { organizationId, unitId } = scope;
  const organization = organizationId == null ? 'unknown' : parsePhotoId(organizationId);
  const unit = unitId === null ? 'legacy' : parsePhotoId(unitId);
  return organization && unit ? `${previousKey}:${organization}:${unit}` : null;
}

export function setStationUser(userId, scope) {
  const id = parsePhotoId(userId);
  const nextAccount = id ? `${LEGACY_KEY}:${id}` : null;
  const key = stationStorageKey(nextAccount, scope);
  if (accountKey === nextAccount && storageKey === key) return;
  scopeVersion++;
  // Failed writes stay in their bucket for this tab, and never follow a different account.
  if (accountKey !== nextAccount) unsavedByBucket.clear();
  else if (storageKey && unsaved.size) unsavedByBucket.set(storageKey, unsaved);
  accountKey = nextAccount;
  storageKey = key;
  lastStored = undefined;
  unsaved = unsavedByBucket.get(key) || new Map();
  unsavedByBucket.delete(key);
  selection = [...unsaved.values()].filter(Boolean);
  load();
  notify();
}

export function getStationScopeKey() {
  return storageKey;
}

export function getPreviousSelectionIds() {
  if (!storageKey) return [];
  try {
    const previous = JSON.parse(localStorage.getItem(accountKey) ?? '[]');
    return Array.isArray(previous) ? [...new Set(previous.map(getPhotoId).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

export function signOutStation() {
  try {
    if (accountKey) {
      const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
      localStorage.removeItem(accountKey);
      for (const key of keys) {
        if (key?.startsWith(accountKey + ':')) localStorage.removeItem(key);
      }
    }
  } catch { /* Clear memory as well. */ }
  setStationUser(null);
}

if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (storageKey && (event.key === storageKey || event.key === null)) {
    if (load()) notify();
  }
});

export { getAll, getCount, clear, getMediaKind, removeById, subscribe, MAX_COUNT };
