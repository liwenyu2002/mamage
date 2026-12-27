import { createClientRequestId } from '../utils/clientRequestId';
import { parseRecordId } from '../utils/recordId';
import { compositionName } from '../utils/wechatDraftState';
import { readErrorBody } from './httpError.mjs';
import { assertCurrentSession, getToken, sessionHeaders, tabWorkspaceHeaders } from './sessionToken';
import { getComposition, saveComposition } from './wechatCompositionService';
import { THEME_PRESETS } from '../wechat/themes';

const unavailable = () => new Error('本机无法保存备份请求编号，请检查浏览器存储后重试。');

// Use IndexedDB so a full draft localStorage cannot block saving a server backup.
// Serialize competing tabs and commit the request ID before sending the POST.
function changePendingBackup(key, change) {
  return new Promise((resolve, reject) => {
    if (!key) { reject(unavailable()); return; }
    let opening;
    try { opening = globalThis.indexedDB.open('mamage-wechat-backups', 1); }
    catch { reject(unavailable()); return; }
    let blocked = false;
    opening.onblocked = () => { blocked = true; reject(unavailable()); };
    opening.onerror = () => reject(unavailable());
    opening.onupgradeneeded = () => opening.result.createObjectStore('pending');
    opening.onsuccess = () => {
      const db = opening.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      let tx;
      try { tx = db.transaction('pending', 'readwrite', { durability: 'strict' }); }
      catch { db.close(); reject(unavailable()); return; }
      let value;
      tx.oncomplete = () => { db.close(); resolve(value); };
      tx.onabort = () => { db.close(); reject(unavailable()); };
      const store = tx.objectStore('pending');
      const reading = store.get(key);
      reading.onsuccess = () => {
        try {
          const next = change(reading.result);
          value = next || reading.result;
          if (next === null) store.delete(key);
          else if (next !== undefined) store.put(next, key);
        } catch { tx.abort(); }
      };
    };
  });
}

function canonicalJson(payload) {
  return JSON.stringify(payload, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export function layoutBackupFields(layout) {
  const sourceDocument = { ...layout.sourceDocument };
  delete sourceDocument.workspaceLayoutRevision;
  const themeKey = layout.themeKey || 'minimal';
  return {
    title: layout.title || '', digest: layout.digest || '', doc: layout.doc || [],
    blockConfig: layout.blockConfig ?? THEME_PRESETS[themeKey] ?? THEME_PRESETS.minimal, themeKey,
    meta: Object.fromEntries(Object.entries(layout.meta || {}).filter(([, value]) => value)),
    sourceDocument: Object.keys(sourceDocument).length ? sourceDocument : null,
  };
}

export async function verifyWechatLayout(id, headers, layout) {
  const stored = await getComposition(id, headers);
  if (canonicalJson(layoutBackupFields(stored)) !== canonicalJson(layoutBackupFields(layout))) {
    throw Error('备份与当前排版稿有差异，替换仍未进行');
  }
}

async function fingerprint(json) {
  const bytes = new TextEncoder().encode(json);
  if (!globalThis.crypto?.subtle) {
    const { default: sha256 } = await import(/* webpackChunkName: "wechat-backup-compat" */ 'hash.js/lib/hash/sha/256.js');
    return sha256().update(bytes).digest('hex');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function saveWechatBackup({ scopeKey, kind, archive, headers, isCurrent, verify }) {
  if (!scopeKey) throw unavailable();
  const token = getToken(), workspace = tabWorkspaceHeaders(token);
  const check = () => {
    assertCurrentSession(token);
    if (!isCurrent() || workspace !== tabWorkspaceHeaders(token)) throw new Error('稿件或工作空间已切换');
  };
  const requestHeaders = sessionHeaders(token, headers);
  // The body must remain identical for a retry, including nested key order and the original backup name.
  const json = canonicalJson({ ...archive, draftKind: kind, isBackup: true });
  const key = scopeKey + ':backup:' + kind + ':' + await fingerprint(json);
  const label = kind === 'content' ? '内容稿' : '排版稿';
  const attempt = await changePendingBackup(key, previous => {
    check();
    if (previous) return undefined;
    const suffix = ` · ${label} · ${new Date().toLocaleString('zh-CN')}`;
    return { clientRequestId: createClientRequestId(), name: compositionName(archive.title || '未命名图文', suffix) };
  });
  const acknowledge = () => changePendingBackup(key, previous =>
    previous?.clientRequestId === attempt.clientRequestId ? null : undefined);
  check();
  let saved;
  try {
    saved = await saveComposition({ ...JSON.parse(json), ...attempt }, requestHeaders, { timeoutMs: 60000 });
  } catch (error) {
    const code = readErrorBody(error)?.error;
    if (code === 'CREATED_DOCUMENT_DELETED' || code === 'ARCHIVE_LIMIT') {
      await acknowledge().catch(() => {});
    }
    throw error;
  }
  check();
  if (!parseRecordId(saved?.id)) throw new Error('备份回执不完整，请重试核对');
  await verify?.(saved, requestHeaders);
  check();
  await acknowledge().catch(() => { throw new Error('备份已写入，本机回执尚未确认，请重试核对'); });
  check();
  return saved;
}
