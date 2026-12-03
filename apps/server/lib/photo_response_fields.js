const { readPhotoTags } = require('./photo_tags');
const { publicAdjustments, editRevision } = require('./photo_tone/artifacts.cjs');

// Keep legacy playback aliases byte-for-byte identical within the response.
function photoMediaFields(photo, resolve) {
  const playbackUrl = photo.playbackUrl ? resolve(photo.playbackUrl) : null;
  return { url: resolve(photo.url), thumbUrl: resolve(photo.thumbUrl), playbackUrl, playback_url: playbackUrl };
}

function photoEditFields(photo) {
  return { tags: readPhotoTags(photo.tags, null), adjustments: publicAdjustments(photo.adjustments, photo.id),
    editRevision: editRevision(photo) };
}

function photoMetadata(photo) {
  return { ...photoEditFields(photo), aiStatus: photo.aiStatus || null, aiError: photo.aiError || null,
    aiStartedAt: photo.aiStartedAt || null, aiFinishedAt: photo.aiFinishedAt || null };
}

module.exports = { photoMediaFields, photoEditFields, photoMetadata };
