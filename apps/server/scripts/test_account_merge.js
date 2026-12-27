const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mergeAccounts, preview } = require('../lib/account_merge');
const { transferNewsOwnership, deleteUserNewsReceipts } = require('../lib/account_ownership');
const { mergeReviewNumber } = require('../lib/iam_profile_links');

const user = (id, extra = {}) => ({ id, name: '用户' + id, email: `u${id}@example.edu`, student_no: 'v-' + id,
  role: 'admin', organization_id: 2, active_unit_id: null, password_hash: 'hash', ...extra });

function fake({ users = {}, faces = [], dedupe = 0, identityConflict = false, reviewSource = '', disabled = false, retireError,
  publicationError, publicationWriteError, blockedPublication } = {}) {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('news_publications')) {
      if (publicationError) throw publicationError;
      if (sql.startsWith('SELECT src.')) return [blockedPublication ? [blockedPublication] : []];
      if (sql.startsWith('UPDATE') && publicationWriteError) throw publicationWriteError;
    }
    if (/SELECT COUNT\(\*\) AS n/.test(sql)) return [[{ n: 3 }]];
    if (/FROM users WHERE id = \?/.test(sql)) { const row = users[params[0]]; return [row ? [row] : []]; }
    if (sql.startsWith('SELECT source_key FROM iam_login_identities')) return [reviewSource ? [{ source_key: reviewSource }] : []];
    if (sql.startsWith('SELECT disabled FROM iam_user_state')) return [[{ disabled: Number(disabled) }]];
    if (retireError && sql.startsWith('INSERT INTO iam_user_state')) throw retireError;
    if (/FROM face_search_grants WHERE user_id = \?$/.test(sql)) return [faces.filter(f => f.user_id === params[0])];
    if (/FROM face_search_grants WHERE user_id = \? AND organization_id = \?/.test(sql)) {
      return [faces.filter(f => f.user_id === params[0] && f.organization_id === params[1])];
    }
    if (/^UPDATE IGNORE/.test(sql)) return [{ affectedRows: 1 }];
    if (identityConflict && sql.startsWith('UPDATE iam_login_identities')) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
    if (/^DELETE/.test(sql)) return [{ affectedRows: dedupe }];
    return [{ affectedRows: 1 }];
  };
  const conn = { query, beginTransaction: async () => calls.push({ sql: 'BEGIN' }),
    commit: async () => calls.push({ sql: 'COMMIT' }), rollback: async () => calls.push({ sql: 'ROLLBACK' }), release() {} };
  return { calls, db: { query, getConnection: async () => conn } };
}

test('合并拒绝同一账号与超级管理员', async () => {
  const { db } = fake({ users: { 1: user(1), 2: user(2, { role: 'superadmin' }) } });
  await assert.rejects(mergeAccounts(db, 9, 1, 1), /不能把账号合并到自己/);
  await assert.rejects(mergeAccounts(db, 9, 1, 2), (e) => e.code === 'PROTECTED_SUPERADMIN');
  await assert.rejects(mergeAccounts(db, 9, 1, 3), (e) => e.code === 'USER_NOT_FOUND');
});

test('合并把归属、成员关系、IAM 身份转到保留账号并退役来源账号', async () => {
  const { db, calls } = fake({ users: { 1: user(1), 2: user(2) }, dedupe: 2 });
  const result = await mergeAccounts(db, 9, 1, 2);
  assert.equal(result.source.id, 1);
  assert.equal(result.target.id, 2);
  assert.ok(result.moved['projects.admin_id'] >= 1);
  assert.equal(result.moved['news_publications.created_by'], 1);
  assert.ok(calls.some(c => c.sql === 'COMMIT'));
  assert.ok(calls.some(c => /UPDATE IGNORE organization_unit_memberships/.test(c.sql)), '成员关系需要去重转移');
  assert.ok(calls.some(c => /UPDATE iam_login_identities/.test(c.sql)), 'IAM 登录身份需要改绑');
  const retire = calls.find(c => /UPDATE users SET student_no = CONCAT\('merged-'/.test(c.sql));
  assert.ok(retire, '来源账号需要退役');
  assert.deepEqual(retire.params, [1]);
  assert.ok(calls.some(c => /disabled = 1/.test(c.sql)), '来源账号需要停用');
  assert.equal(result.moved['user_favorites.user_id.deduped'], 2);
});

test('017 未安装时仍可预览和合并，其他稿库错误必须中止', async () => {
  const users = { 1: user(1), 2: user(2) };
  const { db } = fake({ users, publicationError: { code: 'ER_NO_SUCH_TABLE' } });
  const info = await preview(db, 1, 2);
  assert.equal(info.blocked, null);
  assert.equal(info.moving['news_publications.created_by'], undefined);
  assert.equal(info.targetExisting['news_publications.created_by'], undefined);
  assert.equal((await mergeAccounts(db, 9, 1, 2)).moved['news_publications.created_by'], undefined);

  const broken = fake({ users, publicationError: { code: 'ER_BAD_FIELD_ERROR' } });
  await assert.rejects(preview(broken.db, 1, 2), { code: 'ER_BAD_FIELD_ERROR' });
  await assert.rejects(mergeAccounts(broken.db, 9, 1, 2), { code: 'ER_BAD_FIELD_ERROR' });
  assert.equal(broken.calls.at(-1).sql, 'ROLLBACK');
});

test('017 预览列出两侧稿件，写入时新增的唯一键冲突返回 409 并回滚', async () => {
  const { db, calls } = fake({ users: { 1: user(1), 2: user(2) }, publicationWriteError: { code: 'ER_DUP_ENTRY' } });
  const info = await preview(db, 1, 2);
  assert.equal(info.blocked, null);
  assert.equal(info.moving['news_publications.created_by'], 3);
  assert.equal(info.targetExisting['news_publications.created_by'], 3);
  await assert.rejects(mergeAccounts(db, 9, 1, 2), { code: 'NEWS_PUBLICATION_MERGE_CONFLICT', status: 409 });
  assert.equal(calls.at(-1).sql, 'ROLLBACK');
  assert.ok(!calls.some(c => /DELETE|UPDATE IGNORE|UPDATE users|COMMIT/.test(c.sql)));
});

test('017 个人稿件重叠或组织不匹配时，预览和执行均明确阻止合并', async () => {
  for (const [org, code] of [[2, 'NEWS_PUBLICATION_MERGE_CONFLICT'], [3, 'NEWS_PUBLICATION_SCOPE_CONFLICT']]) {
    const { db, calls } = fake({ users: { 1: user(1), 2: user(2) }, blockedPublication: { organization_id: org } });
    assert.equal((await preview(db, 1, 2)).blockedCode, code);
    await assert.rejects(mergeAccounts(db, 9, 1, 2), { code, status: 409 });
    assert.equal(calls.at(-1).sql, 'ROLLBACK');
    assert.ok(!calls.some(c => /^(UPDATE|DELETE|INSERT)/.test(c.sql.trim())));
  }
});

test('017 销户切换的任务移交和回执清理不转授稿件权限、不删稿', async () => {
  const { db, calls } = fake();
  await transferNewsOwnership(db, { sourceId: 1, targetId: 2, organizationId: 2 });
  await deleteUserNewsReceipts(db, [1]);
  assert.ok(!calls.some(c => c.sql.includes('news_publications')));
});

test('a conflicting IAM target aborts the entire merge and does not retire the source', async () => {
  const { db, calls } = fake({ users: { 1: user(1), 2: user(2) }, identityConflict: true });
  await assert.rejects(mergeAccounts(db, 9, 1, 2), { code: 'IAM_MERGE_IDENTITY_CONFLICT', status: 409 });
  assert.ok(calls.some(c => c.sql === 'ROLLBACK'));
  assert.ok(!calls.some(c => c.sql === 'COMMIT' || c.sql.includes("CONCAT('merged-'")));
});

test('a review account can only be merged into the verified original account', async () => {
  const reviewSource = 'fixture-campus';
  const users = { 1: user(1, { student_no: mergeReviewNumber(reviewSource, 2), role: 'visitor' }),
    2: user(2), 3: user(3) };
  const { db, calls } = fake({ users, reviewSource });
  assert.equal((await preview(db, 1, 3)).blockedCode, 'IAM_MERGE_TARGET_MISMATCH');
  assert.equal((await preview(db, 2, 1)).blockedCode, 'IAM_MERGE_KEEP_LEGACY');
  await assert.rejects(mergeAccounts(db, 9, 1, 3), { code: 'IAM_MERGE_TARGET_MISMATCH' });
  assert.ok(!calls.some(c => c.sql.startsWith('UPDATE')));
  const blocked = fake({ users, reviewSource, disabled: true });
  await assert.rejects(mergeAccounts(blocked.db, 9, 1, 2), { code: 'IAM_MERGE_TARGET_DISABLED' });
  const result = await mergeAccounts(db, 9, 1, 2);
  assert.equal(result.target.id, 2);
  assert.equal(result.moved['iam_login_identities.user_id'], 1);
});

test('预览返回转移条数并标出被阻止的原因', async () => {
  const { db } = fake({ users: { 1: user(1), 2: user(2, { role: 'superadmin' }) } });
  const info = await preview(db, 1, 2);
  assert.equal(info.source.id, 1);
  assert.equal(info.target.id, 2);
  assert.match(info.blocked, /超级管理员/);
});

test('来源账号停用失败时回滚归并', async () => {
  const retireError = Error('fixture retirement failure');
  const { db, calls } = fake({ users: { 1: user(1), 2: user(2) }, retireError });
  await assert.rejects(mergeAccounts(db, 9, 1, 2), retireError);
  assert.ok(calls.some(c => c.sql === 'ROLLBACK'));
  assert.ok(!calls.some(c => c.sql === 'COMMIT'));
});
