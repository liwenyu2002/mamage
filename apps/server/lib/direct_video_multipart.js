// The multipart upload belongs to init until its session has been saved.
async function registerDirectVideoMultipart({ storage, sessions, session, cacheControl }) {
  const { originalKey, mimeType } = session;
  const { uploadId } = await storage.createMultipartUpload(originalKey, { contentType: mimeType, cacheControl });
  try {
    await sessions.set(session.id, { ...session, storageUploadId: uploadId });
  } catch (error) {
    try {
      if (!await storage.abortMultipartUpload(originalKey, uploadId)) {
        throw new Error('VIDEO_ABORT_UNCONFIRMED');
      }
    } catch (cleanupError) {
      console.warn('[upload.video] unregistered multipart cleanup failed:', cleanupError?.code || cleanupError?.name || 'UNKNOWN_ERROR');
    }
    throw error;
  }
}

module.exports = { registerDirectVideoMultipart };
