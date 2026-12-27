const { createHash } = require('node:crypto');
const { readThumbnail } = require('./read_thumbnail');

// Self-describing references let existing inline copies remain readable. Object
// paths are derived only from a trusted workspace, a fixed type and a digest.
const prefix = 'cos:v1:';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const enabled = () => process.env.ACTIVITY_ARCHIVE_STORAGE === 'cos' && !process.env.MAMAGE_DEV_SOCKET;
const sizeSQL = column => `IF(LEFT(${column},7)='cos:v1:' AND OCTET_LENGTH(${column}) BETWEEN 8 AND 13,
  CAST(SUBSTRING(${column},8) AS UNSIGNED),OCTET_LENGTH(${column}))`;

function objectKey(scope, kind, sha) {
  if (!/^\d+:\d+$/.test(scope) || !/^[0-9a-f]{64}$/.test(sha) || !['json', 'webp'].includes(kind)) {
    throw Error('INVALID_ARCHIVE_OBJECT');
  }
  return 'private/activity-articles/' + digest(JSON.stringify([scope, kind, sha])) + '.' + kind;
}

async function read(scope, kind, sha, signal, storage) {
  const key = objectKey(scope, kind, sha);
  const bytes = await readThumbnail({ thumbUrl: key }, signal, storage);
  if (digest(bytes) !== sha) throw Error('ARCHIVE_DIGEST_MISMATCH');
  return bytes;
}

async function put(scope, kind, bytes, signal, storage = require('./cos_storage')) {
  const sha = digest(bytes);
  const key = objectKey(scope, kind, sha);
  await storage.uploadBuffer(key, bytes, {
    contentType: kind === 'webp' ? 'image/webp' : 'application/json',
    cacheControl: 'private, no-store', signal,
  });
  // An accepted PUT alone does not establish that the object is readable.
  await read(scope, kind, sha, signal, storage);
  return sha;
}

async function saveImage(scope, bytes, signal, storage) {
  if (!bytes.length || bytes.length > 768 * 1024) throw Error('INVALID_ARCHIVE_SIZE');
  const sha = await put(scope, 'webp', bytes, signal, storage);
  return { sha, reference: Buffer.from(prefix + bytes.length) };
}

async function imageBytes(scope, image, signal, storage) {
  if (!Buffer.isBuffer(image?.bytes)) return;
  if (digest(image.bytes) === image.digest) return image.bytes;
  if (image.bytes.length > 13 || !/^cos:v1:[1-9]\d{0,5}$/.test(image.bytes.toString())) return;
  const deadline = AbortSignal.timeout(6000);
  const bytes = await read(scope, 'webp', image.digest, signal ? AbortSignal.any([deadline, signal]) : deadline, storage);
  if (bytes.length === Number(image.bytes.toString().slice(prefix.length))) return bytes;
}

async function saveEdition(scope, { blocks, partial, layout }, storage) {
  const bytes = Buffer.from(JSON.stringify({ blocks, partial: !!partial, layout: layout || null }));
  if (bytes.length > 8 * 1024 * 1024) throw Error('INVALID_ARCHIVE_SIZE');
  return prefix + await put(scope, 'json', bytes, AbortSignal.timeout(10000), storage);
}

// Called after the reader transaction. Keep the searchable block index as a
// fallback if the object is lost. Never send a storage reference to clients.
async function resolveEdition(scope, data, storage) {
  if (!data.layout?.startsWith(prefix)) return data;
  const sha = data.layout.slice(prefix.length);
  delete data.layout;
  try {
    const bytes = await read(scope, 'json', sha, AbortSignal.timeout(5000), storage);
    const { layout } = JSON.parse(bytes);
    if (typeof layout === 'string') data.layout = layout;
  } catch {
    console.warn('[activity-archive] edition unavailable');
  }
  return data;
}

// Keep object I/O out of approval transactions. Replace only the exact edition
// we just copied. A newer capture or a revoked approval wins the race.
async function offloadEditions(db, active, storage) {
  const [rows] = await db.query(`SELECT c.asset_id AS id,c.blocks,c.partial,c.wechat_layout AS layout,e.scope_key AS scope
    FROM activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    JOIN activity_events e ON e.id=a.event_id
    WHERE a.state='linked' AND (c.wechat_layout IS NULL OR c.wechat_layout NOT LIKE 'cos:v1:%')
    ORDER BY c.asset_id LIMIT 8`);
  for (const row of rows) {
    if (!active()) return;
    const blocks = typeof row.blocks === 'string' ? JSON.parse(row.blocks) : row.blocks;
    const ref = await saveEdition(row.scope, { ...row, blocks }, storage);
    if (!active()) return;
    await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
      JOIN activity_events e ON e.id=a.event_id SET c.wechat_layout=?
      WHERE c.asset_id=? AND e.scope_key=? AND a.state='linked' AND c.partial=?
      AND BINARY c.wechat_layout <=> BINARY ? AND c.blocks=CAST(? AS JSON)`,
    [ref, row.id, row.scope, row.partial, row.layout, JSON.stringify(blocks)]);
  }
}

module.exports = { enabled, sizeSQL, saveImage, imageBytes, saveEdition, resolveEdition, offloadEditions };
