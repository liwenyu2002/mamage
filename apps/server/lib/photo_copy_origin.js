const { createHmac } = require('node:crypto');
const { parseRecordId } = require('./record_id');
const { readJsonColumn } = require('./json_column');

// Old same-unit copies have no attribution. Their original object key records the immediate source ID.
const transferPath = /^\/?uploads\/(?:units\/[1-9]\d*\/)?album-transfers\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\/([1-9]\d*)\/url\.[a-z\d]+$/i;

function photoCopyOrigin(photo) {
  const saved = parseRecordId(photo.copy_origin_id);
  if (saved) return saved;
  const attribution = readJsonColumn(photo.source_attribution, null);
  if (attribution?.copiedAt && Number(attribution.sourceOrganizationId) === Number(photo.organization_id)) {
    const id = parseRecordId(attribution.type === 'external_import' ? attribution.localSourcePhotoId : attribution.sourcePhotoId);
    if (id) return id;
  }
  return parseRecordId(transferPath.exec(photo.url || '')?.[1]) || parseRecordId(photo.id);
}

// A selecting editor only needs to tell whether two visible results share a source.
function photoSelectionKey(photo, userId) {
  const secret = process.env.MEDIA_URL_SECRET || process.env.JWT_SECRET;
  if (!secret || !userId) return undefined;
  return createHmac('sha256', secret)
    .update(JSON.stringify(['photo-selection', userId, photo.organization_id, photoCopyOrigin(photo)]))
    .digest('base64url');
}

module.exports = { photoCopyOrigin, photoSelectionKey };
