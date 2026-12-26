import { assertCurrentSession, getToken, subscribeSessionChange, tabWorkspaceHeaders } from './sessionToken';
import { getStationScopeKey } from './transferStore';
import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';
import { request } from './request';
import { createVideoDownloadQueue, canSaveVideoDirectory } from './videoDownloadQueue';
import { startNativeZipDownload } from './zipDownload';

let sessionToken;
const queues = new Map();

const warnAboutDirectoryDownload = event => {
  event.preventDefault();
  event.returnValue = '';
};

function updateUnloadGuard() {
  if (typeof window === 'undefined') return;
  const active = [...queues.values()].some(({ queue }) => queue.isRunning() && queue.getSnapshot()?.mode === 'folder');
  if (active) window.addEventListener('beforeunload', warnAboutDirectoryDownload);
  else window.removeEventListener('beforeunload', warnAboutDirectoryDownload);
}

function retirePreviousSession() {
  const token = getToken();
  if (sessionToken === token) return;
  sessionToken = token;
  const previous = [...queues.values()];
  queues.clear();
  previous.forEach(({ queue, unsubscribe }) => { unsubscribe(); queue.cancel(); });
  updateUnloadGuard();
}

subscribeSessionChange(retirePreviousSession);

function isRunning() {
  return [...queues.values()].some(({ queue }) => queue.isRunning());
}

export function getBatchVideoDownload(workspaceId) {
  retirePreviousSession();
  const token = sessionToken;
  const headers = workspaceId === undefined
    ? tabWorkspaceHeaders(token) || workspaceHeaders(null) : workspaceHeaders(workspaceId);
  const key = JSON.stringify([getStationScopeKey(), headers['x-mamage-unit-id']]);
  if (queues.has(key)) return queues.get(key).controls;

  const post = (path, data, signal) => {
    assertCurrentSession(token);
    return request(path, { method: 'POST', data, signal, headers });
  };
  const queue = createVideoDownloadQueue({
    supportsDirectory: () => canSaveVideoDirectory(window),
    pickDirectory: () => window.showDirectoryPicker({ mode: 'readwrite' }),
    manifest: (photoIds, signal, kind) => post(
      `/api/photos/video-downloads/${kind === 'video' ? 'manifest' : 'summary'}`, { photoIds }, signal),
    source: (photoId, signal) => post('/api/photos/video-downloads/source', { photoId }, signal),
    nativeZip: (photoIds, signal, options) => startNativeZipDownload({ photoIds, ...options, signal, token, headers }),
  });
  const controls = {
    ...queue,
    isRunning,
    start: (...args) => {
      if (token && token === getToken() && !isRunning()) return queue.start(...args);
    },
    retry: () => {
      if (token && token === getToken() && !isRunning()) return queue.retry();
    },
  };
  queues.set(key, { queue, controls, unsubscribe: queue.subscribe(updateUnloadGuard) });
  return controls;
}
