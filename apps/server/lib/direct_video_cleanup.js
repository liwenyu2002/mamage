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
  // Failed init never exposed a session to complete. Only its multipart can exist.
  if (session.initFailed) return;
  const result = await storage.deleteObjects([session.originalKey]);
  if (!result?.deleted?.includes(session.originalKey)) throw Error('VIDEO_DELETE_UNCONFIRMED');
}

function isCleanupDue(session, now) {
  if (!session) return false;
  // Abort can be deferred by an in-flight part or a storage failure. Keep
  // signed POST sessions until expiry because their uploads can still arrive.
  const cancelledMultipart = session.status === 'cancelled' && !!session.storageUploadId;
  return session.expiresAt <= now || cancelledMultipart;
}

async function cleanupExpiredVideoUploads({ sessions, storage, db }) {
  const now = Date.now();
  let failures = 0;
  for (const [id, snapshot] of await sessions.entries()) {
    if (!isCleanupDue(snapshot, now)) continue;
    try {
      await sessions.withLock(id, async connection => {
        const session = await sessions.get(id);
        if (!isCleanupDue(session, now) || Object.values(session.partLeases || {}).some(expiry => expiry > now)) return;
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
