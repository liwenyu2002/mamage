import { getToken, subscribeSessionChange } from './sessionToken';
import { request } from './request';
import { createVideoDownloadQueue, canSaveVideoDirectory } from './videoDownloadQueue';
import { startNativeZipDownload } from './zipDownload';

const options = {
  supportsDirectory: () => canSaveVideoDirectory(window),
  pickDirectory: () => window.showDirectoryPicker({ mode: 'readwrite' }),
  manifest: (photoIds, signal, kind) => request(`/api/photos/video-downloads/${kind === 'video' ? 'manifest' : 'summary'}`, { method: 'POST', data: { photoIds }, signal }),
  source: (photoId, signal) => request('/api/photos/video-downloads/source', { method: 'POST', data: { photoId }, signal }),
  nativeZip: (photoIds, signal, options) => startNativeZipDownload({ photoIds, ...options, signal }),
};

let active;

function retirePreviousSession() {
  if (!active || active.token === getToken()) return;
  const previous = active;
  active = null;
  previous.queue.cancel();
}

subscribeSessionChange(retirePreviousSession);

export function getBatchVideoDownload() {
  retirePreviousSession();
  if (!active) active = { token: getToken(), queue: createVideoDownloadQueue(options) };
  return active.queue;
}
