const assert = require('node:assert/strict');
const { test } = require('node:test');

const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: { pool: {} } };
const { assertNewsSourceAccess, evidenceFor } = require('../lib/news_activity_evidence');

test('six confirmed reports use one scoped metadata read and one scoped archive read', async () => {
  const workspace = { enabled: true, orgId: 10, unitId: 20, userId: 7, role: 'contributor' };
  const scope = '10:20';
  const refs = Array.from({ length: 6 }, (_, i) => ({
    eventId: 1, assetId: i + 10, url: 'https://example.invalid/report-' + i,
  }));
  const rows = refs.map((ref, i) => ({
    id: ref.assetId, eventId: ref.eventId, url: ref.url, title: '报道 ' + i, summary: '存档摘要', stale: i === 0,
  }));
  const archiveText = '合成报道原文。'.repeat(5000);
  const ids = refs.map(ref => ref.assetId);
  const reads = [];
  let visible = true;
  const db = { async query(sql, params) {
    if (sql.includes('visible ON visible.id=e.id')) {
      assert.equal(params[0], scope);
      assert.deepEqual(params.at(-1), ids);
      reads.push('reference ACL');
      return [rows];
    }
    if (sql.includes('SELECT e.id AS eventId')) {
      reads.push('event ACL');
      return [visible ? [{
        eventId: 1, eventName: '活动', eventDate: '2026-06-20', id: 2, name: '相册', bindingCount: 1, detached: 0,
      }] : []];
    }
    assert.match(sql, /e\.scope_key=\? AND e\.id=\? AND a\.state='linked'/);
    assert.match(sql, /a\.id IN \(\?\)/);
    assert.deepEqual(params, [scope, 1, ids]);
    if (sql.includes('AS archiveText')) {
      reads.push('batched archive');
      assert.match(sql, /a\.id AS assetId/);
      return [[...rows].reverse().map(row => ({
        assetId: row.id, url: row.url, archiveText: row.id === 15 ? null : archiveText,
        revisionText: row.id === 15 ? '锁定版本正文。' : '不应覆盖存档',
      }))];
    }
    reads.push('selected metadata');
    return [rows];
  } };

  await assertNewsSourceAccess(db, workspace, { activitySources: refs });
  const evidence = await evidenceFor(db, { workspace, scope }, refs, []);
  assert.deepEqual(reads, ['reference ACL', 'event ACL', 'selected metadata', 'batched archive']);
  assert.deepEqual(evidence.reports.map(report => report.assetId), ids);
  assert.equal(evidence.incomplete, false);
  assert.equal(evidence.reports[0].stale, true);
  assert.equal(evidence.reports[0].partial, true);
  assert.equal(evidence.reports[0].text.length, 20000);
  assert.equal(evidence.reports.at(-1).text, '锁定版本正文。');

  reads.length = 0;
  visible = false;
  await assert.rejects(evidenceFor(db, { workspace, scope }, refs, []), { status: 404 });
  assert.deepEqual(reads, ['event ACL']);
});
