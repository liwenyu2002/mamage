const { Transform } = require('stream');
const sharp = require('sharp');
const { pool } = require('../db');
const storage = require('./cos_storage');
const upload = require('../routes/upload');
const { normalizePhotoPlusAsset, photoPlusAssetQuality, scanPhotoPlus } = require('./external_gallery_scan');
const { parseAlltuuUrl, normalizeAlltuuAsset, scanAlltuu } = require('./external_gallery_alltuu');
const { scanFromTemplate } = require('./external_gallery_templates');
const { updateImportMetadata, ingestBatch } = require('./external_import_jobs');
const { parsePublicHttpsUrl, openPublicHttps } = require('./public_remote_fetch');
const { withTransaction } = require('./db_transaction');
const { finishImportedPhoto, prepareImportAttempt, recordImportFailure } = require('./queries/external_imports');
const { coordinator, distributed } = require('./distributed_runtime');
const { acquireJobLock } = require('./job_lock');

const MAX_SOURCE_BYTES = 500 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const SOURCE_TIMEOUT_MS = 120000;
const MAX_ACTIVE_JOBS = 2;
const ITEM_PAUSE_MS = 150;
const LOCAL_ITEM_BURST = 25;
const RETRYABLE_ITEM_CODES = new Set(['TRANSFER_FAILED', 'SOURCE_EXPIRED', 'SOURCE_REDIRECT']);
const MIME_BY_EXTENSION = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif',
};
const RAW_EXTENSION = /\.(?:dng|cr2|cr3|nef|arw|raf|rw2|orf|pef|raw)(?:$|\?)/i;
let started = false;
let pumping = false;
let ticker;
const runningJobs = new Set();

function failureCode(err) {
  const code = String(err?.code || '');
  if (['SOURCE_EXPIRED', 'SOURCE_MISSING', 'SOURCE_RATE_LIMIT', 'SOURCE_TOO_LARGE',
    'SOURCE_NOT_IMAGE', 'INVALID_SOURCE_URL', 'SOURCE_REDIRECT', 'INVALID_IMAGE',
    'PROJECT_CHANGED', 'HEIC_PREVIEW_UNAVAILABLE', 'UNSUPPORTED_RAW'].includes(code)) return code;
  return 'TRANSFER_FAILED';
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function imageMime(header, url) {
  const type = String(header || '').split(';')[0].trim().toLowerCase();
  const path = new URL(url).pathname.toLowerCase();
  const extension = path.match(/\.([a-z0-9]+)$/)?.[1];
  if (['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(type)) return type;
  if (type === 'application/octet-stream' && MIME_BY_EXTENSION[extension]) return MIME_BY_EXTENSION[extension];
  return null;
}

async function transferImage(url, key) {
  const safeUrl = parsePublicHttpsUrl(url);
  if (!safeUrl) throw Object.assign(new Error('Invalid source URL'), { code: 'INVALID_SOURCE_URL' });
  const { response, url: finalUrl } = await openPublicHttps(safeUrl.href, {
    accept: 'image/jpeg,image/png,image/webp,image/heic,image/heif', timeoutMs: SOURCE_TIMEOUT_MS,
  });
  try {
    if (response.statusCode === 403) throw Object.assign(new Error('Source expired'), { code: 'SOURCE_EXPIRED' });
    if (response.statusCode === 404) throw Object.assign(new Error('Source missing'), { code: 'SOURCE_MISSING' });
    if (response.statusCode === 429) throw Object.assign(new Error('Source rate limited'), { code: 'SOURCE_RATE_LIMIT' });
    if (response.statusCode !== 200) throw new Error(`Source HTTP ${response.statusCode}`);
    if (RAW_EXTENSION.test(finalUrl)) throw Object.assign(new Error('RAW source is not supported'), { code: 'UNSUPPORTED_RAW' });
    const type = imageMime(response.headers['content-type'], finalUrl);
    if (!type) throw Object.assign(new Error('Source is not a supported image'), { code: 'SOURCE_NOT_IMAGE' });
    const length = Number(response.headers['content-length']);
    if (length > MAX_SOURCE_BYTES) throw Object.assign(new Error('Source too large'), { code: 'SOURCE_TOO_LARGE' });
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > MAX_SOURCE_BYTES) callback(Object.assign(new Error('Source too large'), { code: 'SOURCE_TOO_LARGE' }));
        else callback(null, chunk);
      },
    });
    response.on('error', (err) => limiter.destroy(err));
    response.pipe(limiter);
    await storage.uploadStream(key, limiter, {
      contentType: type, cacheControl: 'public, max-age=31536000, immutable', queueSize: 1,
    });
    return { bytes: received, type };
  } finally { response.destroy(); }
}

async function makeThumbnail(key, type, previewUrl) {
  const isHeic = type === 'image/heic' || type === 'image/heif';
  let stream;
  let response;
  if (isHeic) {
    if (!previewUrl || !parsePublicHttpsUrl(previewUrl)) {
      throw Object.assign(new Error('HEIC preview is unavailable'), { code: 'HEIC_PREVIEW_UNAVAILABLE' });
    }
    ({ response } = await openPublicHttps(previewUrl, { accept: 'image/jpeg,image/png,image/webp', timeoutMs: SOURCE_TIMEOUT_MS }));
    const previewType = imageMime(response.headers['content-type'], previewUrl);
    if (response.statusCode !== 200 || !['image/jpeg', 'image/png', 'image/webp'].includes(previewType)
      || Number(response.headers['content-length']) > MAX_PREVIEW_BYTES) {
      response.destroy();
      throw Object.assign(new Error('HEIC preview is unavailable'), { code: 'HEIC_PREVIEW_UNAVAILABLE' });
    }
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_PREVIEW_BYTES) callback(Object.assign(new Error('HEIC preview too large'), { code: 'HEIC_PREVIEW_UNAVAILABLE' }));
        else callback(null, chunk);
      },
    });
    response.on('error', (err) => limiter.destroy(err));
    stream = response.pipe(limiter);
  } else {
    const source = await storage.getObject(key);
    stream = source.Body;
  }
  try {
    const converter = sharp({ failOn: 'none' })
      .rotate().resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true });
    stream.on('error', (err) => converter.destroy(err));
    stream.pipe(converter);
    return await converter.toBuffer();
  } catch (err) {
    throw Object.assign(new Error('Invalid image preview'), { code: isHeic ? 'HEIC_PREVIEW_UNAVAILABLE' : 'INVALID_IMAGE' });
  } finally { stream.destroy?.(); response?.destroy(); }
}

function sourceAttribution(job, item) {
  const quality = job.provider === 'photoplus'
    ? photoPlusAssetQuality(item.asset_url) : job.source_quality;
  return JSON.stringify({
    type: 'external_import', provider: job.provider, sourceAlbumUrl: job.source_url,
    sourceAlbumTitle: job.source_title, sourcePhotoId: item.provider_photo_id,
    sourceSectionName: item.source_section_name || null, importJobId: job.id,
    importItemId: item.id, quality, importedAt: new Date().toISOString(),
  });
}

async function importItem(job, item) {
  if (job.provider === 'photoplus' && !normalizePhotoPlusAsset(item.asset_url)) {
    throw Object.assign(new Error('Invalid PhotoPlus asset'), { code: 'INVALID_SOURCE_URL' });
  }
  if ((job.provider === 'alltuu' || parseAlltuuUrl(job.source_url))
    && !normalizeAlltuuAsset(item.asset_url, 'uio.alltuu.com')) {
    throw Object.assign(new Error('Invalid Alltuu original asset'), { code: 'INVALID_SOURCE_URL' });
  }
  const attribution = sourceAttribution(job, item);
  const nextKeys = upload.buildObjectKeys(job.project_id, item.filename, '', 'image', job.unit_id);
  const keys = await withTransaction(pool, conn => prepareImportAttempt(conn, { job, item, keys: nextKeys, attribution }));
  if (!keys) return { needsThrottle: false };
  const needsCleanup = Boolean(keys.retiredKeys?.length);
  if (needsCleanup) await storage.deleteObjects(keys.retiredKeys).catch(() => null);
  if (keys.skipped) return { needsThrottle: needsCleanup };
  item.object_key = keys.originalKey;
  let insertedId = keys.photoId;
  let thumb = null;
  if (!insertedId) {
    const stagedKeys = [keys.originalKey, keys.thumbKey];
    try {
      const transferred = await transferImage(item.asset_url, keys.originalKey);
      thumb = await makeThumbnail(keys.originalKey, transferred.type, item.preview_url);
      await storage.uploadBuffer(keys.thumbKey, thumb, { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000, immutable' });
    } catch (error) {
      await storage.deleteObjects(stagedKeys).catch(() => null);
      throw error;
    }
    insertedId = await upload.registerStagedUpload({
      projectId: job.project_id, timelineSectionId: item.timeline_section_id || job.timeline_section_id,
      title: item.filename, originalFilename: item.filename || null, description: null, tags: [],
      aiStatus: 'pending', backgroundPriority: 'low', type: 'normal', photographerId: job.requested_by,
      orgId: job.organization_id, relPath: `/${keys.originalKey}`, thumbRel: `/${keys.thumbKey}`,
      beforeCommit: (conn, photoId) => finishImportedPhoto(conn, { photoId, item, attribution }),
    }, stagedKeys);
  }
  try {
    if (!distributed()) {
      await upload.enqueuePostUploadJobs({ insertedId, thumbRel: `/${keys.thumbKey}`, thumbBuffer: thumb, photographerId: job.requested_by, priority: 'low' });
      const publicDownloadKey = upload.buildPublicDownloadKeyFromOriginalKey(keys.originalKey);
      upload.enqueuePublicDownloadDerivative({ insertedId, sourceKey: keys.originalKey, publicDownloadKey, publicDownloadRel: `/${publicDownloadKey}` });
    }
    setImmediate(() => upload.appendPhotoIdToProjectBestEffort(job.project_id, insertedId).catch(() => null));
  } catch (err) { console.warn('[external-import] post-upload dispatch failed:', err?.message); }
  return { needsThrottle: true };
}

function pauseForRetry(jobId, code, delay) {
  // A cancel requested while running must not get stranded outside the retry queue.
  return pool.query(
    `UPDATE external_import_jobs SET status = IF(cancel_requested, 'cancelled', 'paused'),
       finished_at = IF(cancel_requested, NOW(), finished_at),
       retry_after = IF(cancel_requested, NULL, DATE_ADD(NOW(), INTERVAL ? SECOND)),
       scan_status = IF(scan_status = 'running', 'pending', scan_status), scan_error_code = ?
     WHERE id = ? AND status = 'running'`,
    [delay, code, jobId]
  );
}

async function scanJob(job, shouldStop, lock = null) {
  if (lock) await lock.assertOwned();
  await pool.query("UPDATE external_import_jobs SET scan_status = 'running', scan_error_code = NULL, scan_attempts = scan_attempts + 1 WHERE id = ?", [job.id]);
  const options = {
    shouldStop,
    onMetadata: async (summary) => {
      if (lock) await lock.assertOwned();
      await updateImportMetadata(job, summary);
    },
    onBatch: async (batch, info) => {
      if (lock) await lock.assertOwned();
      await ingestBatch(job, batch, { ...info, sourceSections: job.sourceSections });
    },
  };
  try {
    const result = job.provider === 'photoplus'
      ? await scanPhotoPlus(job.source_url, options)
      : (job.provider === 'alltuu' || parseAlltuuUrl(job.source_url))
        ? await scanAlltuu(job.source_url, options)
        : await scanFromTemplate(job.source_url, options);
    if (lock) await lock.assertOwned();
    await pool.query(
      `UPDATE external_import_jobs SET scan_status = 'completed', scan_error_code = NULL,
       source_title = ?, source_quality = ?, reported_total = ? WHERE id = ?`,
      [result.title, result.quality, result.reportedTotal, job.id]
    );
  } catch (err) {
    if (lock) await lock.assertOwned();
    if (err.code === 'IMPORT_STOPPED' || shouldStop()) {
      await pool.query("UPDATE external_import_jobs SET scan_status = 'pending' WHERE id = ? AND scan_status = 'running'", [job.id]);
      return;
    }
    const code = String(err.code || 'SCAN_FAILED').slice(0, 80);
    console.warn('[external-import] scan failed', { jobId: job.id, code, message: err.message });
    if ((code === 'SOURCE_RATE_LIMIT' && Number(job.scan_attempts) < 8)
      || (code === 'SCAN_INCOMPLETE' && Number(job.scan_attempts) < 3)) {
      const delay = Math.min(300, 15 * (2 ** Math.min(Number(job.scan_attempts) || 0, 4)));
      await pauseForRetry(job.id, code, delay);
      return;
    }
    await pool.query("UPDATE external_import_jobs SET scan_status = 'failed', scan_error_code = ? WHERE id = ?", [code, job.id]);
  }
}

async function runJob(job, lock = null) {
  if (job.provider === 'generic' && parseAlltuuUrl(job.source_url)) {
    await pool.query("UPDATE external_import_jobs SET provider = 'alltuu' WHERE id = ? AND provider = 'generic'", [job.id]);
    job.provider = 'alltuu';
  }
  const [projects] = await pool.query('SELECT organization_id, unit_id FROM projects WHERE id = ? LIMIT 1', [job.project_id]);
  if (!projects.length || Number(projects[0].organization_id) !== Number(job.organization_id)
    || Number(projects[0].unit_id || 0) !== Number(job.unit_id || 0)) {
    await pool.query("UPDATE external_import_items SET status = 'failed', error_code = 'PROJECT_CHANGED' WHERE job_id = ? AND status = 'pending'", [job.id]);
    await pool.query("UPDATE external_import_jobs SET status = 'completed_with_errors', scan_status = 'failed', scan_error_code = 'PROJECT_CHANGED', finished_at = NOW() WHERE id = ?", [job.id]);
    return;
  }
  let stopScan = false;
  let scanError = null;
  let scanning = job.scan_status !== 'completed';
  const refreshExistingAssets = scanning && Number(job.discovered_count || job.selected_count || 0) > 0;
  const scanPromise = scanning
    ? scanJob(job, () => stopScan, lock).catch(error => { scanError = error; }).finally(() => { scanning = false; })
    : Promise.resolve();
  let localItems = 0;
  async function paceLocalItems() {
    if (++localItems < LOCAL_ITEM_BURST) return;
    localItems = 0;
    await sleep(ITEM_PAUSE_MS);
  }
  try {
    while (true) {
      if (scanError) throw scanError;
      if (lock) await lock.assertOwned();
      const [stateRows] = await pool.query('SELECT status, cancel_requested, scan_status FROM external_import_jobs WHERE id = ?', [job.id]);
      const state = stateRows[0];
      if (!state) { stopScan = true; break; }
      if (state.cancel_requested) {
        stopScan = true;
        await pool.query("UPDATE external_import_jobs SET status = 'cancelled', finished_at = NOW() WHERE id = ?", [job.id]);
        break;
      }
      if (state.status !== 'running') { stopScan = true; break; }
      // Resumed jobs already contain old signed URLs; refresh them before claiming an item.
      if (refreshExistingAssets) {
        if (scanning) { await sleep(600); continue; }
        if (state.scan_status !== 'completed') break;
      }
      const [items] = await pool.query("SELECT * FROM external_import_items WHERE job_id = ? AND status = 'pending' ORDER BY source_order, id LIMIT 1", [job.id]);
      if (!items.length) {
        if (!scanning) break;
        await sleep(600);
        continue;
      }
      const item = items[0];
      const [claim] = await pool.query("UPDATE external_import_items SET status = 'running', attempt_count = attempt_count + 1 WHERE id = ? AND status = 'pending'", [item.id]);
      if (!claim.affectedRows) {
        await paceLocalItems();
        continue;
      }
      item.attempt_count = Number(item.attempt_count) + 1;
      let needsThrottle = true;
      try {
        ({ needsThrottle } = await importItem(job, item));
      } catch (err) {
        const code = failureCode(err);
        const rateLimited = code === 'SOURCE_RATE_LIMIT';
        const retry = item.attempt_count < 3 && RETRYABLE_ITEM_CODES.has(code);
        const status = retry || rateLimited ? 'pending' : code === 'UNSUPPORTED_RAW' ? 'skipped' : 'failed';
        if (!await recordImportFailure(pool, item, status, code)) {
          await sleep(ITEM_PAUSE_MS);
          localItems = 0;
          continue;
        }
        console.warn('[external-import] item failed', { jobId: job.id, itemId: item.id, code });
        if (rateLimited) {
          stopScan = true;
          await pauseForRetry(job.id, code, 60);
          break;
        }
        if (retry) await sleep(1000 * item.attempt_count);
      }
      if (needsThrottle) {
        localItems = 0;
        await sleep(ITEM_PAUSE_MS);
      } else {
        await paceLocalItems();
      }
    }
  } finally {
    stopScan = true;
    await scanPromise;
  }
  if (scanError) throw scanError;
  if (lock) await lock.assertOwned();
  const [stateRows] = await pool.query('SELECT status, cancel_requested, scan_status FROM external_import_jobs WHERE id = ?', [job.id]);
  const state = stateRows[0];
  if (!state || state.status !== 'running') return;
  if (state.cancel_requested) {
    await pool.query("UPDATE external_import_jobs SET status = 'cancelled', finished_at = NOW() WHERE id = ?", [job.id]);
    return;
  }
  if (state.scan_status === 'failed') {
    await pool.query("UPDATE external_import_jobs SET status = 'completed_with_errors', finished_at = NOW() WHERE id = ?", [job.id]);
    return;
  }
  const [[counts]] = await pool.query("SELECT SUM(status = 'failed') AS failed, SUM(status = 'pending') AS pending, SUM(status = 'running') AS running FROM external_import_items WHERE job_id = ?", [job.id]);
  if (Number(counts.running)) throw Error('IMPORT_ITEM_STILL_RUNNING');
  if (Number(counts.pending)) {
    await pool.query("UPDATE external_import_jobs SET status = 'queued' WHERE id = ?", [job.id]);
    return;
  }
  const failed = Number(counts.failed) || state.scan_status === 'failed';
  await pool.query('UPDATE external_import_jobs SET status = ?, finished_at = NOW() WHERE id = ?', [failed ? 'completed_with_errors' : 'completed', job.id]);
}

async function pump() {
  if (!started || pumping) return;
  pumping = true;
  try {
    await pool.query("UPDATE external_import_jobs SET status = 'queued', retry_after = NULL WHERE status = 'paused' AND cancel_requested = 0 AND retry_after <= NOW()");
    const [jobs] = await pool.query("SELECT id FROM external_import_jobs WHERE status IN ('queued', 'running') ORDER BY id LIMIT 100");
    for (const { id } of jobs) {
      if (!started) break;
      if (runningJobs.size >= MAX_ACTIVE_JOBS) break;
      if (runningJobs.has(id)) continue;
      const lock = await acquireJobLock(pool, `external-import:${id}`);
      if (!lock) continue;
      let claimed = false;
      let job;
      try {
        // The previous owner may have completed the scan since the queue was listed.
        [[job]] = await pool.query('SELECT * FROM external_import_jobs WHERE id = ?', [id]);
        if (!job || !['queued', 'running'].includes(job.status)) continue;
        if (job.status === 'running') {
          await pool.query("UPDATE external_import_items SET status = 'pending' WHERE job_id = ? AND status = 'running'", [job.id]);
          await pool.query("UPDATE external_import_jobs SET status = 'queued', scan_status = IF(scan_status = 'running', 'pending', scan_status) WHERE id = ? AND status = 'running'", [job.id]);
          if (job.scan_status === 'running') job.scan_status = 'pending';
        }
        const [claim] = await pool.query("UPDATE external_import_jobs SET status = 'running', scan_error_code = IF(scan_status = 'completed', NULL, scan_error_code) WHERE id = ? AND status = 'queued' AND cancel_requested = 0", [job.id]);
        if (!claim.affectedRows) {
          await pool.query("UPDATE external_import_jobs SET status = 'cancelled', finished_at = NOW() WHERE id = ? AND status = 'queued' AND cancel_requested = 1", [job.id]);
          continue;
        }
        claimed = true;
      } finally { if (!claimed) await lock.release(); }
      runningJobs.add(job.id);
      runJob(job, lock).catch(async (err) => {
        console.error('[external-import] job interrupted', { jobId: job.id, message: err?.message });
        await lock.assertOwned();
        await pool.query("UPDATE external_import_items SET status = 'pending' WHERE job_id = ? AND status = 'running'", [job.id]).catch(() => null);
        await pauseForRetry(job.id, 'WORKER_INTERRUPTED', 30).catch(() => null);
      }).catch(err => console.error('[external-import] recovery failed', err.message))
        .finally(async () => { await lock.release(); runningJobs.delete(job.id); wake(); });
    }
  } finally { pumping = false; }
}

function wake() {
  if (started) setImmediate(() => pump().catch((err) => console.error('[external-import] pump failed:', err?.message)));
}

function start() {
  if (distributed() && !coordinator.isLeader()) return;
  if (started) return;
  started = true;
  ticker = setInterval(wake, 2500);
  ticker.unref?.();
  wake();
}

async function stop() {
  started = false;
  clearInterval(ticker);
  await require('./runtime_lifecycle').waitForIdle(() => !pumping && runningJobs.size === 0);
}

module.exports = { start, stop, wake, failureCode, transferImage, imageMime, runJob };
