const { createHash } = require('node:crypto');
const { withTransaction } = require('../db_transaction');
const { readJsonColumn } = require('../json_column');

function validCreationKey(id) {
  return id === undefined || typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

// Hold the owner's lock through receipt lookup, capacity check and insertion.
// A deleted document keeps its receipt so an old retry cannot recreate it.
function createEditorDocument(pool, { kind, row, requestId, create, exists }) {
  const args = [row.userId, kind, requestId];
  const hash = requestId && createHash('sha256').update(JSON.stringify(row)).digest('hex');
  return withTransaction(pool, async conn => {
    const [owners] = await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [row.userId]);
    if (!owners.length) throw Object.assign(new Error('用户已不存在'), { status: 404 });
    if (requestId) {
      const [rows] = await conn.query(
        'SELECT unit_id, request_hash, receipt FROM editor_creation_receipts WHERE user_id = ? AND editor_kind = ? AND client_request_id = ?', args);
      if (rows.length) {
        const previous = rows[0];
        if (previous.unit_id !== row.unitId) return { creationStatus: 'unavailable' };
        const receipt = readJsonColumn(previous.receipt, null);
        if (!receipt?.id) throw new Error('Stored creation receipt is invalid');
        if (!await exists(conn, receipt.id)) return { creationStatus: 'deleted' };
        return { ...receipt, creationStatus: hash === previous.request_hash ? 'replayed' : 'changed' };
      }
    }
    const saved = await create(conn);
    if (!saved) return null;
    if (requestId) await conn.query(
      'INSERT INTO editor_creation_receipts (user_id, editor_kind, client_request_id, unit_id, request_hash, receipt) VALUES (?, ?, ?, ?, ?, ?)',
      [...args, row.unitId, hash, JSON.stringify(saved)]);
    return { ...saved, creationStatus: 'created' };
  });
}

module.exports = { createEditorDocument, validCreationKey };
