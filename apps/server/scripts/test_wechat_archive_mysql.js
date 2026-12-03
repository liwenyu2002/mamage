const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pool } = require('../db');
const archives = require('../lib/queries/wechat_compositions');

async function main() {
  assert.ok(process.env.DB_NAME?.endsWith('_workspace_test'), 'Use the isolated workspace database');
  assert.equal(process.env.DB_HOST, '127.0.0.1');
  const scope = { sql: ' AND unit_id IS NULL', params: [] };
  let orgId, userId;
  try {
    const [org] = await pool.query('INSERT INTO organizations(name) VALUES (?)', ['隔离推文测试']);
    orgId = org.insertId;
    const [user] = await pool.query('INSERT INTO users (student_no, organization_id) VALUES (?, ?)', ['archive-' + randomUUID().slice(0, 18), orgId]);
    userId = user.insertId;
    const first = '[{"uid":"a","html":"<p>campus A</p>"}]';
    const edited = first.replace('campus A', 'Campus A');
    const hosted = first.replace('campus A', 'archived image');
    const row = { userId, orgId, unitId: null, name: '测试推文', title: '活动', digest: '',
      docJson: first, blockConfigJson: null, themeKey: null, blockCount: 1, imageCount: 0,
      draftKind: 'layout', isBackup: false, sourceDocument: null, previewMeta: JSON.stringify({ author: '编辑部' }) };
    // Save the same owner's last available slot concurrently using independent connections.
    const receipts = await Promise.all(Array.from({ length: 5 }, () => archives.createWithinLimit(pool, row, scope, 1)));
    assert.equal(receipts.filter(Boolean).length, 1);
    const { id, edit_revision: revision } = receipts.find(Boolean);
    const key = { id, userId, scope };
    const pending = await archives.findDoc(pool, key);
    const update = (text, expectedRevision) => archives.writeArchive(pool, conn => archives.updateFields(conn, {
      ...key, sets: ['doc = ?'], params: [text], expectedRevision,
    }));
    const concurrent = await Promise.all([update(edited, revision), update(edited, revision)]);
    assert.deepEqual(concurrent.sort(), [false, true]);
    const saveResult = expectedDoc => archives.saveDoc(pool, { id, userId, expectedDoc, docJson: hosted });
    assert.equal(await saveResult(pending.doc), false);
    assert.equal((await archives.findDoc(pool, key)).doc, edited, 'A delayed image rewrite must preserve even a case-only edit');
    assert.equal(await saveResult(edited), true);
    assert.equal(await saveResult(edited), false);
    const detail = await archives.findDetailScoped(pool, key);
    assert.equal(detail.doc, hosted);
    assert.equal(detail.is_backup, 0);
    assert.equal(detail.edit_revision, revision + 1, 'Background image hosting does not advance the user edit revision');
    assert.equal(detail.preview_meta.author, '编辑部');
    assert.equal(await archives.updateFields(pool, { ...key, scope: { sql: ' AND unit_id = ?', params: [42] },
      sets: ['title = ?'], params: ['不可见范围'], expectedRevision: detail.edit_revision }), false);
    const failingPool = { async getConnection() {
      const conn = await pool.getConnection();
      return { beginTransaction: () => conn.beginTransaction(), commit: () => conn.commit(),
        rollback: () => conn.rollback(), release: () => conn.release(), query: (sql, params) => {
          if (sql.startsWith('SELECT id, name, created_at')) throw new Error('simulated receipt failure');
          return conn.query(sql, params);
        } };
    } };
    await assert.rejects(archives.createWithinLimit(failingPool, row, scope, 3), /simulated receipt failure/);
    assert.equal(await archives.countForUser(pool, { userId, scope }), 1);
    const clientRequestId = randomUUID();
    const attempts = await Promise.all(Array.from({ length: 5 }, () =>
      archives.createWithinLimit(pool, row, scope, 2, clientRequestId)));
    assert.ok(attempts.every(Boolean), 'all retries receive the same archive even at the limit');
    assert.equal(new Set(attempts.map(x => x.id)).size, 1);
    assert.equal(attempts.filter(x => x.creationStatus === 'created').length, 1);
    const original = attempts[0];
    assert.equal(await archives.updateFields(pool, { id: original.id, userId, scope,
      sets: ['title = ?'], params: ['同事后来的编辑'], expectedRevision: original.edit_revision }), true);
    const replay = await archives.createWithinLimit(pool, row, scope, 2, clientRequestId);
    assert.equal(replay.edit_revision, original.edit_revision);
    const changed = await archives.createWithinLimit(pool, { ...row, name: '改名' }, scope, 2, clientRequestId);
    assert.equal(changed.creationStatus, 'changed');
    assert.equal(changed.edit_revision, original.edit_revision);
    assert.equal((await archives.findFull(pool, { id: original.id, userId })).title, '同事后来的编辑');
    await archives.deleteComposition(pool, { id: original.id, userId });
    const deleted = await archives.createWithinLimit(pool, row, scope, 2, clientRequestId);
    assert.equal(deleted.creationStatus, 'deleted');
    assert.equal(await archives.countForUser(pool, { userId, scope }), 1, 'a replay cannot recreate a deleted archive');
    console.log('Concurrent archive limits, revision conflicts, background rewrites and receipt rollback passed.');
  } finally {
    if (userId) {
      await pool.query('DELETE FROM wechat_compositions WHERE user_id = ?', [userId]);
      await pool.query('DELETE FROM users WHERE id = ?', [userId]);
    }
    if (orgId) await pool.query('DELETE FROM organizations WHERE id = ?', [orgId]);
    await pool.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
