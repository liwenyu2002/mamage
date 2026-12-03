const { createEditorDocument } = require('./editor_creation');
const { withTransaction } = require('../db_transaction');
// 公众号排版作品（wechat_compositions）dao。权限与错误码留在 routes/wechat_compositions.js。
const SUMMARY_COLUMNS = 'id, name, title, draft_kind, is_backup, block_count, image_count, created_at, updated_at';

async function findDoc(db, { id, userId }) {
  const [rows] = await db.query(
    'SELECT doc FROM wechat_compositions WHERE id = ? AND user_id = ? LIMIT 1', [id, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function saveDoc(db, { id, userId, expectedDoc, docJson }) {
  // A user can edit again while background image hosting is still in flight.
  const [result] = await db.query(
    'UPDATE wechat_compositions SET doc = ?, updated_at = updated_at WHERE id = ? AND user_id = ? AND CAST(doc AS BINARY) = CAST(? AS BINARY)',
    [docJson, id, userId, expectedDoc]);
  return result.affectedRows === 1;
}

async function listForUser(db, { userId, scope }) {
  const [rows] = await db.query(
    `SELECT ${SUMMARY_COLUMNS} FROM wechat_compositions WHERE user_id = ?${scope.sql} ORDER BY updated_at DESC`,
    [userId, ...scope.params]);
  return rows || [];
}

async function countForUser(db, { userId, scope }) {
  const [[row]] = await db.query(
    `SELECT COUNT(*) AS cnt FROM wechat_compositions WHERE user_id = ?${scope.sql}`, [userId, ...scope.params]);
  return Number(row && row.cnt) || 0;
}

async function insertComposition(db, row) {
  const [result] = await db.query(
    `INSERT INTO wechat_compositions
       (user_id, org_id, unit_id, name, title, digest, doc, block_config, theme_key, block_count, image_count, draft_kind, source_document, preview_meta, is_backup, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [row.userId, row.orgId, row.unitId, row.name, row.title, row.digest, row.docJson, row.blockConfigJson,
      row.themeKey, row.blockCount, row.imageCount, row.draftKind, row.sourceDocument, row.previewMeta, row.isBackup ?? null]);
  return result;
}

async function findSummary(db, id) {
  const [rows] = await db.query(
    'SELECT id, name, created_at, updated_at, edit_revision FROM wechat_compositions WHERE id = ? LIMIT 1', [id]);
  return rows && rows.length ? rows[0] : null;
}

async function findFull(db, { id, userId }) {
  const [rows] = await db.query(
    'SELECT * FROM wechat_compositions WHERE id = ? AND user_id = ? LIMIT 1', [id, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function deleteComposition(db, { id, userId }) {
  const [result] = await db.query('DELETE FROM wechat_compositions WHERE id = ? AND user_id = ?', [id, userId]);
  return Number(result && result.affectedRows) || 0;
}

module.exports = {
  findDoc, saveDoc, listForUser, countForUser, insertComposition, findSummary, findFull, deleteComposition,
};

async function findDetailScoped(db, { id, userId, scope }) {
  const [rows] = await db.query(
    `SELECT * FROM wechat_compositions WHERE id = ? AND user_id = ?${scope.sql} LIMIT 1`, [id, userId, ...scope.params]);
  return rows && rows.length ? rows[0] : null;
}

async function findKindsScoped(db, { id, userId, scope }) {
  const [rows] = await db.query(
    `SELECT id, draft_kind, edit_revision FROM wechat_compositions WHERE id = ? AND user_id = ?${scope.sql} LIMIT 1`,
    [id, userId, ...scope.params]);
  return rows && rows.length ? rows[0] : null;
}

async function updateFields(db, { id, userId, scope, sets, params, expectedRevision }) {
  const check = expectedRevision == null ? '' : ' AND edit_revision = ?';
  const [result] = await db.query(
    `UPDATE wechat_compositions SET ${[...sets, 'edit_revision = edit_revision + 1'].join(', ')}, updated_at = NOW()
     WHERE id = ? AND user_id = ?${scope.sql}${check}`,
    [...params, id, userId, ...scope.params, ...(expectedRevision == null ? [] : [expectedRevision])]);
  return result.affectedRows === 1;
}

async function findSavedBrief(db, id) {
  const [rows] = await db.query('SELECT id, name, updated_at, edit_revision FROM wechat_compositions WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}

function createWithinLimit(pool, row, scope, limit, requestId) {
  return createEditorDocument(pool, { kind: 'wechat', row, requestId,
    exists: (db, id) => findIdScoped(db, { id, userId: row.userId, scope }),
    create: async db => {
      if (await countForUser(db, { userId: row.userId, scope }) >= limit) return null;
      const result = await insertComposition(db, row);
      const saved = await findSummary(db, result.insertId);
      if (!saved) throw new Error('Missing receipt for the new composition');
      return saved;
    },
  });
}

async function findIdScoped(db, { id, userId, scope }) {
  const [rows] = await db.query(
    `SELECT id FROM wechat_compositions WHERE id = ? AND user_id = ?${scope.sql} LIMIT 1`,
    [id, userId, ...scope.params]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findDetailScoped = findDetailScoped;
module.exports.findKindsScoped = findKindsScoped;
module.exports.updateFields = updateFields;
module.exports.writeArchive = withTransaction;
module.exports.createWithinLimit = createWithinLimit;
module.exports.findSavedBrief = findSavedBrief;
module.exports.findIdScoped = findIdScoped;
