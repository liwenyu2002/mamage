const { validCreationKey } = require('../lib/queries/editor_creation');
const { readJsonColumn } = require('../lib/json_column');
const { parseRecordId } = require('../lib/record_id');
const { sanitizeHtmlTemplate } = require('../lib/wechat_html_template');
// routes/wechat_compositions.js
// 公众号排版器"存档"：把画布编辑中的整篇 DocBlock[] 文档快照落库，供用户随时另存/续写/覆盖。
// 与 wechat_preview（渲染好的只读 HTML、公开短时效链接）解耦——这里存的是可再编辑的结构化
// doc JSON，全部接口按 req.user.id 隔离，一用户最多 50 条，全部要求 ai.generate 权限。
// 挂载于 app.js: app.use('/api/wechat-compositions', require('./routes/wechat_compositions'))
const express = require('express');
const { responseCancellation } = require('../lib/response_cancellation');
const router = express.Router();
const compDao = require('../lib/queries/wechat_compositions');
const { pool } = require('../db');
const { requirePermission } = require('../lib/permissions');
const { workspaceUnitScope, resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');
const cosStorage = require('../lib/cos_storage');
const { rehostDocImages } = require('../lib/wechat_image_rehost');
require('./wechat_content_templates').registerContentTemplateRoutes(router, { pool, requirePermission, resolveWorkspace, sendWorkspaceError });
require('./wechat_layout').registerWechatLayoutRoutes(router, { pool, requirePermission, resolveWorkspace, sendWorkspaceError,
  enqueueJob: require('../lib/ai_job_worker').enqueueJob, checkAndReserveQuota: require('../lib/ai_quota').checkAndReserveQuota });

// 存档「固化」：保存后在后台把推文里的微信图片(mmbiz)下载转存到自有对象存储，改写为 /api/image，
// 使存档长期不依赖 mmbiz。非阻塞（不拖慢保存）、best-effort（失败由 /api/wx-img 代理兜底渲染）、
// 对象存储未配置时整体跳过。读回库里已落盘的 sanitized doc 再改写，避免与请求体的信任问题。
function scheduleRehost(id, userId) {
  if (!cosStorage.isConfigured()) return;
  setImmediate(async () => {
    try {
      const row = await compDao.findDoc(pool, { id, userId });
      if (!row) return;
      const doc = readJsonColumn(row.doc, null);
      if (!Array.isArray(doc)) return;
      const { doc: newDoc, rehosted, total } = await rehostDocImages(doc, { logger: console });
      if (rehosted > 0) {
        // updated_at = updated_at 保持用户保存时间不被后台改写打扰
        const saved = await compDao.saveDoc(pool, { id, userId, expectedDoc: row.doc, docJson: JSON.stringify(newDoc) });
        if (saved) console.log(`[wx_rehost] composition ${id}: rehosted ${rehosted}/${total} images`);
      }
    } catch (e) {
      console.error('[wx_rehost] background failed for', id, e && e.message ? e.message : e);
    }
  });
}

const MAX_NAME_LEN = 120;
const MAX_TITLE_LEN = 255;
const MAX_DIGEST_LEN = 512;
const MAX_THEME_KEY_LEN = 32;
const MAX_DOC_BYTES = 8 * 1024 * 1024; // 8MB：raw 块可能含图片编辑器导出的 data URL
const MAX_SOURCE_DOCUMENT_BYTES = 400000;
const MAX_BLOCK_CONFIG_BYTES = 60 * 1000; // block_config 列是 TEXT（上限 65535 字节），留安全余量
const MAX_ARCHIVES_PER_USER = 50;
const DEFAULT_NAME = '未命名存档';

// 遍历 doc 数组，对 kind==='raw' 或 kind==='para' 的 block.html 清洗。
// para 块在前端受限于 sanitizeParaHtml 的四标签白名单，但那只是 contenteditable 失焦提交时的
// 客户端防线；CanvasEditor 的 ParaView 在每次 doc 变化时都会把 block.html 直接 el.innerHTML =
// （见 CanvasEditor.jsx ParaView），不会重新过白名单。一个绕过前端、直接打 POST/PUT 的请求可以
// 把 kind:'para' 的 html 塞进 <img onerror=...> 之类 payload，之后本人"载入存档"时就会在画布里
// 原地执行——这与 raw 块的风险同源，必须同一套服务端清洗兜底。
// （styled 块不含整段富文本 html，其 content/caption 由前端渲染时转义，不在此清洗范围内）。
function sanitizeDoc(doc) {
  return doc.map((b) => (
    b && typeof b === 'object' && (b.kind === 'raw' || b.kind === 'para') && typeof b.html === 'string'
      ? { ...b, html: sanitizeHtmlTemplate(b.html) }
      : b
  ));
}

// blockCount = doc.length；imageCount = doc 序列化后 <img 标签出现次数 + kind='styled' 且
// type='imageCard' 的块数（imageCard 块图源存在 src 字段而非 <img> 标签，需单独计数）。
function countBlocksAndImages(doc) {
  const blockCount = doc.length;
  const docJson = JSON.stringify(doc);
  const imgTagMatches = docJson.match(/<img\b/gi);
  const imgTagCount = imgTagMatches ? imgTagMatches.length : 0;
  const imageCardCount = doc.filter((b) => b && typeof b === 'object' && b.kind === 'styled' && b.type === 'imageCard').length;
  return { blockCount, imageCount: imgTagCount + imageCardCount };
}

function normalizeName(rawName) {
  const name = String(rawName == null ? '' : rawName).trim();
  return name || DEFAULT_NAME;
}

function rowToSummary(row) {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    draftKind: row.draft_kind === 'content' ? 'content' : 'layout',
    isBackup: row.is_backup == null ? null : Boolean(row.is_backup),
    blockCount: row.block_count,
    imageCount: row.image_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToDetail(row) {
  return {
    ...rowToSummary(row),
    revision: row.edit_revision,
    meta: readJsonColumn(row.preview_meta, null),
    sourceDocument: readJsonColumn(row.source_document, null),
    digest: row.digest,
    doc: readJsonColumn(row.doc, []),
    blockConfig: readJsonColumn(row.block_config, null),
    themeKey: row.theme_key,
  };
}

// 校验/序列化 doc；成功返回 { docJson, blockCount, imageCount }，失败返回 { error }（400 文案）。
function validateAndSerializeDoc(rawDoc) {
  if (!Array.isArray(rawDoc)) {
    return { error: 'doc must be an array', message: '稿件结构无效，请重新打开草稿后再保存。' };
  }
  const sanitized = sanitizeDoc(rawDoc);
  let docJson;
  try {
    docJson = JSON.stringify(sanitized);
  } catch (e) {
    return { error: 'doc must be JSON-serializable', message: '稿件结构无法保存，请重新打开草稿后再试。' };
  }
  if (Buffer.byteLength(docJson, 'utf8') > MAX_DOC_BYTES) {
    return { error: `doc exceeds ${MAX_DOC_BYTES} bytes`, message: '排版稿超过 8 MiB，请缩小内嵌图片后再保存。' };
  }
  const { blockCount, imageCount } = countBlocksAndImages(sanitized);
  return { docJson, blockCount, imageCount };
}

// 校验/序列化 blockConfig；成功返回 { blockConfigJson }（null 允许，代表未自定义），失败返回 { error }。
function validateAndSerializeBlockConfig(rawBlockConfig) {
  if (rawBlockConfig === undefined || rawBlockConfig === null) {
    return { blockConfigJson: null };
  }
  if (typeof rawBlockConfig !== 'object' || Array.isArray(rawBlockConfig)) {
    return { error: 'blockConfig must be an object' };
  }
  let blockConfigJson;
  try {
    blockConfigJson = JSON.stringify(rawBlockConfig);
  } catch (e) {
    return { error: 'blockConfig must be JSON-serializable' };
  }
  if (Buffer.byteLength(blockConfigJson, 'utf8') > MAX_BLOCK_CONFIG_BYTES) {
    return { error: `blockConfig exceeds ${MAX_BLOCK_CONFIG_BYTES} bytes`, message: '排版设置过大，请减少自定义样式后再保存。' };
  }
  return { blockConfigJson };
}

function serializePreviewMeta(meta, draftKind) {
  if (meta == null) return null;
  const invalid = (message = '推文预览信息格式不正确或过大') => Object.assign(new Error(message), { status: 400 });
  if (typeof meta !== 'object' || Array.isArray(meta)) throw invalid();
  const result = {};
  for (const [name, limit] of Object.entries({ wxName: 255, author: 255, publishTime: 100, coverBig: 4_000_000, coverSmall: 4_000_000 })) {
    if (meta[name] == null || meta[name] === '') continue;
    const value = meta[name];
    if (typeof value !== 'string' || value.length > limit) throw invalid();
    if (name.startsWith('cover') && !/^(?:https?:\/\/|\/(?!\/)|data:image\/(?:jpeg|png|webp|gif);base64,)/i.test(value)) throw invalid();
    result[name] = value;
  }
  if (draftKind === 'layout') {
    // These IDs are stored as hints. Media access remains governed by the photo routes.
    for (const cover of ['coverBig', 'coverSmall']) {
      const field = cover + 'PhotoId';
      const hint = meta[field];
      if (!result[cover] || hint == null || hint === '') continue;
      const id = typeof hint === 'string' ? parseRecordId(hint) : null;
      if (!id) throw invalid('封面照片编号格式不正确，请重新选图。');

      const hashStart = result[cover].indexOf('#');
      const markers = hashStart < 0 ? [] : new URLSearchParams(result[cover].slice(hashStart + 1)).getAll('mamage-photo');
      if (markers.length && (markers.length !== 1 || parseRecordId(markers[0]) !== id)) {
        throw invalid('封面地址中的照片编号与所选来源不一致，请重新选图。');
      }
      result[field] = String(id);
    }
  }
  return JSON.stringify(result);
}

const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value);
const layoutMetadataFields = new Set(['title', 'styleBlocks', 'styleTracking', 'styleSelectionId',
  'layoutSample', 'imageGroupReference', 'brandAssets', 'brandSetId', 'workspaceLayoutRevision']);

function serializeSourceDocument(source, kind) {
  if (source == null && kind !== 'content') return null;
  const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
  const contentRequired = kind === 'content' || (isRecord(source) && Object.hasOwn(source, 'markdown'));
  if (contentRequired && (!isRecord(source) || typeof source.markdown !== 'string' || !source.markdown.trim() ||
    source.markdown.length > 50000 || typeof source.title !== 'string' || source.title.length > 255)) {
    fail('内容底稿不完整或正文超过 50000 字，请检查内容稿后重试。');
  }
  if (!contentRequired && (!isRecord(source) || !Object.keys(source).length ||
    Object.keys(source).some(key => !layoutMetadataFields.has(key)) ||
    (source.title !== undefined && (typeof source.title !== 'string' || source.title.length > 255)))) {
    fail('排版样式与来源信息格式不正确，请重新选择样式后再保存。');
  }
  if (!contentRequired && Object.hasOwn(source, 'styleBlocks')) {
    if (!isRecord(source.styleBlocks) || Object.values(source.styleBlocks).some(style =>
      !isRecord(style) || typeof style.htmlTemplate !== 'string')) {
      fail('排版样式快照无效，请重新选择样式后再保存。');
    }
  }
  const serialized = JSON.stringify(source);
  if (Buffer.byteLength(serialized) > MAX_SOURCE_DOCUMENT_BYTES) {
    fail(kind === 'content' ? '内容稿备份过大，请减少附件后重试。' : '排版稿的样式或底稿信息过大，请减少样式或附件后重试。');
  }
  if (contentRequired || !source.styleBlocks) return serialized;
  // Layout-only snapshots use the same template sanitization as saved styles.
  const styleBlocks = Object.fromEntries(Object.entries(source.styleBlocks).map(([id, style]) =>
    [id, { ...style, htmlTemplate: sanitizeHtmlTemplate(style.htmlTemplate) }]));
  return JSON.stringify({ ...source, styleBlocks });
}

// GET /api/wechat-compositions  按 updated_at 倒序，不含 doc/block_config 大字段
router.get('/', requirePermission('ai.generate'), async (req, res) => {
  try {
    const userId = req.user.id;
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const rows = await compDao.listForUser(pool, { userId, scope });
    res.json({ items: (rows || []).map(rowToSummary) });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('[GET /api/wechat-compositions] error', e && e.stack ? e.stack : e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

// POST /api/wechat-compositions/ai-fill  推文模板 AI 填充
// body { slots: [{key,label,hint}], brief, titleHint } → { title, digest, values }
// 按用户限流：5 分钟 10 次（每次是一整段模型生成，防狂点烧 token）
const AI_FILL_BUCKETS = new Map(); // userId -> { count, resetAt }
const AI_FILL_WINDOW_MS = 5 * 60 * 1000;
const AI_FILL_MAX = 10;
const sharedAiFillRate = require('../lib/shared_rate_limit').createRateLimit('ai-fill');
async function aiFillRateAllow(userId) {
  if (require('../lib/shared_runtime_state').distributed()) return (await sharedAiFillRate.take(userId, AI_FILL_MAX, AI_FILL_WINDOW_MS)).allowed;
  const now = Date.now();
  if (AI_FILL_BUCKETS.size > 2000) AI_FILL_BUCKETS.clear();
  const b = AI_FILL_BUCKETS.get(userId);
  if (!b || b.resetAt <= now) {
    AI_FILL_BUCKETS.set(userId, { count: 1, resetAt: now + AI_FILL_WINDOW_MS });
    return true;
  }
  if (b.count >= AI_FILL_MAX) return false;
  b.count += 1;
  return true;
}

router.post('/ai-fill', requirePermission('ai.generate'), async (req, res) => {
  const request = responseCancellation(res);
  try {
    if (!await aiFillRateAllow(req.user.id)) {
      return res.status(429).json({ error: 'TOO_MANY_REQUESTS', message: 'AI 填充太频繁，请 5 分钟后再试' });
    }
    const { aiFillArticleTemplate } = require('../lib/wechat_ai_fill');
    const result = await aiFillArticleTemplate(
      (req.body && req.body.slots) || [],
      (req.body && req.body.brief) || '',
      { titleHint: (req.body && req.body.titleHint) || '', signal: request.signal }
    );
    res.json(result);
  } catch (e) {
    if (request.signal.aborted) return;
    const status = Number(e && e.status) || 500;
    if (status >= 500) console.error('[POST /api/wechat-compositions/ai-fill] error', e && e.stack ? e.stack : e);
    res.status(status).json({ error: e && e.message ? e.message : 'AI_FILL_FAILED' });
  } finally { request.dispose(); }
});

// POST /api/wechat-compositions  body { name, title, digest, doc, blockConfig, themeKey }
router.post('/', requirePermission('ai.generate'), async (req, res) => {
  try {
    const body = req.body || {};
    const userId = req.user.id;
    const workspace = await resolveWorkspace(req);
    const scope = workspaceUnitScope(workspace);
    const draftKind = body.draftKind || 'layout';
    if (!['content', 'layout'].includes(draftKind)) return res.status(400).json({ error: 'INVALID_DRAFT_KIND' });
    if (body.isBackup !== undefined && (typeof body.isBackup !== 'boolean' || (draftKind === 'content' && !body.isBackup))) {
      return res.status(400).json({ error: 'INVALID_BACKUP_FLAG' });
    }
    const sourceDocument = serializeSourceDocument(body.sourceDocument, draftKind);

    const name = normalizeName(body.name);
    if (name.length > MAX_NAME_LEN) {
      return res.status(400).json({ error: `name exceeds ${MAX_NAME_LEN} chars` });
    }

    const docResult = validateAndSerializeDoc(body.doc);
    if (docResult.error) return res.status(400).json({ error: docResult.error, message: docResult.message });

    const blockConfigResult = validateAndSerializeBlockConfig(body.blockConfig);
    if (blockConfigResult.error) return res.status(400).json({ error: blockConfigResult.error, message: blockConfigResult.message });

    const title = body.title !== undefined && body.title !== null ? String(body.title).trim().slice(0, MAX_TITLE_LEN) : null;
    const digest = body.digest !== undefined && body.digest !== null ? String(body.digest).trim().slice(0, MAX_DIGEST_LEN) : null;
    const themeKey = body.themeKey !== undefined && body.themeKey !== null ? String(body.themeKey).trim().slice(0, MAX_THEME_KEY_LEN) : null;

    const orgId = req.user && req.user.organization_id !== undefined && req.user.organization_id !== null
      ? Number(req.user.organization_id)
      : null;

    const previewMeta = serializePreviewMeta(body.meta, draftKind);
    if (!validCreationKey(body.clientRequestId)) return res.status(400).json({ error: 'INVALID_CREATE_REQUEST_ID' });
    const saved = await compDao.createWithinLimit(pool, {
      userId, orgId: Number.isNaN(orgId) ? null : orgId, unitId: workspace.enabled ? workspace.unitId : null,
      name, title, digest, docJson: docResult.docJson, blockConfigJson: blockConfigResult.blockConfigJson,
      themeKey, blockCount: docResult.blockCount, imageCount: docResult.imageCount, draftKind, sourceDocument, previewMeta,
      isBackup: draftKind === 'content' ? true : body.isBackup,
    }, scope, MAX_ARCHIVES_PER_USER, body.clientRequestId);
    if (!saved) return res.status(409).json({ error: 'ARCHIVE_LIMIT', limit: MAX_ARCHIVES_PER_USER });
    if (saved.creationStatus === 'unavailable') return res.status(404).json({ error: 'NOT_FOUND' });
    if (saved.creationStatus === 'deleted') return res.status(410).json({ error: 'CREATED_DOCUMENT_DELETED' });
    const receipt = { id: saved.id, name: saved.name, revision: saved.edit_revision, createdAt: saved.created_at, updatedAt: saved.updated_at };
    if (saved.creationStatus === 'changed') return res.status(409).json({ error: 'CREATE_REQUEST_CHANGED', receipt });
    if (saved.creationStatus === 'created') scheduleRehost(saved.id, userId);
    res.status(201).json(receipt);
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    if (e.status === 400) return res.status(400).json({ error: 'INVALID_CONTENT_DRAFT', message: e.message });
    if (e.status === 404) return res.status(404).json({ error: 'NOT_FOUND' });
    console.error('[POST /api/wechat-compositions] error', e && e.stack ? e.stack : e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

// GET /api/wechat-compositions/:id
router.get('/:id', requirePermission('ai.generate'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'INVALID_ID' });

    const userId = req.user.id;
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const row = await compDao.findDetailScoped(pool, { id, userId, scope });
    if (!row) return res.status(404).json({ error: 'NOT_FOUND' });

    res.json(rowToDetail(row));
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('[GET /api/wechat-compositions/:id] error', e && e.stack ? e.stack : e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

// PUT /api/wechat-compositions/:id  body 同 POST，字段全可选，只更新给到的
router.put('/:id', requirePermission('ai.generate'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'INVALID_ID' });

    const userId = req.user.id;
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const existing = await compDao.findKindsScoped(pool, { id, userId, scope });
    if (!existing) return res.status(404).json({ error: 'NOT_FOUND' });

    const body = req.body || {};
    const sets = [];
    const params = [];
    const expectedRevision = body.expectedRevision;
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      return res.status(400).json({ error: 'INVALID_REVISION' });
    }
    if (body.meta !== undefined) {
      sets.push('preview_meta = ?');
      params.push(serializePreviewMeta(body.meta, existing.draft_kind || 'layout'));
    }
    if (body.draftKind !== undefined && body.draftKind !== (existing.draft_kind || 'layout')) {
      return res.status(400).json({ error: 'DRAFT_KIND_IMMUTABLE' });
    }
    if (body.sourceDocument !== undefined) {
      sets.push('source_document = ?');
      params.push(serializeSourceDocument(body.sourceDocument, existing.draft_kind || 'layout'));
    }

    if (body.name !== undefined) {
      const name = normalizeName(body.name);
      if (name.length > MAX_NAME_LEN) {
        return res.status(400).json({ error: `name exceeds ${MAX_NAME_LEN} chars` });
      }
      sets.push('name = ?');
      params.push(name);
    }

    if (body.title !== undefined) {
      const title = body.title !== null ? String(body.title).trim().slice(0, MAX_TITLE_LEN) : null;
      sets.push('title = ?');
      params.push(title || null);
    }

    if (body.digest !== undefined) {
      const digest = body.digest !== null ? String(body.digest).trim().slice(0, MAX_DIGEST_LEN) : null;
      sets.push('digest = ?');
      params.push(digest || null);
    }

    if (body.themeKey !== undefined) {
      const themeKey = body.themeKey !== null ? String(body.themeKey).trim().slice(0, MAX_THEME_KEY_LEN) : null;
      sets.push('theme_key = ?');
      params.push(themeKey || null);
    }

    if (body.blockConfig !== undefined) {
      const blockConfigResult = validateAndSerializeBlockConfig(body.blockConfig);
      if (blockConfigResult.error) return res.status(400).json({ error: blockConfigResult.error, message: blockConfigResult.message });
      sets.push('block_config = ?');
      params.push(blockConfigResult.blockConfigJson);
    }

    if (body.doc !== undefined) {
      const docResult = validateAndSerializeDoc(body.doc);
      if (docResult.error) return res.status(400).json({ error: docResult.error, message: docResult.message });
      sets.push('doc = ?', 'block_count = ?', 'image_count = ?');
      params.push(docResult.docJson, docResult.blockCount, docResult.imageCount);
    }

    const saved = await compDao.writeArchive(pool, async conn => {
      const updated = await compDao.updateFields(conn, { id, userId, scope, sets, params, expectedRevision });
      if (!updated) return null;
      const receipt = await compDao.findSavedBrief(conn, id);
      if (!receipt) throw new Error('Missing receipt for the saved composition');
      return receipt;
    });
    if (!saved) {
      if (expectedRevision !== undefined && await compDao.findIdScoped(pool, { id, userId, scope })) {
        return res.status(409).json({ error: 'ARCHIVE_CHANGED' });
      }
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    if (body.doc !== undefined) scheduleRehost(id, userId); // doc 有更新才后台固化图片
    res.json({ id: saved.id, name: saved.name, revision: saved.edit_revision, updatedAt: saved.updated_at });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    if (e.status === 400) return res.status(400).json({ error: 'INVALID_CONTENT_DRAFT', message: e.message });
    console.error('[PUT /api/wechat-compositions/:id] error', e && e.stack ? e.stack : e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

// DELETE /api/wechat-compositions/:id
router.delete('/:id', requirePermission('ai.generate'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'INVALID_ID' });

    const userId = req.user.id;
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const row = await compDao.findIdScoped(pool, { id, userId, scope });
    if (!row) return res.status(404).json({ error: 'NOT_FOUND' });

    await compDao.deleteComposition(pool, { id, userId });
    res.json({ ok: true });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('[DELETE /api/wechat-compositions/:id] error', e && e.stack ? e.stack : e);
    res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

module.exports = router;
// 单测用：验证存档清洗不会丢掉 observed 组图的模板/分组字段。
module.exports.sanitizeDoc = sanitizeDoc;
