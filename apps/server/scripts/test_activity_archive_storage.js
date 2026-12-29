const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { saveImage, imageBytes, saveEdition, resolveEdition, offloadEditions } = require('../lib/activity_archive_storage');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const dao = require('../lib/queries/activity_assets');
const { loadArchives } = require('../lib/activity_article_archive');
const { forReader } = require('../lib/activity_article_content');
const { hash } = require('../lib/wechat_monitor_content');

function fixture() {
  const objects = new Map();
  return {
    objects, isConfigured: () => true, keyFromUrlOrPath: key => key, isSafeKey: () => true,
    async uploadBuffer(key, bytes, options) {
      assert.match(key, /^private\/activity-articles\/[0-9a-f]{64}\.(webp|json)$/);
      assert.equal(options.cacheControl, 'private, no-store');
      objects.set(key, bytes);
    },
    async getObject(key) {
      const bytes = objects.get(key);
      if (!bytes) throw Error('MISSING_OBJECT');
      return { Body: Readable.from([bytes]), ContentLength: bytes.length };
    },
  };
}

const scope = '10:20';
const signal = () => AbortSignal.timeout(2000);
test('article objects are bound to scope and bytes, not a mutable publisher URL', async () => {
  const storage = fixture();
  const bytes = Buffer.alloc(65536, 1);
  const { sha, reference } = await saveImage(scope, bytes, signal(), storage);
  const image = { bytes: reference, digest: sha };
  assert.ok(reference.length < 20);
  assert.deepEqual(await imageBytes(scope, image, signal(), storage), bytes);
  assert.deepEqual(await imageBytes(scope, { ...image, bytes }), bytes);
  await assert.rejects(imageBytes('10:22', image, signal(), storage), /MISSING_OBJECT/);
  await saveImage(scope, bytes, signal(), storage);
  assert.equal(storage.objects.size, 1);
  storage.objects.set(storage.objects.keys().next().value, Buffer.alloc(bytes.length));
  await assert.rejects(imageBytes(scope, image, signal(), storage), /ARCHIVE_DIGEST_MISMATCH/);
});

test('article layout resolves after authorization and never leaks a broken reference', async () => {
  const storage = fixture();
  const copy = { blocks: [{ type: 'paragraph', text: '新闻' }], layout: '<p>新闻</p>' };
  const ref = await saveEdition(scope, copy, storage);
  assert.deepEqual(await resolveEdition(scope, { ...copy, layout: ref }, storage), copy);
  assert.deepEqual(await resolveEdition(scope, { ...copy }, storage), copy);
  storage.objects.clear();
  assert.deepEqual(await resolveEdition(scope, { ...copy, layout: ref }, storage), { blocks: copy.blocks });
});

function inlineEditions(count) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: i + 1, scope, blocks: [], partial: 0, layout: `<p>报道 ${i + 1}</p>`,
  }));
  return {
    rows,
    async query(sql, params) {
      if (sql.startsWith('SELECT')) {
        assert.match(sql, /c\.asset_id\s*>\s*\?.*ORDER BY c\.asset_id LIMIT \?/s);
        const [after, ...args] = params;
        const limit = args.pop();
        const end = sql.includes('c.asset_id<=?') ? args.shift() : rows.at(-1)?.id;
        const deferred = sql.includes('c.asset_id NOT IN (?)') ? args.shift() : [];
        assert.equal(args.length, 0);
        const pending = rows.filter(row => row.id > after && row.id <= end &&
          !deferred.includes(row.id) && !row.layout?.startsWith('cos:v1:'));
        if (!after) assert.match(sql, /MAX\(asset_id\) FROM activity_article_archives\) AS scanEnd/);
        return [pending.slice(0, limit).map(row => after ? row : { ...row, scanEnd: end })];
      }
      assert.match(sql, /^UPDATE activity_article_archives/);
      const [ref, id, workspace, partial, layout, blocks] = params;
      const row = rows.find(item => item.id === id);
      assert.deepEqual([workspace, partial, layout, blocks],
        [row.scope, row.partial, row.layout, JSON.stringify(row.blocks)]);
      row.layout = ref;
      return [{ affectedRows: 1 }];
    },
  };
}

test('offloaded feed text keeps numbered sections without fetching a layoutless object', async () => {
  const db = inlineEditions(1), storage = fixture();
  const row = Object.assign(db.rows[0], { layout: null, partial: 1, blocks: [
    { type: 'paragraph', text: '01 开幕式2026年1月1日开幕。02 闭幕式2026年1月2日闭幕。' },
  ] });
  const read = async () => {
    const article = { id: row.id, url: 'https://example.org/news' };
    await loadArchives({ async query(sql) {
      assert.match(sql, /FROM activity_assets a/);
      return [[{ ...row, blocks: JSON.stringify(row.blocks) }]];
    } }, { scope }, [article], { includeLayout: true });
    return resolveEdition(scope, forReader(article.archive), storage);
  };
  const inline = await read();
  assert.equal(inline.blocks.filter(block => block.type === 'heading').length, 2);
  await offloadEditions(db, () => true, storage);
  assert.match(row.layout, /^cos:v1:/);
  let reads = 0;
  storage.getObject = async () => { reads++; throw Error('MISSING_OBJECT'); };
  const migrated = await read();
  assert.equal(reads, 0);
  assert.deepEqual(migrated, inline);
});

const locked = { id: 1, revisionId: 19, title: '迎新赛回顾', url: 'https://mp.weixin.qq.com/s/offline' };
const photo = id => ({ type: 'image', url: 'https://mmbiz.qpic.cn/album/' + id + '/640' });
const manifest = [photo('a'), photo('b'), photo('a')];
const lead = { type: 'paragraph', text: '决赛在体育馆举行。' };
const snapshot = { id: locked.revisionId, url: locked.url, blocks: [
  '<p style="color:#125">' + lead.text + '</p>', ...manifest.map(b => '<img src="' + b.url + '">'),
] };

// Use the migration fixture for both passes so the reader sees the actual v1 digest.
function lockedCopy(blocks, layout = null) {
  const db = inlineEditions(1), storage = fixture();
  const row = Object.assign(db.rows[0], { blocks, layout, plainText: '', revisionId: locked.revisionId });
  const migrate = () => offloadEditions(db, () => true, storage);
  const reads = [], writes = [];
  const read = async (options = {}, revision = snapshot, beforeWrite) => {
    const article = { ...locked };
    await loadArchives({ async query(sql, params) {
      if (sql.includes('FROM activity_assets a')) {
        return [[{ ...row, blocks: JSON.stringify(row.blocks), imageKeys: [hash(manifest[0].url)] }]];
      }
      if (sql.includes('FROM wechat_monitor_articles')) {
        reads.push(params[1]);
        return [[revision]];
      }
      assert.match(sql, /^UPDATE activity_article_archives/);
      writes.push(params);
      beforeWrite?.(row);
      const [nextLayout, nextBlocks, text, partial, id, revisionId, previousLayout, previousPartial, previousBlocks] = params;
      assert.match(sql, /a\.revision_id=\?.*BINARY c\.wechat_layout <=> BINARY \?.*c\.partial=\?.*c\.blocks=CAST/s);
      if (id !== row.id || revisionId !== row.revisionId || previousLayout !== row.layout ||
          previousPartial !== row.partial || previousBlocks !== JSON.stringify(row.blocks)) return [{ affectedRows: 0 }];
      Object.assign(row, { layout: nextLayout, blocks: JSON.parse(nextBlocks), partial });
      if (!row.plainText || !sql.includes('IF(OCTET_LENGTH(c.plain_text)=0')) row.plainText = text;
      return [{ affectedRows: 1 }];
    } }, { scope }, [article], { includeLayout: true, capture: true, ...options });
    return article;
  };
  return { row, storage, read, reads, writes, migrate };
}

test('a migrated image manifest recovers its pinned body, persists it and can be offloaded again', async () => {
  const { row, storage, read, reads, writes, migrate } = lockedCopy(manifest);
  await migrate();
  const ref = row.layout;
  assert.match(ref, /^cos:v1:/);
  storage.objects.clear(); // The empty object need not be available during recovery.
  await read({ includeLayout: false });
  assert.deepEqual(reads, []);
  const preview = await read({ persist: false });
  assert.deepEqual(preview.archive.blocks, [lead, ...manifest]);
  assert.match(preview.archive.layout, /color:\s*#125/);
  assert.equal(row.layout, ref);
  assert.equal(writes.length, 0);
  const edited = await read();
  assert.deepEqual(edited.capture.blocks, [lead, ...manifest]);
  assert.deepEqual(forReader(edited.archive).images, { saved: 1, missing: 1 });
  assert.equal(row.plainText, lead.text);
  assert.deepEqual(row.blocks, edited.archive.blocks);
  assert.equal(row.layout, preview.archive.layout);
  await migrate();
  assert.match(row.layout, /^cos:v1:/);
  assert.notEqual(row.layout, ref);
  const reopened = await read();
  assert.deepEqual(await resolveEdition(scope, forReader(reopened.archive), storage), forReader(edited.archive));
  assert.deepEqual(reads, [[19], [19]]);
  assert.equal(writes.length, 1);
});

test('pinned text without paragraph positions stays partial through a second migration', async () => {
  const { row, read, migrate, writes } = lockedCopy(manifest);
  const revision = { ...snapshot, blocks: snapshot.blocks.slice(1), plainText: lead.text };
  await migrate();
  const ref = row.layout;
  const { archive } = await read({}, revision);
  assert.deepEqual(archive.blocks, [lead, ...manifest]);
  assert.equal(archive.partial, true);
  assert.equal(row.layout, null);
  assert.equal(row.plainText, lead.text);
  await migrate();
  assert.match(row.layout, /^cos:v1:/);
  assert.notEqual(row.layout, ref);
  const reopened = await read({}, revision);
  assert.deepEqual(forReader(reopened.archive), forReader(archive));
  assert.equal(writes.length, 1);
});

test('锁定版图文缺段时保留完整检索正文、重复图位和独立校订', async () => {
  const end = { type: 'paragraph', text: '学生代表主持闭幕式。' };
  const plainText = lead.text + '\n' + end.text;
  for (const migrated of [false, true]) {
    const { row, read, migrate, writes } = lockedCopy(manifest);
    if (migrated) await migrate();
    const revision = { ...snapshot, plainText };
    const { archive, capture } = await read({}, revision);
    assert.equal(row.plainText, plainText);
    assert.deepEqual(archive.blocks, [lead, end, ...manifest]);
    assert.equal(archive.layout, undefined);
    assert.equal(archive.partial, true);
    assert.equal(capture.unverified, true);
    await read({}, revision);
    assert.equal(writes.length, 1);
  }
  const edited = lockedCopy(manifest);
  await edited.read({}, { ...snapshot, plainText }, row => { row.plainText = '独立校订'; });
  assert.equal(edited.row.plainText, '独立校订');
  const middle = lockedCopy(manifest);
  const extra = '各队依次领奖。';
  await middle.read({}, { ...snapshot, blocks: [...snapshot.blocks, '<p>' + end.text + '</p>'],
    plainText: [lead.text, extra, end.text].join('\n') });
  assert.equal(middle.row.plainText, [lead.text, extra, end.text].join('\n'));
  assert.equal(middle.row.partial, 1);
});

test('重复标题、换行和排版空白不降级，校订不同的正文不混拼', async () => {
  for (const plainText of [locked.title + '\n决赛在\u200b体育馆\n举行。', locked.title + '\n◆\n' + lead.text,
    '另一场比赛在操场举行。']) {
    const { read, row } = lockedCopy(manifest);
    const { archive } = await read({}, { ...snapshot, plainText });
    assert.deepEqual(archive.blocks, [lead, ...manifest]);
    assert.match(archive.layout, /color:\s*#125/);
    assert.equal(archive.partial, false);
    assert.equal(row.plainText, lead.text);
  }
  const { read } = lockedCopy(manifest);
  const opening = '迎新';
  const { archive } = await read({}, { ...snapshot, blocks: ['<p>' + opening + '</p>', ...snapshot.blocks],
    plainText: [locked.title, opening, lead.text].join('\n') });
  assert.equal(archive.partial, false);
});

test('identical paragraphs regain their layout without replacing independently edited plain text', async () => {
  for (const migrated of [false, true]) {
    const { row, read, migrate } = lockedCopy([lead, ...manifest]);
    row.plainText = '编辑独立核对的原文';
    row.partial = 1;
    if (migrated) await migrate();
    const { archive } = await read();
    assert.match(archive.layout, /color:\s*#125/);
    assert.equal(row.layout, archive.layout);
    assert.equal(row.partial, 1);
    assert.equal(row.plainText, '编辑独立核对的原文');
  }
});

test('recovery rejects a changed edition, reordered photos, wrong URL and concurrent replacement', async () => {
  for (const [blocks, revision] of [
    [[{ ...lead, text: '另一篇报道' }, ...manifest], snapshot],
    [[manifest[0], manifest[2], manifest[1]], snapshot],
    [manifest, { ...snapshot, url: locked.url + '-other' }],
    [manifest, { ...snapshot, id: 20 }],
  ]) {
    const { read, row, migrate, writes } = lockedCopy(blocks);
    await migrate();
    const ref = row.layout;
    const { archive } = await read({}, revision);
    assert.deepEqual(archive.blocks, blocks);
    assert.equal(archive.layout, undefined);
    assert.equal(row.layout, ref);
    assert.equal(writes.length, 0);
  }
  for (const change of [{ layout: '<p>并发编辑</p>' }, { revisionId: 20 }, { partial: 1 }]) {
    const { read, row, migrate } = lockedCopy(manifest);
    await migrate();
    const { archive } = await read({}, snapshot, current => Object.assign(current, change));
    assert.deepEqual(archive.blocks, manifest);
    assert.deepEqual(row.blocks, manifest);
    assert.equal(row.plainText, '');
  }
});

test('unknown or damaged references cannot authorize replacing the saved edition', async () => {
  for (const layout of ['cos:v1:bad', 'cos:v1:' + 'a'.repeat(64)]) {
    const { row, read, reads, storage } = lockedCopy([lead, ...manifest], layout);
    const data = await resolveEdition(scope, forReader((await read()).archive), storage);
    assert.equal(data.layout, undefined);
    assert.deepEqual(data.blocks[0], lead);
    assert.equal(row.layout, layout);
    assert.deepEqual(reads, []);
  }
});

test('a batch uploads and verifies identical editions once per workspace', async () => {
  const db = inlineEditions(3), storage = fixture();
  const [first, copy, other] = db.rows;
  copy.layout = other.layout = first.layout;
  other.scope = '10:22';
  const uploads = [], reads = [];
  await offloadEditions(db, () => true, {
    ...storage,
    uploadBuffer(key, ...args) { uploads.push(key); return storage.uploadBuffer(key, ...args); },
    getObject(key) { reads.push(key); return storage.getObject(key); },
  });
  assert.equal(uploads.length, 2);
  assert.notEqual(uploads[0], uploads[1]);
  assert.deepEqual(reads, uploads);
  assert.match(first.layout, /^cos:v1:/);
  assert.equal(copy.layout, first.layout);
  assert.equal(other.layout, first.layout);
});

test('an identical copy retries a failed verification and a later batch verifies again', async () => {
  const db = inlineEditions(2), storage = fixture();
  const [first, copy] = db.rows;
  copy.layout = first.layout;
  const { getObject } = storage;
  let reads = 0;
  storage.getObject = async key => {
    if (++reads === 1) throw Error('MISSING_OBJECT');
    return getObject(key);
  };
  await assert.rejects(offloadEditions(db, () => true, storage), /MISSING_OBJECT/);
  assert.equal(first.layout, '<p>报道 1</p>');
  assert.match(copy.layout, /^cos:v1:/);
  assert.equal(reads, 2);
  await offloadEditions(db, () => true, storage);
  assert.equal(first.layout, copy.layout);
  assert.equal(reads, 3);
});

test('a failed read-back leaves the inline edition intact and lets the next workspace migrate', async () => {
  const db = inlineEditions(2);
  const [first, second] = db.rows;
  second.scope = '10:22';
  const storage = fixture();
  const { getObject } = storage;
  storage.getObject = async key => {
    if (storage.objects.size === 1) throw Error('MISSING_OBJECT');
    return getObject(key);
  };
  await assert.rejects(offloadEditions(db, () => true, storage), /MISSING_OBJECT/);
  assert.equal(first.layout, '<p>报道 1</p>');
  assert.match(second.layout, /^cos:v1:/);
  assert.equal((await resolveEdition(second.scope, { ...second }, storage)).layout, '<p>报道 2</p>');
});

test('a full failed batch cannot starve later editions and is retried after recovery', async () => {
  const db = inlineEditions(16);
  const storage = fixture();
  const unavailable = new Set(db.rows.slice(0, 8).map(row => row.layout));
  let attempts = 0;
  const failing = { ...storage, async uploadBuffer(key, bytes, options) {
    attempts++;
    if (unavailable.has(JSON.parse(bytes).layout)) throw Error('UPLOAD_FAILED');
    await storage.uploadBuffer(key, bytes, options);
  } };
  await assert.rejects(offloadEditions(db, () => true, failing), /UPLOAD_FAILED/);
  assert.equal(attempts, 8);
  assert.ok(db.rows.every(row => row.layout.startsWith('<p>')));
  await offloadEditions(db, () => true, failing);
  assert.equal(attempts, 16);
  assert.ok(db.rows.slice(8).every(row => row.layout.startsWith('cos:v1:')));
  await offloadEditions(db, () => true, storage);
  assert.ok(db.rows.every(row => row.layout.startsWith('cos:v1:')));
});

test('continuous arrivals cannot postpone retries past the original scan', async () => {
  const db = inlineEditions(25);
  const arrivals = db.rows.splice(9);
  const storage = fixture();
  await assert.rejects(offloadEditions(db, () => true, {
    ...storage, async uploadBuffer() { throw Error('UPLOAD_FAILED'); },
  }), /UPLOAD_FAILED/);
  for (let i = 0; i < 2; i++) {
    db.rows.push(...arrivals.splice(0, 8));
    await offloadEditions(db, () => true, storage);
  }
  assert.ok(db.rows.slice(0, 9).every(row => row.layout.startsWith('cos:v1:')));
  assert.ok(db.rows.slice(9).every(row => row.layout.startsWith('<p>')));
});

test('UPDATE failures preserve the first error, later rows and the scan position', async () => {
  const db = inlineEditions(9);
  const storage = fixture();
  const first = Error('UPDATE_FAILED');
  const query = db.query;
  db.query = async (sql, params) => {
    if (sql.startsWith('UPDATE') && params[1] === 1) throw first;
    if (sql.startsWith('UPDATE') && params[1] === 2) throw Error('SECOND_FAILURE');
    return query(sql, params);
  };
  await assert.rejects(offloadEditions(db, () => true, storage), error => error === first);
  assert.ok(db.rows.slice(0, 2).every(row => row.layout.startsWith('<p>')));
  assert.ok(db.rows.slice(2, 8).every(row => row.layout.startsWith('cos:v1:')));
  await offloadEditions(db, () => true, storage);
  assert.match(db.rows[8].layout, /^cos:v1:/);
  db.query = query;
  await offloadEditions(db, () => true, storage);
  assert.ok(db.rows.every(row => row.layout.startsWith('cos:v1:')));
});

test('only consecutive failures sit out one sweep, without blocking new editions', async () => {
  const db = inlineEditions(8);
  const arrival = db.rows.pop();
  const storage = fixture();
  let attempts = 0;
  const down = { ...storage, async uploadBuffer() { attempts++; throw Error('DOWN'); } };
  for (let i = 0; i < 2; i++) await assert.rejects(offloadEditions(db, () => true, down), /DOWN/);
  assert.equal(attempts, 14);
  // An independent one-shot run must still attempt the same asset IDs.
  await assert.rejects(offloadEditions(inlineEditions(1), () => true, down), /DOWN/);
  assert.equal(attempts, 15);
  db.rows.push(arrival);
  await offloadEditions(db, () => true, storage);
  assert.match(arrival.layout, /^cos:v1:/);
  assert.equal(storage.objects.size, 1);
  await offloadEditions(db, () => true, storage);
  assert.equal(storage.objects.size, 8);
});

// A new pool represents a restart. Only the simulated database survives.
function restartPool(db, journal) {
  return { async query(sql, params) {
    if (!sql.includes('runtime_state')) return db.query(sql, params);
    journal.calls.push(sql.split(' ')[0]);
    if (journal.unavailable) throw Error('NO_RUNTIME_STATE');
    if (sql.startsWith('SELECT')) return [journal.payload ? [{ payload: journal.payload }] : []];
    if (journal.readOnly) throw Error('READ_ONLY');
    if (sql.startsWith('INSERT')) journal.payload = JSON.parse(params[2]);
    else if (sql.startsWith('DELETE')) delete journal.payload;
    return [{ affectedRows: 1 }];
  } };
}

test('a fresh worker resumes a failed page once, then wraps at the original upper bound', async () => {
  const db = inlineEditions(10), journal = { calls: [] };
  const arrival = db.rows.pop();
  const storage = fixture();
  await assert.rejects(offloadEditions(restartPool(db, journal), () => true, {
    ...storage, async uploadBuffer() { throw Error('UPLOAD_FAILED'); },
  }, true), /UPLOAD_FAILED/);
  assert.deepEqual(journal.calls, ['SELECT', 'INSERT']);
  const { expiresAt, ...cursor } = journal.payload;
  assert.ok(expiresAt > Date.now());
  assert.deepEqual(cursor, { after: 8, end: 9 });
  db.rows.push(arrival);
  const pool = restartPool(db, journal);
  await offloadEditions(pool, () => true, storage, true);
  assert.deepEqual(db.rows.filter(row => row.layout.startsWith('cos:v1:')).map(row => row.id), [9]);
  assert.equal(journal.payload, undefined);
  for (let i = 0; i < 3; i++) await offloadEditions(pool, () => true, storage, true);
  assert.equal(storage.objects.size, 10);
  assert.deepEqual(journal.calls, ['SELECT', 'INSERT', 'SELECT', 'DELETE', 'INSERT', 'DELETE']);
});

test('expired, invalid or unavailable checkpoints start at zero and do not affect later reads', async () => {
  for (const journal of [
    { payload: { after: 8, end: 9, expiresAt: 1 } },
    { payload: { after: 8, end: 7, expiresAt: Date.now() + 60000 } },
    { unavailable: true },
  ]) {
    journal.calls = [];
    const db = inlineEditions(9), pool = restartPool(db, journal), storage = fixture();
    await offloadEditions(pool, () => true, storage, true);
    assert.match(db.rows[0].layout, /^cos:v1:/);
    assert.match(db.rows[8].layout, /^<p>/);
    await offloadEditions(pool, () => true, storage, true);
    assert.equal(storage.objects.size, 9);
    assert.equal(journal.calls.filter(call => call === 'SELECT').length, 1);
    if (journal.unavailable) assert.deepEqual(journal.calls, ['SELECT']);
  }
});

test('checkpoint write failure preserves the original error and in-memory progress', async () => {
  const db = inlineEditions(9), journal = { calls: [], readOnly: true };
  const pool = restartPool(db, journal);
  const failure = Error('UPLOAD_FAILED');
  await assert.rejects(offloadEditions(pool, () => true, {
    ...fixture(), async uploadBuffer() { throw failure; },
  }, true), error => error === failure);
  await offloadEditions(pool, () => true, fixture(), true);
  assert.match(db.rows[8].layout, /^cos:v1:/);
  assert.deepEqual(journal.calls, ['SELECT', 'INSERT']);

  // Injected storage alone must never opt unit tests into shared state.
  await offloadEditions(restartPool(db, journal), () => true, fixture());
  assert.deepEqual(journal.calls, ['SELECT', 'INSERT']);
});

test('losing leadership during a failed upload stops the batch before the next edition', async () => {
  const db = inlineEditions(2);
  let leader = true, attempts = 0;
  await offloadEditions(db, () => leader, { ...fixture(), async uploadBuffer() {
    attempts++;
    leader = false;
    throw Error('UPLOAD_FAILED');
  } });
  assert.equal(attempts, 1);
  assert.ok(db.rows.every(row => row.layout.startsWith('<p>')));
});

test('private editions preserve archive limits and an editorial change wins during object upload', activityDbTest, () => sandbox(async db => {
  const storage = fixture();
  const blocks = [{ type: 'image', url: 'https://mmbiz.qpic.cn/album/a/640' }];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES(1,'10:20','发布',7);
    INSERT INTO activity_assets (id,event_id,state,channel,title,source_url,url_hash)
    VALUES(8,1,'linked','公众号','新闻','https://mp.weixin.qq.com/s/news','h');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text,wechat_layout) VALUES(8,?,'新闻','<p>新闻</p>')`,
  [JSON.stringify(blocks)]);
  const { sha, reference } = await saveImage(scope, Buffer.alloc(9012), signal(), storage);
  await dao.insertArchivedImages(db, [[8, hash(blocks[0].url), sha, reference]]);
  assert.equal(Number((await dao.archivedImageInventory(db, 8))[0].imageBytes), 9012);
  const article = { id: 8, url: 'https://mp.weixin.qq.com/s/news' };
  await loadArchives(db, { scope }, [article], { capture: true });
  assert.equal(article.capture.imageBytes, 9012);
  await offloadEditions(db, () => true, { ...storage, async uploadBuffer(...args) {
    await storage.uploadBuffer(...args);
    await db.query("UPDATE activity_article_archives SET wechat_layout='<p>修改</p>' WHERE asset_id=8");
  } });
  const read = async () => (await db.query('SELECT wechat_layout AS layout FROM activity_article_archives WHERE asset_id=8'))[0][0];
  assert.equal((await read()).layout, '<p>修改</p>');
  await offloadEditions(db, () => true, storage);
  assert.match((await read()).layout, /^cos:v1:/);
  assert.equal((await resolveEdition(scope, await read(), storage)).layout, '<p>修改</p>');
}));
