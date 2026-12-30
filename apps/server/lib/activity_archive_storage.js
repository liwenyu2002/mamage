const { createHash } = require('node:crypto');
const { readThumbnail } = require('./read_thumbnail');
const { createSharedStore } = require('./shared_runtime_state');
const { maxArchivedImageBytes } = require('./activity_article_limits');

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

async function put(scope, kind, bytes, signal, storage = require('./cos_storage'), verified) {
  const sha = digest(bytes);
  const key = objectKey(scope, kind, sha);
  if (verified?.has(key)) return sha;
  await storage.uploadBuffer(key, bytes, {
    contentType: kind === 'webp' ? 'image/webp' : 'application/json',
    cacheControl: 'private, no-store', signal,
  });
  // An accepted PUT alone does not establish that the object is readable.
  await read(scope, kind, sha, signal, storage);
  verified?.add(key);
  return sha;
}

async function saveImage(scope, bytes, signal, storage) {
  if (!bytes.length || bytes.length > maxArchivedImageBytes) throw Error('INVALID_ARCHIVE_SIZE');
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

const editionJSON = ({ blocks, partial, layout }) => JSON.stringify({ blocks, partial: !!partial, layout: layout || null });

// v1 also archived editions without HTML. Only an exact match proves the
// reference has no layout without reading the object inside a transaction.
function isLayoutlessEdition({ blocks, partial, layout }) {
  return layout?.startsWith(prefix) && layout === prefix + digest(editionJSON({ blocks, partial }));
}

async function saveEdition(scope, edition, storage, verified) {
  const bytes = Buffer.from(editionJSON(edition));
  if (bytes.length > 8 * 1024 * 1024) throw Error('INVALID_ARCHIVE_SIZE');
  return prefix + await put(scope, 'json', bytes, AbortSignal.timeout(10000), storage, verified);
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

// Keep only IDs per pool. Bound each pass at its initial maximum so a stream
// of new editions cannot postpone older retries indefinitely.
const scans = new WeakMap();
const batchSize = 8;
const cursorKey = 'editions-v1';

// Only the first sweep of a pool consults shared state. Older installations
// without runtime_state can still scan using the in-memory position.
async function restoreScan(db) {
  const store = createSharedStore('activity-archive-scan', { db, enabled: true });
  try {
    const saved = await store.get(cursorKey);
    const { after, end, expiresAt } = saved ?? {};
    if (Number.isSafeInteger(expiresAt) && expiresAt > Date.now() &&
        Number.isSafeInteger(after) && after > 0 && Number.isSafeInteger(end) && end > after) {
      return { store, cursor: { after, end } };
    }
    return { store };
  } catch {
    return {};
  }
}

function pendingEditions(db, cursor, deferred) {
  const params = cursor ? [cursor.after, cursor.end] : [0];
  if (deferred.length) params.push(deferred);
  return db.query(`SELECT c.asset_id AS id,c.blocks,c.partial,c.wechat_layout AS layout,e.scope_key AS scope
    ${cursor ? '' : ',(SELECT MAX(asset_id) FROM activity_article_archives) AS scanEnd'}
    FROM activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    JOIN activity_events e ON e.id=a.event_id
    WHERE c.asset_id>? ${cursor ? 'AND c.asset_id<=?' : ''}
    ${deferred.length ? 'AND c.asset_id NOT IN (?)' : ''}
    AND a.state='linked' AND (c.wechat_layout IS NULL OR c.wechat_layout NOT LIKE 'cos:v1:%')
    ORDER BY c.asset_id LIMIT ?`, [...params, batchSize]);
}

// Keep object I/O out of approval transactions. Replace only the exact edition
// we just copied. A newer capture or a revoked approval wins the race.
async function offloadEditions(db, active, storage, persistCursor = storage === undefined && enabled()) {
  if (!active()) return;
  let previous = scans.get(db);
  if (!previous) {
    previous = persistCursor ? await restoreScan(db) : {};
    scans.set(db, previous);
    if (!active()) return;
  }
  let cursor = previous.cursor;
  const deferred = previous.deferred ?? [];
  let [rows] = await pendingEditions(db, cursor, deferred);
  if (!rows.length && cursor && active()) {
    cursor = undefined;
    [rows] = await pendingEditions(db, cursor, deferred);
  }
  const failed = [];
  // Album copies can share an object, but each row still needs its own
  // conditional update. Never carry verification across batches.
  const verified = new Set();
  let firstError;
  for (const row of rows) {
    if (!active()) return;
    try {
      const blocks = typeof row.blocks === 'string' ? JSON.parse(row.blocks) : row.blocks;
      const ref = await saveEdition(row.scope, { ...row, blocks }, storage, verified);
      if (!active()) return;
      await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
        JOIN activity_events e ON e.id=a.event_id SET c.wechat_layout=?
        WHERE c.asset_id=? AND e.scope_key=? AND a.state='linked' AND c.partial=?
        AND BINARY c.wechat_layout <=> BINARY ? AND c.blocks=CAST(? AS JSON)`,
      [ref, row.id, row.scope, row.partial, row.layout, JSON.stringify(blocks)]);
    } catch (error) {
      // Keep the inline copy and report once to the worker after the batch.
      failed.push(row.id);
      firstError ??= error;
    }
  }
  const end = cursor?.end ?? rows[0]?.scanEnd;
  const after = rows.at(-1)?.id;
  const next = {
    store: previous.store,
    cursor: rows.length === batchSize && after !== end ? { after, end } : undefined,
    failed,
    // Keep retry history local. A fresh pool only resumes the scan position.
    deferred: failed.filter(id => previous.failed?.includes(id)),
  };
  scans.set(db, next);
  if (next.store && active()) {
    try {
      if (next.cursor) await next.store.set(cursorKey, { ...next.cursor, expiresAt: Date.now() + 86400000 });
      else if (previous.cursor) await next.store.delete(cursorKey);
    } catch {
      // A checkpoint is optional. Preserve the batch's original result.
      next.store = undefined;
    }
  }
  if (firstError) throw firstError;
}

module.exports = { enabled, sizeSQL, saveImage, imageBytes, saveEdition, isLayoutlessEdition, resolveEdition, offloadEditions };
