const { findCommittedPhotoByUrl } = require('./queries/upload');

async function discardVideoObject(storage, session) {
  if (session.storageUploadId) {
    try {
      if (!await storage.abortMultipartUpload(session.originalKey, session.storageUploadId)) throw Error('VIDEO_ABORT_UNCONFIRMED');
      return;
    } catch (error) {
      // Completion may have reached storage before the photo was registered.
      if (![error.name, error.Code, error.code].includes('NoSuchUpload')) throw error;
    }
  }
  const result = await storage.deleteObjects([session.originalKey]);
  if (!result?.deleted?.includes(session.originalKey)) throw Error('VIDEO_DELETE_UNCONFIRMED');
}

async function cleanupExpiredVideoUploads({ sessions, storage, db }) {
  const now = Date.now();
  let failures = 0;
  for (const [id, snapshot] of await sessions.entries()) {
    if (!snapshot || snapshot.expiresAt > now) continue;
    try {
      await sessions.withLock(id, async connection => {
        const session = await sessions.get(id);
        if (!session || session.expiresAt > now || Object.values(session.partLeases || {}).some(expiry => expiry > now)) return;
        if (session.status !== 'done' && !await findCommittedPhotoByUrl(connection || db, session.relPath)) {
          await discardVideoObject(storage, session);
        }
        await sessions.delete(id);
      });
    } catch {
      failures++;
    }
  }
  if (failures) throw Error(`未完成 ${failures} 个过期视频任务的清理，下轮重试`);
}

module.exports = { cleanupExpiredVideoUploads, discardVideoObject };
