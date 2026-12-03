const { getMediaKind } = require('./editor_shared/mediaKind.mjs');
const { randomUUID } = require('node:crypto');
const { enqueueLocalSimilarity, similarityPendingFor } = require('./image_similarity_jobs');
const { getBakedEdit, rawAdjustments } = require('./photo_tone/artifacts.cjs');
const { copyUsablePhotoFaces } = require('./queries/faces');
const { copyImageEmbeddings, pendingCopyTasks } = require('./queries/photo_album_transfer');
const { captureTransferObservations, restoreTransferObservations } = require('./photo_person_observations');
const { copyVideoTimeline } = require('./queries/video_semantics');
const { coordinator, distributed } = require('./distributed_runtime');

function copiedAdjustments(photo) {
  const raw = rawAdjustments(photo.adjustments);
  if (!raw) return null;
  const { baked: _originalArtifact, ...edits } = raw;
  return edits;
}

function planCopiedRender(photo, newId) {
  const baked = getBakedEdit(photo);
  if (!baked) return null;
  const revision = randomUUID();
  const prefix = `uploads/photo-edits/${newId}/${revision}/`;
  return { photoId: newId, revision, url: prefix + 'image.jpg', thumbUrl: prefix + 'thumb.webp',
    width: baked.width, height: baked.height, bytes: baked.bytes };
}

// Analysis jobs reference both the photo ID and its media path. Rebuild each job
// for the destination so deleting the original cannot interrupt the copy.
async function copyPhotoAnalysis(conn, entries, projectId, orgId) {
  const ids = entries.map(entry => entry.source.id);
  const observations = await captureTransferObservations(conn, ids);
  const durable = distributed();
  const pending = durable ? await pendingCopyTasks(conn, ids) : new Map();
  const legacy = [];
  const transferred = new Map();
  for (const { source, photoId, media } of entries) {
    transferred.set(source.id, photoId);
    const faces = await copyUsablePhotoFaces(conn, { sourcePhotoId: source.id, photoId, projectId, orgId });
    const embeddings = await copyImageEmbeddings(conn, source.id, photoId);
    const tasks = pending.get(source.id) || new Set();
    const isVideo = getMediaKind(source) === 'video';
    const hasTimeline = isVideo && await copyVideoTimeline(conn, source, photoId);
    const rebuildTimeline = isVideo && !hasTimeline && source.ai_status === 'done';
    if (rebuildTimeline) {
      await conn.query("UPDATE photos SET ai_status = 'pending', ai_started_at = NULL, ai_finished_at = NULL, ai_error = NULL WHERE id = ?", [photoId]);
    }
    const needsTags = rebuildTimeline || tasks.has('semantic') || copiedAiStatus(source.ai_status) === 'pending';
    const thumbRel = media.thumb_url || media.url;
    const semantic = isVideo ? { id: photoId, isVideo: true, priority: 'low' } : { id: photoId, relPath: thumbRel };
    const needsSimilarity = !isVideo && (tasks.has('image-similarity') || (!embeddings && (needsTags || similarityPendingFor(source.id))));
    if (durable) {
      if (needsTags) await require('./ai_tags_worker').enqueue(semantic, { connection: conn });
      if (needsSimilarity) {
        await coordinator.enqueue('image-similarity', photoId, { insertedId: photoId, thumbRel }, { connection: conn });
      }
      if (!isVideo && !faces && tasks.has('face')) {
        require('./face_auto_worker');
        await coordinator.enqueue('face', photoId, { photoId, uploaderId: source.photographer_id }, { connection: conn, priority: 10 });
      }
    } else if (needsTags || needsSimilarity) {
      legacy.push({ semantic: needsTags ? semantic : null, similarity: needsSimilarity ? { insertedId: photoId, thumbRel } : null });
    }
  }
  await restoreTransferObservations(conn, observations, transferred);
  return legacy;
}

function startLegacyAnalysis(jobs) {
  for (const { semantic, similarity } of jobs) {
    if (semantic) require('./ai_tags_worker').enqueue(semantic);
    if (similarity) enqueueLocalSimilarity(similarity);
  }
}

function copiedAiStatus(status) {
  return ['queued', 'running', 'processing'].includes(status) ? 'pending' : status;
}

module.exports = { copiedAdjustments, planCopiedRender, copiedAiStatus, copyPhotoAnalysis, startLegacyAnalysis };
