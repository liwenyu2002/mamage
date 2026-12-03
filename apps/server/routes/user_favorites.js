const { parseRecordId } = require('../lib/record_id');
const { withTransaction } = require('../lib/db_transaction');
const { readJsonColumn } = require('../lib/json_column');
const { sanitizeHtmlTemplate } = require('../lib/wechat_html_template');
// routes/user_favorites.js
// 用户个人收藏（样式块/照片）：与 wechat_style_blocks（组织级样式库）解耦，
// 全部按 req.user.id 隔离，一用户一份收藏；styleBlock 收藏落 payload 快照，
// 删除原块后收藏仍可渲染。全部接口要求 ai.generate 权限。
// 挂载于 app.js: app.use('/api/favorites', require('./routes/user_favorites'))
const express = require('express');
const router = express.Router();
const favDao = require('../lib/queries/user_favorites');
const { pool } = require('../db');
const { requirePermission } = require('../lib/permissions');
const { workspaceUnitScope, resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');

// snippet=画布框选收藏的元素片段（payload.blocks 是 DocBlock 数组,可原样再插入画布）
const ALLOWED_KINDS = new Set(['styleBlock', 'photo', 'snippet']);
const MAX_REF_KEY_LEN = 64;
const MAX_PAYLOAD_BYTES = 32 * 1024; // 32KB（styleBlock/photo）
// 片段可含整段导入的 raw 富 HTML,更可能含图片编辑器导出的 data URL（单张 1280px JPEG ~200-400KB,
// 多张叠加轻松超 256KB）——放宽到 2MB 避免常态化 413（与手机预览 html 上限同量级）。
const MAX_SNIPPET_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FAVORITES_PER_KIND = 200;

function rowToFavorite(row) {
  return {
    id: row.id,
    kind: row.kind,
    refKey: row.ref_key,
    payload: readJsonColumn(row.payload, null),
    createdAt: row.created_at,
  };
}

// A comma-separated kind filter can combine lightweight types. Paged readers continue with nextCursor.
router.get('/', requirePermission('ai.generate'), async (req, res) => {
  try {
    const kind = req.query.kind;
    const kinds = typeof kind === 'string' ? [...new Set(kind.split(','))] : [];
    if (kind !== undefined && (!kinds.length || kinds.some(value => !ALLOWED_KINDS.has(value)))) {
      return res.status(400).json({ code: 4001, message: 'kind invalid' });
    }
    const paged = req.query.limit !== undefined || req.query.cursor !== undefined;
    const limit = paged ? parseRecordId(req.query.limit ?? 20) : MAX_FAVORITES_PER_KIND * (kinds.length || ALLOWED_KINDS.size);
    const cursor = parseRecordId(req.query.cursor);
    if (!limit || (paged && limit > 100) || (req.query.cursor && !cursor)) {
      return res.status(400).json({ code: 4001, message: 'invalid favorites page' });
    }
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const rows = await favDao.listForUser(pool, { userId: req.user.id, scope, kinds, cursor, paged, limit: limit + (paged ? 1 : 0) });
    const hasMore = rows.length > limit;
    const favorites = rows.slice(0, limit).map(rowToFavorite);
    res.json({ favorites, ...(paged ? { hasMore, nextCursor: hasMore ? favorites.at(-1).id : null } : {}) });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('GET /api/favorites error', e);
    res.status(500).json({ code: 5000, message: 'Internal server error' });
  }
});

// POST /api/favorites  body: { kind, refKey, payload }
// 重复收藏（唯一键 uq_user_kind_ref 冲突）幂等返回既有行，状态码 200；新建返回 201。
router.post('/', requirePermission('ai.generate'), async (req, res) => {
  try {
    const body = req.body || {};
    const kind = body.kind;
    if (!ALLOWED_KINDS.has(kind)) {
      return res.status(400).json({ code: 4001, message: 'kind invalid' });
    }

    const refKey = String(body.refKey || '').trim();
    if (!refKey || refKey.length > MAX_REF_KEY_LEN) {
      return res.status(400).json({ code: 4002, message: `refKey is required (max ${MAX_REF_KEY_LEN} chars)` });
    }

    let payload = body.payload;
    let payloadJson = null; // mysql2 的 `?` 占位符对普通对象会展开成 `k = v, ...`（SET 子句语法），不是 JSON 字符串，
    // 所以 INSERT 必须显式传已 JSON.stringify 的字符串，交给 JSON 列类型自行解析入库。
    if (payload !== undefined && payload !== null) {
      if (typeof payload !== 'object' || Array.isArray(payload)) {
        return res.status(400).json({ code: 4003, message: 'payload must be an object' });
      }
      // htmlTemplate 可能来自客户端自建的样式块收藏，落库前必须过一遍白名单剥离
      if (typeof payload.htmlTemplate === 'string') {
        payload = { ...payload, htmlTemplate: sanitizeHtmlTemplate(payload.htmlTemplate) };
      }
      // snippet：payload.blocks 是 DocBlock 数组，其中 raw/para 块的 html 同样落库前清洗
      if (kind === 'snippet' && Array.isArray(payload.blocks)) {
        payload = {
          ...payload,
          blocks: payload.blocks.map((b) => (
            b && typeof b.html === 'string' ? { ...b, html: sanitizeHtmlTemplate(b.html) } : b
          )),
        };
      }
      try {
        payloadJson = JSON.stringify(payload);
      } catch (e) {
        return res.status(400).json({ code: 4003, message: 'payload must be JSON-serializable' });
      }
      const cap = kind === 'snippet' ? MAX_SNIPPET_PAYLOAD_BYTES : MAX_PAYLOAD_BYTES;
      if (Buffer.byteLength(payloadJson, 'utf8') > cap) {
        return res.status(413).json({ code: 4133, message: `payload exceeds ${cap} bytes` });
      }
    }

    const userId = req.user.id;
    const workspace = await resolveWorkspace(req);
    const scope = workspaceUnitScope(workspace);

    const saved = await withTransaction(pool, conn => favDao.saveWithinLimit(conn, {
      userId, scope, unitId: workspace.enabled ? workspace.unitId : null, kind, refKey, payloadJson,
    }, MAX_FAVORITES_PER_KIND));
    if (!saved) return res.status(413).json({ code: 4134, message: `此类收藏已达到 ${MAX_FAVORITES_PER_KIND} 项上限` });
    res.status(saved.created ? 201 : 200).json({ favorite: rowToFavorite(saved.row) });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('POST /api/favorites error', e);
    res.status(500).json({ code: 5000, message: 'Internal server error' });
  }
});

// DELETE /api/favorites/:id  仅本人行可删，他人/不存在一律 404（不暴露"存在但无权"）
router.delete('/:id', requirePermission('ai.generate'), async (req, res) => {
  try {
    const id = parseRecordId(req.params.id);
    if (!id) return res.status(400).json({ code: 4001, message: 'invalid id' });

    const userId = req.user.id;
    const scope = workspaceUnitScope(await resolveWorkspace(req));
    const owned = await favDao.findOwnedId(pool, { id, userId, scope });
    if (!owned) return res.status(404).json({ code: 4041, message: 'favorite not found' });

    await favDao.deleteFavorite(pool, id);
    res.json({ deleted: true, id });
  } catch (e) {
    if (sendWorkspaceError(res, e)) return;
    console.error('DELETE /api/favorites/:id error', e);
    res.status(500).json({ code: 5000, message: 'Internal server error' });
  }
});

module.exports = router;
