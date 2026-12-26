// "拍照找我"：用户上传/拍摄单人照 → 热模型服务检测人脸 → 与相册/分享范围内的人脸做相似度匹配。
// 自拍在内存中压缩，不在 MaMage 入库/落盘；远程 provider 的日志留存需另行审核。
const axios = require('axios');
const sharp = require('sharp');
const { pool } = require('../db');
const { buildMediaUrl, buildShareOriginalUrl } = require('./media_access');
const { getMediaKind, isImageUrl } = require('./editor_shared/mediaKind.mjs');
const { publicPhotoSelection } = require('./queries/share_links');
const { loadFeedbackMemory, normalize, cosine, attachFeedbackReferences } = require('./face_feedback');
const { sameEmbeddingSpace, matchMargin, buildIdentityProfiles, scoreIdentityProfile,
  classifyIdentityMatch } = require('./face_matching');
const { usableFaceSql, isUsableFaceResult } = require('./face_result_policy');

const FIND_ME_THRESHOLD = Number(process.env.FACE_FIND_ME_THRESHOLD || 0.36);
const MAX_SIDE = 1600;
const SERVICE_URL = (process.env.FACE_DETECTOR_SERVICE_URL || '').replace(/\/+$/, '');
const SERVICE_TIMEOUT = Number(process.env.FACE_DETECTOR_SERVICE_TIMEOUT_MS || 60000);
const MODEL_NAME = process.env.FACE_DETECTOR_MODEL_NAME || 'buffalo_l';

function parseEmb(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) {
    try { const a = JSON.parse(v.toString('utf8')); if (Array.isArray(a)) return a; } catch (e) { /* */ }
    if (v.length % 4 === 0) {
      try {
        const f = new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.length));
        const a = Array.from(f);
        if (a.length >= 64 && a.every(Number.isFinite)) return a;
      } catch (e) { /* */ }
    }
    return null;
  }
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch (e) { return null; } }
  return Array.isArray(v) ? v : null;
}

class FindMeError extends Error {
  constructor(status, code, extra) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

// EXIF 旋转 + 缩边 + 转 JPEG；HEIC(iPhone 相册) sharp 解不了时走 heic-convert
async function normalizeSelfie(buffer) {
  try {
    return await sharp(buffer).rotate().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  } catch (e) {
    try {
      const heicConvert = require('heic-convert');
      const raw = await heicConvert({ buffer, format: 'JPEG', quality: 0.9 });
      return await sharp(raw).rotate().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    } catch (e2) {
      throw new FindMeError(422, 'IMAGE_DECODE_FAILED');
    }
  }
}

// Send normalized bytes, not a host-local path: the model may run on another machine.
async function detectSelfieFaces(buffer) {
  if (process.env.FACE_INFERENCE_PROVIDER === 'zgcai') {
    try {
      require('./hub_inference').assertLegacyFaceCompatibility();
      return await require('./hub_inference').detectFaces(buffer);
    }
    catch { throw new FindMeError(503, 'FACE_SERVICE_UNAVAILABLE'); }
  }
  if (!SERVICE_URL) throw new FindMeError(503, 'FACE_SERVICE_UNAVAILABLE');
  try {
    const resp = await axios.post(`${SERVICE_URL}/detect`, {
      imageBase64: buffer.toString('base64'), modelName: MODEL_NAME, backend: 'insightface',
    }, { timeout: SERVICE_TIMEOUT });
    const faces = resp && resp.data && Array.isArray(resp.data.faces) ? resp.data.faces : [];
    return { faces, modelName: resp.data.modelName || MODEL_NAME, modelVersion: resp.data.modelVersion || null };
  } catch (e) {
    if (e instanceof FindMeError) throw e;
    throw new FindMeError(503, 'FACE_SERVICE_UNAVAILABLE');
  }
}

/**
 * 核心：单人照校验 + 范围内匹配。
 * @param {Buffer} fileBuffer 上传原图
 * @param {object} scope 已授权的相册、照片编号集合或公开分享，可进一步限定部门与上传人。
 * @param {Function} [recheckAccess] 推理完成后重新校验访问范围，失效时抛出对应错误。
 * @returns {{matches: [{photoId,url,thumbUrl,title,sim}], scannedFaces, threshold}}
 */
async function findMe(fileBuffer, scope, recheckAccess) {
  if (!fileBuffer || !fileBuffer.length) throw new FindMeError(400, 'NO_FILE');
  const jpeg = await normalizeSelfie(fileBuffer);
  let detected;
  try {
    detected = await detectSelfieFaces(jpeg);
  } finally {
    // Check the grant again before using any detector result or reading face rows.
    await recheckAccess?.();
  }
  const { faces } = detected;

  if (!faces.length) throw new FindMeError(422, 'NO_FACE');
  if (faces.length > 1) throw new FindMeError(422, 'MULTIPLE_FACES', { count: faces.length });
  const query = normalize(parseEmb(faces[0].normalizedEmbedding)) || normalize(parseEmb(faces[0].embedding));
  if (!query) throw new FindMeError(422, 'NO_EMBEDDING');
  const space = { modelName: detected.modelName, modelVersion: detected.modelVersion };

  let from = 'photos p', where, params;
  if (scope?.share) {
    const selected = publicPhotoSelection(scope.share, { projectId: scope.projectId });
    from = selected.from;
    where = selected.where + ` AND EXISTS (SELECT 1 FROM share_links live WHERE live.id = ?
      AND live.revoked_at IS NULL
      AND (live.expires_at > NOW() OR (live.unit_id IS NULL AND live.expires_at IS NULL))
      AND live.sync_mode <=> ?)`;
    params = [...selected.params, scope.share.id, scope.share.sync_mode];
  } else if (scope?.projectId) {
    where = 'p.project_id = ?';
    params = [Number(scope.projectId)];
    if (scope.unitId != null) { where += ' AND p.unit_id = ?'; params.push(scope.unitId); }
    if (scope.photographerId != null) { where += ' AND p.photographer_id = ?'; params.push(scope.photographerId); }
  } else if (scope?.photoIds) {
    const ids = Array.from(scope.photoIds).map(Number).filter(Boolean);
    if (!ids.length) throw new FindMeError(404, 'EMPTY_SCOPE');
    where = 'p.id IN (?)';
    params = [ids];
  } else {
    throw new FindMeError(400, 'SCOPE_REQUIRED');
  }
  if (scope.orgId != null) { where += ' AND f.organization_id = ?'; params.push(scope.orgId); }
  const [rows] = await pool.query(`SELECT f.photo_id AS photoId, f.person_id AS personId, f.normalized_embedding AS ne,
    f.embedding AS e, f.model_name AS modelName, f.model_version AS modelVersion, f.status,
    p.url, p.thumb_url AS thumbUrl, p.public_download_url AS publicDownloadUrl,
    p.playback_url AS playbackUrl, p.type, p.title
    FROM ${from} JOIN photo_faces f ON f.photo_id = p.id
    WHERE ${where} AND f.model_name = ? AND f.model_version <=> ? AND ${usableFaceSql('f')}
    ORDER BY f.updated_at DESC, f.id DESC`, [...params, space.modelName, space.modelVersion]);

  // Identity evidence and photo retrieval are separate: a cluster match cannot bypass per-face checks.
  const scored = [];
  let scanned = 0;
  for (const r of rows || []) {
    if (!sameEmbeddingSpace(r, space) || !isUsableFaceResult(r)) continue;
    const vec = normalize(parseEmb(r.ne)) || normalize(parseEmb(r.e));
    if (!vec || vec.length !== query.length) continue;
    scanned += 1;
    scored.push({ r, sim: cosine(query, vec) });
  }

  const profiles = buildIdentityProfiles(scored.map(({ r }) => r), { space });
  // Share searches may use feedback only from photos already inside the authorized scope.
  const memory = await loadFeedbackMemory(pool, scope.orgId, {
    ...space, photoIds: [...new Set(scored.map(({ r }) => Number(r.photoId)))],
  });
  const scopedPersonIds = new Set(profiles.map((profile) => profile.personId));
  const scopedReferences = new Map([...memory.references].filter(([personId]) => scopedPersonIds.has(personId)));
  attachFeedbackReferences(profiles, scopedReferences);
  const ranked = profiles.map((profile) => ({ personId: profile.personId, ...scoreIdentityProfile(query, profile) }))
    .sort((a, b) => b.score - a.score);
  const decision = classifyIdentityMatch(ranked, { threshold: FIND_ME_THRESHOLD,
    margin: matchMargin(process.env.FACE_FIND_ME_MATCH_MARGIN ?? process.env.FACE_CLUSTER_MATCH_MARGIN),
    separations: memory.separations });
  if (decision.ambiguous || decision.feedbackConflict) {
    return { matches: [], person: null, ambiguous: true, scannedFaces: scanned, threshold: FIND_ME_THRESHOLD };
  }
  const topPerson = decision.best ? { pid: decision.best.personId, best: decision.best.score } : null;

  const byPhoto = new Map();
  const keep = (r, sim, viaPerson) => {
    const cur = byPhoto.get(r.photoId);
    if (!cur || sim > cur.sim) {
      const context = { ...scope.mediaContext, photoId: r.photoId };
      const thumbUrl = r.thumbUrl ? buildMediaUrl(r.thumbUrl, context) : null;
      let url;
      if (!context.shareId) {
        url = r.url ? buildMediaUrl(r.url, context) : null;
      } else if (getMediaKind(r) === 'video') {
        url = r.playbackUrl && !isImageUrl(r.playbackUrl) ? buildMediaUrl(r.playbackUrl, context) : thumbUrl;
      } else {
        url = r.publicDownloadUrl ? buildMediaUrl(r.publicDownloadUrl, context)
          : thumbUrl || buildShareOriginalUrl(r.url, context);
      }
      byPhoto.set(r.photoId, {
        photoId: Number(r.photoId),
        url,
        thumbUrl,
        title: r.title || null,
        sim: Number(sim.toFixed(4)),
        viaPerson: viaPerson || (cur ? cur.viaPerson : false),
      });
    } else if (viaPerson && cur) cur.viaPerson = true;
  };
  scored.forEach(({ r, sim }) => {
    const isTopPersonFace = topPerson && Number(r.personId) === topPerson.pid;
    if (isTopPersonFace && sim >= FIND_ME_THRESHOLD) keep(r, sim, true);
    else if (!r.personId && sim >= FIND_ME_THRESHOLD) keep(r, sim, false);
  });

  let person = null;
  if (topPerson && scope.includePersonName === false) {
    person = { matched: true, bestSim: Number(topPerson.best.toFixed(4)) };
  } else if (topPerson) {
    const [[p]] = await pool.query('SELECT id, name FROM face_persons WHERE id = ? LIMIT 1', [topPerson.pid]).catch(() => [[null]]);
    person = { personId: topPerson.pid, bestSim: Number(topPerson.best.toFixed(4)), name: (p && p.name) || null };
  }

  const allMatches = Array.from(byPhoto.values()).sort((a, b) => b.sim - a.sim);
  return { matches: allMatches.slice(0, 200), totalMatches: allMatches.length, truncated: allMatches.length > 200,
    scannedFaces: scanned, threshold: FIND_ME_THRESHOLD, person };
}

// 简易内存限速（公开分享页也开放，防刷 CPU）：每 IP 每分钟 N 次
const rateBuckets = new Map();
const sharedFindMeRate = require('./shared_rate_limit').createRateLimit('find-me');
async function checkRateLimit(ip, maxPerMinute = 6) {
  if (require('./shared_runtime_state').distributed()) return (await sharedFindMeRate.take(ip, maxPerMinute, 60000)).allowed;
  const now = Date.now();
  const key = String(ip || 'unknown');
  const list = (rateBuckets.get(key) || []).filter((t) => now - t < 60000);
  if (list.length >= maxPerMinute) return false;
  list.push(now);
  rateBuckets.set(key, list);
  if (rateBuckets.size > 5000) rateBuckets.clear(); // 粗暴防泄漏
  return true;
}

module.exports = { findMe, FindMeError, checkRateLimit, FIND_ME_THRESHOLD };
