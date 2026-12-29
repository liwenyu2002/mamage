const { discardVideoObject } = require('./direct_video_cleanup');

// The multipart upload belongs to init until its session has been saved.
async function registerDirectVideoMultipart({ storage, sessions, session, cacheControl }) {
  const { originalKey, mimeType } = session;
  const { uploadId } = await storage.createMultipartUpload(originalKey, { contentType: mimeType, cacheControl });
  const pending = { ...session, storageUploadId: uploadId };
  try {
    await sessions.set(session.id, pending);
  } catch (error) {
    const cancelled = { ...pending, status: 'cancelled', initFailed: true };
    try {
      await discardVideoObject(storage, cancelled);
    } catch (cleanupError) {
      // A transient session write failure may have cleared while abort was in flight.
      try {
        await sessions.set(session.id, cancelled);
      } catch {
        console.warn('[upload.video] unregistered multipart cleanup failed:', cleanupError?.code || cleanupError?.name || 'UNKNOWN_ERROR');
      }
    }
    throw error;
  }
}

module.exports = { registerDirectVideoMultipart };
