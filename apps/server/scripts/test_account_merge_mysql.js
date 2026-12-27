const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { assertSession } = require('../lib/iam_account_guard');
const { mergeAccounts, preview } = require('../lib/account_merge');
const { deleteUserNewsReceipts } = require('../lib/account_ownership');
const news = require('../lib/queries/ai_news');
const publications = require('../lib/queries/news_publications');
const upload = require('../lib/queries/upload');

const server = path.resolve(__dirname, '..');
const execute = promisify(execFile);
async function setup(t) {
  const options = mysqlFixtureOptions();
  assert.ok(!fs.existsSync(path.join(server, '.env')), 'Use a checkout without apps/server/.env');
  const pool = mysql.createPool(options);
  t.after(() => pool.end());
  const [[fixture]] = await pool.query(`SELECT DATABASE() AS name, CURRENT_USER() AS account,
    (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()) AS tables`);
  assert.equal(fixture.name, options.database);
  assert.equal(fixture.account, options.user + '@%');
  assert.equal(Number(fixture.tables), 0, 'Expected a newly created disposable schema');
  await pool.query(fs.readFileSync(path.join(server, 'db/mamage_schema_only.sql'), 'utf8'));
  await execute(process.execPath, [require.resolve('./run_migrations')], {
    cwd: server, timeout: 25000, env: { ...process.env, DB_CONNECTION_LIMIT: '1' },
  });
  return pool;
}

test('009–011 and 017 merge preserves history and replays under their proper owners', { timeout: 60000 }, async t => {
  const db = await setup(t);
  await db.query(`INSERT INTO organizations(id,name) VALUES (1,'fixture'),(2,'historical fixture');
    INSERT INTO users(id,student_no,role,organization_id) VALUES (101,'fixture-a','admin',1),(102,'fixture-b','admin',1);
    INSERT INTO ai_job_batches(id,user_id,organization_id,client_request_id,form_snapshot)
      VALUES (201,101,1,'same-batch',JSON_OBJECT('title','source')),
             (202,102,1,'same-batch',JSON_OBJECT('title','target')),
             (203,101,1,'source-key',JSON_OBJECT('title','kept')),
             (204,101,2,'foreign-key',JSON_OBJECT('title','historical'))`);
  const makeJob = async (userId, requestKey, organizationId = 1, unitId = null) => {
    const { insertId } = await news.insertJob(db, { userId, organizationId, unitId, prompt: 'synthetic', clientRequestId: requestKey });
    return insertId;
  };
  const receipt = (userId, requestKey, jobId, organizationId = 1, unitId = null) => news.insertNewsJobReceipt(db, {
    userId, requestKey, jobId, organizationId, unitId, operation: 'generate', requestHash: 'a'.repeat(64),
  });
  const get = (userId, requestKey) => news.findNewsJobReceipt(db, { userId, requestKey, operation: 'generate' });
  const safe = await makeJob(101, 'new-replay', 1, 17);
  const from = await makeJob(101, 'same-job');
  const prior = await makeJob(102, 'same-job');
  await makeJob(102, 'RESERVED-LEGACY');
  const reserved = await makeJob(101, 'reserved-legacy');
  const foreign = await makeJob(101, 'foreign-job', 2);
  for (const args of [[101,'new-replay',safe,1,17], [101,'same-job',from], [102,'same-job',prior],
    [101,'reserved-legacy',reserved], [101,'foreign-job',foreign,2]]) {
    await receipt(...args);
  }
  await news.insertNewsJobReceipt(db, { userId:101, requestKey:'retry-replay', jobId:safe, organizationId:1, unitId:17,
    operation:'retry', requestHash:'b'.repeat(64) });
  const result = await mergeAccounts(db, 999, 101, 102);
  assert.equal(result.moved['ai_news_job_receipts.user_id'], 2);
  const [batches] = await db.query(`SELECT id,user_id,organization_id,client_request_id,JSON_UNQUOTE(form_snapshot->'$.title') AS title
    FROM ai_job_batches ORDER BY id`);
  assert.deepEqual(batches.map(row => Object.values(row)), [
    [201,102,1,null,'source'], [202,102,1,'same-batch','target'],
    [203,102,1,'source-key','kept'], [204,102,2,null,'historical'],
  ]);
  const replay = await get(102,'new-replay');
  assert.equal(replay.job_id, safe);
  assert.equal(replay.unit_id, 17);
  const retry = await news.findNewsJobReceipt(db, { userId:102, requestKey:'retry-replay', operation:'retry' });
  assert.equal(retry.job_id, safe);
  assert.equal(retry.request_hash, 'b'.repeat(64));
  assert.equal((await news.findJob(db, safe)).user_id, 102);
  assert.equal((await get(102,'same-job')).job_id, prior);
  assert.equal((await get(101,'same-job')).job_id, from);
  assert.equal(await get(102,'reserved-legacy'), undefined);
  assert.equal(await news.hasLegacyGenerateKey(db, { userId:102, requestKey:'reserved-legacy' }), true);
  assert.equal(await get(102,'foreign-job'), undefined);
  assert.equal((await news.findJob(db, foreign)).organization_id, 2);

  await deleteUserNewsReceipts(db,[101]);
  await deleteUserNewsReceipts(db,[101]);
  assert.equal(await get(101,'same-job'), undefined);
  assert.equal((await get(102,'same-job')).job_id, prior);
  assert.equal((await news.findJob(db, from)).user_id, 102);
  assert.equal((await get(102,'new-replay')).job_id, safe);

  await db.query(`INSERT INTO users(id,student_no,role,organization_id,password_hash) VALUES (103,'fixture-c','admin',1,'fixture-hash');
    INSERT INTO iam_user_state(user_id,disabled,session_version) VALUES (103,0,5);
    INSERT INTO photos(id,uuid,organization_id,photographer_id,url)
      VALUES (701,UUID(),1,103,'/source.jpg'),(702,UUID(),1,102,'/target.jpg')`);
  const receiptFor = userId => ({
    scopeKey: createHash('sha256').update(JSON.stringify([userId,1,null,null,'same-upload-key'])).digest('hex'),
    requestHash: '8'.repeat(64), leaseToken: 'fixture-' + userId,
  });
  const oldUpload = receiptFor(103);
  const targetUpload = receiptFor(102);
  for (const [entry, photoId] of [[oldUpload,701],[targetUpload,702]]) {
    assert.equal(await upload.claimPhotoUpload(db, entry),true);
    assert.equal(await upload.finishPhotoUpload(db, entry,photoId),true);
  }

  await mergeAccounts(db,999,103,102);
  const [photos] = await db.query('SELECT id,photographer_id,url FROM photos WHERE id IN (701,702) ORDER BY id');
  assert.deepEqual(photos, [
    { id:701,photographer_id:102,url:'/source.jpg' },
    { id:702,photographer_id:102,url:'/target.jpg' },
  ]);
  const [stored] = await db.query('SELECT scope_key,photo_id FROM photo_upload_receipts');
  assert.deepEqual(new Map(stored.map(row => [row.scope_key, Number(row.photo_id)])),
    new Map([[oldUpload.scopeKey,701],[targetUpload.scopeKey,702]]));
  const lookup = (entry,userId) => upload.findPhotoUploadReceipt(db, { scopeKey:entry.scopeKey,orgId:1,projectId:null,userId });
  const oldReplay = await lookup(oldUpload,103);
  assert.equal(Number(oldReplay.photoId),701);
  assert.equal(oldReplay.id,null, 'The original scope cannot read a photo that has moved to another account');
  assert.equal((await lookup(targetUpload,102)).id,702);
  assert.equal(await upload.claimPhotoUpload(db,targetUpload),false);

  const [[retired]] = await db.query(`SELECT u.student_no,u.role,u.password_hash,s.disabled,s.session_version
    FROM users u JOIN iam_user_state s ON s.user_id=u.id WHERE u.id=103`);
  assert.deepEqual(retired, {student_no:'merged-103',role:'visitor',password_hash:null,disabled:1,session_version:6});
  // The real guard is configuration-dependent. Enable it only for this isolated child.
  const priorGuard = process.env.IAM_ACCOUNT_GUARD;
  process.env.IAM_ACCOUNT_GUARD = '1';
  try { await assert.rejects(assertSession(103,{ iav:5 },db), { code:'ACCOUNT_SESSION_REVOKED' }); }
  finally {
    if (priorGuard === undefined) delete process.env.IAM_ACCOUNT_GUARD;
    else process.env.IAM_ACCOUNT_GUARD = priorGuard;
  }

  await t.test('upload and retirement serialize on users before reading IAM state', async () => {
    await db.query(`INSERT INTO users (id,student_no,role,organization_id)
      VALUES (104,'fixture-d','admin',1),(105,'fixture-e','admin',1)`);
    const uploadConn = await db.getConnection();
    const retirementConn = await db.getConnection();
    try {
      await retirementConn.beginTransaction();
      await retirementConn.query('SELECT id FROM users WHERE id=104 FOR UPDATE');
      await retirementConn.query('INSERT INTO iam_user_state (user_id,disabled) VALUES (104,1)');
      await uploadConn.beginTransaction();
      const check = upload.lockActiveUploadAccount(uploadConn,104);
      await retirementConn.commit();
      assert.equal(await check,false);
      await uploadConn.rollback();

      await uploadConn.beginTransaction();
      assert.equal(await upload.lockActiveUploadAccount(uploadConn,105),true);
      await retirementConn.beginTransaction();
      await retirementConn.query('SELECT id FROM users WHERE id=105 FOR SHARE NOWAIT');
      await retirementConn.rollback();
      await retirementConn.beginTransaction();
      await assert.rejects(retirementConn.query('SELECT id FROM users WHERE id=105 FOR UPDATE NOWAIT'),
        { code:'ER_LOCK_NOWAIT' });
      await uploadConn.commit();
      await retirementConn.query('SELECT id FROM users WHERE id=105 FOR UPDATE NOWAIT');
    } finally {
      await Promise.all([uploadConn.rollback(),retirementConn.rollback()]);
      uploadConn.release();
      retirementConn.release();
    }
  });

  const personal = userId => ({ orgId: 1, unitId: null, userId });
  const team = userId => ({ orgId: 1, unitId: 17, userId });
  const save = (scope, title, url = '') => publications.insertPublication(db, scope,
    { platform: 'wechat_article', title, body: title + '正文', url });
  await db.query(`INSERT INTO users (id,student_no,role,organization_id)
    VALUES (106,'fixture-f','admin',1),(107,'fixture-g','admin',1),(108,'fixture-h','admin',1),
           (109,'fixture-i','admin',1),(110,'fixture-j','admin',1),(111,'fixture-k','admin',1)`);

  await t.test('017 moves personal snapshots and team authorship without granting removal of peer items', async () => {
    const mine = await save(personal(106), '个人存稿');
    const shared = await save(team(106), '小组存稿');
    const peer = await save(team(108), '个人存稿');
    const prior = await save(personal(107), '小组存稿');
    const info = await preview(db, 106, 107);
    assert.equal(info.blocked, null);
    assert.equal(info.moving['news_publications.created_by'], 2);
    assert.equal(info.targetExisting['news_publications.created_by'], 1);
    const result = await mergeAccounts(db, 999, 106, 107);
    assert.equal(result.moved['news_publications.created_by'], 2);
    assert.equal(await publications.findPublication(db, personal(106), mine), null);
    assert.equal((await publications.findPublication(db, personal(107), mine)).body, '个人存稿正文');
    assert.equal((await publications.findPublication(db, personal(107), prior)).body, '小组存稿正文');
    assert.equal((await publications.findPublication(db, team(107), shared)).created_by, 107);
    assert.equal(await publications.deletePublication(db, team(106), shared), false);
    assert.equal(await publications.deletePublication(db, team(107), peer), false);
    assert.equal(await publications.deletePublication(db, team(107), shared), true);
  });

  const target = 111;
  const old = await save(personal(target), '同一稿件', 'https://example.test/post');
  for (const [source, kind, title, url] of [
    [109, 'content', '同一稿件', 'https://example.test/other'],
    [110, 'URL', '不同内容', 'https://EXAMPLE.test:443/post'],
  ]) {
    await t.test(`017 personal ${kind} conflict preserves both originals and team ownership`, async () => {
      const incoming = await save(personal(source), title, url);
      const shared = await save(team(source), '组稿' + source);
      const code = 'NEWS_PUBLICATION_MERGE_CONFLICT';
      assert.equal((await preview(db, source, target)).blockedCode, code);
      await assert.rejects(mergeAccounts(db, 999, source, target), { code, status: 409 });
      assert.equal((await publications.findPublication(db, personal(source), incoming)).url, url);
      assert.equal((await publications.findPublication(db, personal(target), old)).title, '同一稿件');
      assert.equal((await publications.findPublication(db, team(target), shared)).created_by, source);
      assert.equal(await publications.deletePublication(db, team(target), shared), false);
    });
  }

  await t.test('017 historical organization authorship cannot transfer to another organization', async () => {
    const historical = { ...team(108), orgId: 2 };
    const id = await save(historical, '原组织稿件');
    const code = 'NEWS_PUBLICATION_SCOPE_CONFLICT';
    assert.equal((await preview(db, 108, target)).blockedCode, code);
    await assert.rejects(mergeAccounts(db, 999, 108, target), { code, status: 409 });
    assert.equal((await publications.findPublication(db, historical, id)).created_by, 108);
  });
});
