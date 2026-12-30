const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const sharp = require('sharp');
const { archiveImagePlan, createArchiveCapture, encodeArchiveImage } = require('../lib/activity_article_images');
const { loadArchives, legacySearchText } = require('../lib/activity_article_archive');
const { createMatcher } = require('../lib/activity_article_photos');
const { forReader } = require('../lib/activity_article_content');
const { withTransaction } = require('../lib/db_transaction');
const dao = require('../lib/queries/activity_assets');
const { hash } = require('../lib/wechat_monitor_content');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');

const scope = '10:20';
const url = 'https://mp.weixin.qq.com/s/offline';
const photo = id => ({ type: 'image', url: 'https://mmbiz.qpic.cn/album/' + id + '/640' });
const [a, b] = ['a', 'b'].map(photo);
const paragraph = text => ({ type: 'paragraph', text });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('网页候选只归档公开图文，保留重复配图、字段和顺序，不改动候选', async () => {
  const layout = '<p>决赛</p>';
  const blocks = [{ ...a, alt: '开场', width: 900, height: 600 }, paragraph('决赛'), a];
  const candidate = [{ ...blocks[0], activityWebEvidence: { photoIds: [17, 21] } },
    blocks[1], { ...a, activityWebEvidence: null }];
  const original = JSON.stringify(candidate);
  for (const persist of [false, true]) {
    const article = { id: 1, eventId: 2, webId: 1, url };
    let saved;
    const db = { async query(sql, params) {
      if (sql.startsWith('SELECT')) return [[{ id: 1, webBlocks: persist ? candidate : original, webLayout: layout }]];
      assert.match(sql, /^INSERT INTO activity_article_archives/);
      saved = [JSON.parse(params[0]), ...params.slice(1, 4)];
      return [{ affectedRows: 1 }];
    } };
    await loadArchives(db, { scope }, [article], { persist, capture: true });
    assert.deepEqual(article.archive, { blocks, layout, partial: false, imageKeys: [] });
    assert.deepEqual(saved, persist ? [blocks, '决赛', layout, 0] : undefined);
    assert.deepEqual(article.capture?.blocks, persist ? blocks : undefined);
    assert.equal(JSON.stringify(candidate), original);
  }
});

test('网页旧归档只读时隐藏证据，允许持久化时仅清理一次，供后续相册复制', async () => {
  const blocks = [paragraph('颁奖'), b];
  const legacy = JSON.stringify([{ ...blocks[0], activityWebEvidence: { refs: [42] } }, b]);
  let stored = legacy, writes = 0;
  const db = { async query(sql, params) {
    if (sql.startsWith('SELECT')) return [[{ id: 1, blocks: stored, partial: 1 }]];
    assert.match(sql, /^UPDATE activity_article_archives/);
    assert.deepEqual(params.slice(1), [1, 2, url, legacy]);
    writes++;
    stored = params[0];
    return [{ affectedRows: 1 }];
  } };
  for (const persist of [false, true, true]) {
    // The original candidate and its review may already have been deleted.
    const article = { id: 1, eventId: 2, url };
    await loadArchives(db, { scope }, [article], { persist, capture: true });
    assert.deepEqual(article.archive, { blocks, partial: true, imageKeys: [] });
    assert.deepEqual(article.capture.blocks, blocks);
    assert.equal(stored, persist ? JSON.stringify(blocks) : legacy);
    assert.equal(writes, Number(persist));
  }
});

test('网页旧归档复制到另一相册前清理证据，保留校订正文和候选来源', activityDbTest, () => sandbox(async db => {
  const { copyArticle } = require('../lib/queries/activity_related_albums');
  const ctx = { scope, workspace: { userId: 7 } };
  const blocks = [paragraph('赛后报道'), a];
  const candidate = [{ ...blocks[0], activityWebEvidence: { photoIds: [17] } }, a];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'决赛',7),(2,?,'颁奖',7);
    INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
      VALUES (1,1,'公众号','赛后报道',?,?,'linked');
    INSERT INTO activity_web_candidates(candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,reason,plain_text,blocks,partial,discovered_at)
      VALUES ('web',?,1,1,'test','赛后报道',?,'命中','赛后报道',?,0,1);
    INSERT INTO activity_web_reviews(asset_id,candidate_key) VALUES (1,'web');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial)
      SELECT 1,blocks,'独立校订',partial FROM activity_web_candidates WHERE candidate_key='web'`,
  [scope, scope, url, hash(url), scope, url, JSON.stringify(candidate)]);
  await withTransaction(db, async conn => {
    const [article] = await dao.linkedArticles(conn, scope, [1], 1, true);
    await loadArchives(conn, ctx, [article]);
    await copyArticle(conn, ctx, article, 2);
  });
  const [copies] = await db.query(`SELECT c.blocks,c.plain_text,w.blocks AS candidate
    FROM activity_article_archives c JOIN activity_web_reviews r USING(asset_id)
    JOIN activity_web_candidates w USING(candidate_key)`);
  assert.deepEqual(copies, Array(2).fill({ blocks, plain_text: '独立校订', candidate }));
}));

test('补齐已关联的纯文字稿时核对公众号版本，不改动其他正文、已有配图或只读请求', async () => {
  const title = '迎新赛回顾', publishedAt = '2026-11-20';
  const report = { url, title, publishedAt, publisher: '研究生会', blocks: [paragraph('第一届羽毛球赛'), a], layout: '<p>版式</p>' };
  const ctx = { scope, reports: new Map([[url, report]]) };
  const text = [paragraph('第一届“羽毛球赛”')];
  let writes = 0;
  const read = async (overrides = {}, blocks = text, options = {}, affectedRows = 1) => {
    const article = { id: 1, eventId: 1, title, publishedAt, url, ...overrides };
    const db = { async query(sql) {
      if (sql.startsWith('SELECT')) return [[{ id: 1, blocks, partial: 1 }]];
      writes++;
      return [{ affectedRows }];
    } };
    await loadArchives(db, ctx, [article], { capture: true, ...options });
    return article;
  };
  for (const item of [await read({ title: '其他标题' }), await read({ publishedAt: '2025-11-20' }),
    await read({ url: url + '-else' }), await read({}, [paragraph('另一届比赛')]),
    await read({ revisionId: 19 }), await read({ webId: 1 }),
    await read({}, [...text, b]), await read({}, text, { persist: false }), await read({}, text, { capture: false })]) {
    assert.equal(item.archive.partial, true);
  }
  assert.equal(writes, 0);
  const restored = await read();
  assert.equal(writes, 1);
  assert.equal(restored.archive.layout, report.layout);
  assert.deepEqual(restored.capture.blocks, report.blocks);
  assert.equal(restored.capture.unverified, false);
  const changed = await read({}, text, {}, 0);
  assert.deepEqual(changed.archive, { blocks: text, partial: true, imageKeys: [] });
  assert.equal(changed.capture, undefined);
});

test('首次归档订阅正文即核对配置稿，保留只读、版次和并发写入保护', async () => {
  const title = '迎新赛回顾', publishedAt = '2026-11-20';
  const report = { url, title, publishedAt, publisher: '研究生会', blocks: [paragraph('A组决赛'), a, b, a] };
  const ctx = { scope, reports: new Map([[url, report]]) };
  const feedText = 'A组“决赛”', text = [paragraph(feedText)];
  async function read({ options, body = feedText, duplicate, changed } = {}) {
    const article = { id: 1, eventId: 2, intelId: 3, editionVersion: 'v1', url, title, publishedAt };
    const db = { async query(sql, params) {
      if (sql.includes('FOR SHARE') && sql.startsWith('SELECT')) {
        assert.ok(duplicate);
        return [[{ blocks: text, partial: 1 }]];
      }
      if (sql.startsWith('SELECT')) return [[{ id: 1, currentFeed: 3, feedText: body, reviewId: 42 }]];
      assert.notEqual(options?.persist, false);
      if (sql.startsWith('INSERT')) {
        if (duplicate) throw Object.assign(Error('concurrent insert'), { code: 'ER_DUP_ENTRY' });
        return [{ affectedRows: 1 }];
      }
      assert.match(sql, /^UPDATE activity_article_archives/);
      assert.ok(!duplicate && options?.capture !== false && body === feedText);
      assert.deepEqual(params.slice(4), [1, 2, 42, 3, 'v1', url, title, publishedAt, null, JSON.stringify(text)]);
      return [{ affectedRows: changed ? 0 : 1 }];
    } };
    await loadArchives(db, ctx, [article], { capture: true, ...options });
    return article;
  }
  const first = await read();
  assert.equal(first.archive.partial, false);
  assert.deepEqual(first.capture.blocks, report.blocks);
  assert.equal(first.capture.unverified, false);
  for (const input of [{ options: { persist: false } }, { options: { capture: false } },
    { body: '另一届比赛' }, { duplicate: true }, { changed: true }]) {
    const item = await read(input);
    assert.equal(item.archive.partial, true);
    assert.equal(item.capture, undefined);
  }
});

test('首次确认订阅稿保存同版图位，不自动请求原站，授权重试可立即使用', activityDbTest, async () => {
  const title = '迎新赛回顾', publishedAt = '2026-11-20', body = 'A组决赛';
  const report = { url, title, publishedAt, publisher: '研究生会', blocks: [paragraph(body), a, b, a], layout: '<p>版式</p>' };
  const reports = new Map([[scope, new Map([[url, report]])]]);
  const calls = [];
  const capture = async (_db, _scope, article) => { calls.push(article); return { saved: 0, missing: 2 }; };
  await sandbox(async (db, base) => {
    await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'迎新赛',7);
      INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,published_at,state)
        VALUES (1,1,'公众号',?,?,?,?,'pending');
      INSERT INTO activity_intel_articles(id,scope_key,feed_key,url_hash,version,channel,title,source_url,published_at,summary,plain_text)
        VALUES (1,?,'feed',?,'v1','公众号',?,?,?,'摘要',?);
      INSERT INTO activity_intel_reviews VALUES (1,1,'v1');
      INSERT INTO activity_history(event_id,actor_id,asset_id,action) VALUES (1,7,1,'pending')`,
    [scope, title, url, hash(url), publishedAt, scope, hash(url), title, url, publishedAt, body]);
    const send = (payload, role = 'manager') => fetch(base + '/api/activity-assets/events/1/assets/1', {
      method: 'PATCH', headers: { 'content-type': 'application/json', 'x-test-role': role }, body: JSON.stringify(payload),
    });
    assert.equal((await send({ state: 'linked', previousState: 'pending' })).status, 200);
    const [[saved]] = await db.query('SELECT blocks,partial,wechat_layout FROM activity_article_archives WHERE asset_id=1');
    assert.deepEqual(saved, { blocks: report.blocks, partial: 0, wechat_layout: report.layout });
    const retry = { action: 'retryArchiveImages' };
    assert.equal((await send(retry, 'viewer')).status, 403);
    assert.deepEqual(calls, []);
    assert.equal((await send(retry)).status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].blocks, report.blocks);
    assert.equal(calls[0].unverified, false);
  }, new Map(), undefined, reports, undefined, undefined, undefined, capture);
});

test('并发首次归档只使用先写入的版本，不能拿迟到的图文覆盖已校正文稿', activityDbTest, () => sandbox(async db => {
  const title = '迎新赛事';
  const report = { url, title, publisher: '研究生会', blocks: [paragraph('原始稿'), a] };
  const confirmed = [paragraph('编审已核对')];
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'迎新赛',7);
    INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
      VALUES (1,1,'公众号',?,?,?,'linked')`, [scope, title, url, hash(url)]);
  const read = async beforeInsert => {
    const article = { id: 1, eventId: 1, title, url };
    const reader = { async query(sql, params) {
      if (sql.startsWith('INSERT INTO activity_article_archives')) await beforeInsert();
      return db.query(sql, params);
    } };
    await loadArchives(reader, { scope }, [article], { capture: true, approvedReport: report });
    return article;
  };
  const winner = await read(() => db.query(`INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial)
    VALUES (1,?,'独立检索正文',1)`, [JSON.stringify(confirmed)]));
  const [[saved]] = await db.query('SELECT blocks,plain_text,partial FROM activity_article_archives WHERE asset_id=1');
  assert.deepEqual(saved, { blocks: confirmed, plain_text: '独立检索正文', partial: 1 });
  assert.deepEqual(winner.archive, { blocks: confirmed, partial: true, imageKeys: [] });
  assert.equal(winner.capture, undefined);
  await db.query('DELETE FROM activity_article_archives WHERE asset_id=1');
  const removed = await read(() => db.query("UPDATE activity_assets SET state='excluded' WHERE id=1"));
  assert.equal(removed.archive, undefined);
  assert.equal(removed.capture, undefined);
  const [archives] = await db.query('SELECT asset_id FROM activity_article_archives');
  assert.equal(archives.length, 0);
}));

test('纯文字归档补图在写入时核对审批和旧版，保留独立校订的检索正文', activityDbTest, () => sandbox(async db => {
  const title = '迎新赛回顾', publishedAt = '2026-11-20';
  const original = 'A组“决赛”', text = [paragraph(original)];
  const report = { url, title, publishedAt, publisher: '研究生会', layout: '<p>A组决赛</p>',
    blocks: [paragraph('A组决赛'), { ...a, alt: '现场' }, b, a] };
  const reference = 'cos:v1:' + 'a'.repeat(64);
  await db.query(`INSERT INTO activity_intel_articles(id,scope_key,feed_key,url_hash,version,channel,title,source_url,published_at,summary,plain_text)
    VALUES (1,?,'feed',?,'first','公众号',?,?,?,'摘要',?);
    INSERT INTO activity_web_candidates(candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,reason,plain_text,blocks,partial,discovered_at)
    VALUES ('web',?,1,0,'test',?,?,'候选',?,'[]',1,1)`,
  [scope, hash(url), title, url, publishedAt, original, scope, title, url, original]);

  let sequence = 0;
  async function supplement(change, plain = original, feed = true) {
    const id = ++sequence;
    await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (?,?,'迎新赛',7);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,published_at,state)
        VALUES (?,?,'公众号',?,?,?,?,'linked');
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text,wechat_layout,partial)
        VALUES (?,?,?,?,1)`, [id, scope, id, id, title, url, hash(url), publishedAt, id, JSON.stringify(text), plain, reference]);
    if (feed) await db.query(`INSERT INTO activity_intel_reviews VALUES (?,1,'first');
      INSERT INTO activity_history(event_id,actor_id,asset_id,action) VALUES (?,7,?,'linked')`, [id, id, id]);
    const stored = async () => (await db.query('SELECT * FROM activity_article_archives WHERE asset_id=?', [id]))[0][0];
    // Commit on a second connection between the reader's SELECT and UPDATE.
    let before;
    const article = await withTransaction(db, async conn => {
      const [copy] = await dao.linkedArticles(conn, scope, [id], id);
      const reader = { async query(sql, params) {
        const result = await conn.query(sql, params);
        if (!before) {
          if (change) await db.query(change, [id]);
          before = await stored();
        }
        return result;
      } };
      await loadArchives(reader, { scope }, [copy], { capture: true, approvedReport: report });
      return copy;
    });
    return { article, before, after: await stored() };
  }

  for (const change of [
    "UPDATE activity_assets SET state='pending' WHERE id=?",
    "INSERT INTO activity_history(event_id,actor_id,asset_id,action) SELECT event_id,7,id,'linked' FROM activity_assets WHERE id=?",
    'UPDATE activity_assets SET article_id=1,revision_id=1 WHERE id=?',
    "UPDATE activity_assets SET source_url=UPPER(source_url) WHERE id=?",
    "UPDATE activity_assets SET title='其他比赛' WHERE id=?",
    'UPDATE activity_assets SET published_at=NULL WHERE id=?',
    "INSERT INTO activity_web_reviews VALUES (?,'web')",
    'UPDATE activity_intel_reviews SET intel_id=2 WHERE asset_id=?',
    "UPDATE activity_intel_reviews SET version='second' WHERE asset_id=?",
    "UPDATE activity_article_archives SET wechat_layout=UPPER(wechat_layout) WHERE asset_id=?",
    "UPDATE activity_article_archives SET blocks='[]' WHERE asset_id=?",
    'UPDATE activity_article_archives SET partial=0 WHERE asset_id=?',
  ]) {
    const { article, before, after } = await supplement(change);
    assert.deepEqual(after, before, change);
    assert.deepEqual(article.archive, { blocks: text, partial: true, imageKeys: [] }, change);
    assert.equal(article.capture, undefined, change);
  }

  for (const [plain, change, expected, feed] of [
    [original, null, 'A组决赛', true],
    ['', null, 'A组决赛', false],
    ['编辑核对稿', null, '编辑核对稿', true],
    [original, "UPDATE activity_article_archives SET plain_text='a组“决赛”' WHERE asset_id=?", 'a组“决赛”', true],
  ]) {
    const { article, after } = await supplement(change, plain, feed);
    assert.equal(after.plain_text, expected);
    assert.deepEqual(after.blocks, report.blocks);
    assert.equal(after.wechat_layout, report.layout);
    assert.equal(after.partial, 0);
    assert.equal(article.archive.partial, false);
    assert.deepEqual(article.capture.blocks, report.blocks);
    assert.equal(article.capture.unverified, false);
  }
}));

function fixture() {
  const assets = new Map(), images = new Map();
  const conn = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes('FROM activity_history')) {
        const [eventId, id] = params;
        const article = assets.get(id);
        return [article?.eventId === eventId ? [{ id: article.approvalId, action: article.linked ? 'linked' : 'excluded' }] : []];
      }
      if (sql.includes('SELECT image_key AS imageKey')) {
        const prefix = params[0] + ':';
        return [[...images].filter(([key]) => key.startsWith(prefix)).map(([key, image]) =>
          ({ imageKey: key.slice(prefix.length), imageBytes: image.bytes.length }))];
      }
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /a.state='linked'.*e.scope_key=.*a.source_url=/s);
        assert.match(sql, /c.blocks=CAST/);
        const [id, eventId, workspace, original, blocks] = params;
        const asset = assets.get(id);
        const linked = asset?.linked && asset.eventId === eventId && asset.scope === workspace && asset.url === original &&
          JSON.stringify(asset.blocks) === blocks;
        return [linked ? [{ asset_id: id }] : []];
      }
      if (sql.startsWith('INSERT')) {
        for (const [id, key, contentHash, bytes] of params[0]) {
          const record = id + ':' + key;
          if (!images.has(record)) images.set(record, { digest: contentHash, bytes });
        }
        return [{}];
      }
      assert.match(sql, /SHA2\(image.url,256\)=p.image_key/);
      const [key, id, workspace] = params;
      const asset = assets.get(id);
      return [[asset?.linked && asset.scope === workspace && asset.blocks.some(block => block.url && hash(block.url) === key)
        ? images.get(id + ':' + key) : undefined].filter(Boolean)];
    },
  };
  return { assets, images, conn, pool: { getConnection: async () => conn } };
}

test('same image address captures independent editions and survives removal at the source', async () => {
  let upstream, downloads = 0;
  const state = fixture();
  const capture = createArchiveCapture({
    verify: async article => ({ blocks: article.blocks }),
    download: async () => { downloads++; if (!upstream) throw Error('gone'); return upstream; },
  });
  const read = id => dao.archivedImage(state.conn, scope, id, hash(a.url));
  for (const [id, background] of [[1, 'red'], [2, 'blue']]) {
    const article = { id, eventId: id, approvalId: id, url, blocks: [paragraph('版 ' + id), a, a], linked: true, scope };
    state.assets.set(id, article);
    upstream = await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    assert.deepEqual(await capture(state.pool, scope, article), { saved: 1, missing: 0 });
  }
  upstream = null;
  assert.notDeepEqual(await read(1), await read(2));
  assert.equal(downloads, 2);
  assert.equal(await dao.archivedImage(state.conn, '10:30', 2, hash(a.url)), undefined);
  state.assets.get(1).linked = false;
  assert.equal(await read(1), undefined);
  assert.ok(await read(2));
  const entry = state.images.get('2:' + hash(a.url));
  assert.equal(entry.digest, digest(entry.bytes));
  entry.bytes = Buffer.from('changed');
  assert.equal(await read(2), undefined);
});

test('changed source, deadline and unlinked confirmation cannot seed missing images', async t => {
  const state = fixture();
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('已确认正文'), a, b], linked: true, scope };
  state.assets.set(1, { ...article });
  let rounds = 0;
  const capture = createArchiveCapture({
    verify: async () => ({ blocks: [paragraph('已确认正文'), b, a] }),
    download: async () => { rounds++; },
  });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 0, missing: 2, reason: 'source_changed', retryable: false });
  assert.equal(rounds, 0);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const expired = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => { rounds++; controller.abort(); throw controller.signal.reason; },
  });
  assert.deepEqual(await expired(state.pool, scope, article), { saved: 0, missing: 2, reason: 'incomplete', retryable: true });
  assert.equal(rounds, 1);
  const removed = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async () => {
      state.assets.get(1).linked = false;
      return sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    },
  });
  t.mock.restoreAll();
  assert.deepEqual(await removed(state.pool, scope, article), { saved: 0, missing: 2, reason: 'access_changed', retryable: false });
  assert.equal(state.images.size, 0);
});

test('微信补图遇到访问限制时取消同批请求，保留已有图片，普通失败仍可重试', async () => {
  const article = { id: 1, url, blocks: [paragraph('正文'), a, ...Array.from({ length: 8 }, (_, i) => photo(i))],
    imageKeys: [hash(a.url)] };
  for (const error of [{ httpStatus: 429 }, { code: 'SOURCE_ACCESS_DENIED' }, { status: 503 }]) {
    const restricted = error.status !== 503;
    const calls = [];
    const capture = createArchiveCapture({ wechat: true, verify: async () => article, download: async (src, signal) => {
      calls.push({ src, signal });
      if (restricted && calls.length > 1) {
        await new Promise(resolve => setImmediate(resolve));
        signal.throwIfAborted();
      }
      throw Object.assign(Error(), error);
    } });
    const result = await capture(null, scope, article);
    assert.equal(calls.length, restricted ? 3 : 8);
    assert.ok(calls.every(call => call.src !== a.url && call.signal.aborted === restricted));
    assert.deepEqual(result, { saved: 1, missing: 8, reason: restricted ? 'restricted' : 'incomplete', retryable: true });
  }
});

test('微信补图后续请求受限时保留已完成的配图，写入失败或配额耗尽也要冷却', async () => {
  const photos = Array.from({ length: 5 }, (_, i) => photo(i));
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('正文'), ...photos], linked: true, scope };
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  const first = '1:' + hash(photos[0].url);
  const run = async ({ external = false, authorize, onLimit, isActive } = {}) => {
    const state = fixture(), calls = [], objects = new Map();
    state.assets.set(1, { ...article });
    const capture = createArchiveCapture({ wechat: true, verify: async () => article, isActive,
      external: () => external, storage: {
        isConfigured: () => true, isSafeKey: () => true, keyFromUrlOrPath: key => key,
        async uploadBuffer(key, bytes) { objects.set(key, bytes); },
        async getObject(key) { return { Body: [objects.get(key)] }; },
      },
      async download(src, signal) {
        calls.push(src);
        if (src === photos[0].url) return png;
        // Keep two slots occupied until the first image frees its slot for the fourth request.
        if (src === photos[3].url) {
          onLimit?.(state);
          throw Object.assign(Error(), { httpStatus: external ? 403 : 429 });
        }
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      },
    });
    const result = await capture(state.pool, scope, article, authorize);
    assert.deepEqual(calls, photos.slice(0, 4).map(block => block.url));
    assert.equal(result.reason, 'restricted');
    return { result, images: state.images, objects };
  };
  for (const external of [false, true]) {
    const { result, images, objects } = await run({ external });
    assert.deepEqual(result, { saved: 1, missing: 4, reason: 'restricted', retryable: true });
    assert.deepEqual([...images.keys()], [first]);
    assert.equal(images.get(first).digest, digest(external ? [...objects.values()][0] : images.get(first).bytes));
  }
  assert.equal((await run({ authorize: async () => false })).images.size, 0);
  assert.equal((await run({ onLimit: state => state.assets.get(1).approvalId++ })).images.size, 0);
  let active = true;
  assert.equal((await run({ isActive: () => active, onLimit() { active = false; } })).images.size, 0);
  const full = await run({ onLimit: state => state.images.set('1:' + hash(photos[1].url),
    { bytes: { length: 4 * 1024 * 1024 } }) });
  assert.equal(full.images.has(first), false);
  assert.deepEqual(full.result, { saved: 1, missing: 4, reason: 'restricted', retryable: false });
  const failQuery = async () => { throw Error('DB_FAILED'); };
  const failed = await run({ onLimit(state) { state.conn.query = failQuery; } });
  assert.equal(failed.result.saved, 0);
  const state = fixture();
  state.conn.query = failQuery;
  const normal = createArchiveCapture({ wechat: true, verify: async copy => copy,
    external: () => false, download: async () => png });
  await assert.rejects(normal(state.pool, scope, { ...article, blocks: [paragraph('正文'), a] }), /DB_FAILED/);
});

test('失主后返回的图片不得上传或入库', async () => {
  const article = { id: 1, url, blocks: [paragraph('正文'), a, b] };
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  let leader = true, uploads = 0, downloads = 0;
  const capture = createArchiveCapture({ wechat: true, isActive: () => leader, verify: async () => article,
    download: async () => { downloads++; leader = false; return bytes; },
    external: () => true, storage: { async uploadBuffer() { uploads++; } } });
  const result = await capture(null, scope, article);
  assert.equal(result.reason, 'access_changed');
  assert.equal(downloads, 1);
  assert.equal(uploads, 0);
});

test('对象存储拒绝写入不触发微信冷却', async () => {
  const article = { id: 1, url, blocks: [paragraph('正文'), a] };
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  let uploads = 0;
  const capture = createArchiveCapture({ wechat: true, verify: async () => article, download: async () => png,
    external: () => true, storage: { async uploadBuffer() { uploads++; throw Object.assign(Error(), { status: 403 }); } } });
  assert.deepEqual(await capture(null, scope, article), { saved: 0, missing: 1, reason: 'incomplete', retryable: true });
  assert.equal(uploads, 1);
});

test('archive planning skips empty image addresses before hashing and counting unique downloads', () => {
  const blocks = [a, { type: 'image' }, { type: 'image', url: '' }, { type: 'image', url: '  ' }, b, a, b];
  const { saved, missing, pending } = archiveImagePlan({ blocks, imageKeys: [hash(a.url)] });
  assert.deepEqual({ saved, missing, pending }, { saved: 1, missing: 1, pending: [b.url] });
});

test('a 21-image article archives the closing photo and reports missing unique positions', async () => {
  const state = fixture();
  const photos = Array.from({ length: 21 }, (_, id) => photo(id));
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('正文'), photos[0], ...photos],
    linked: true, scope };
  state.assets.set(1, article);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  const detailed = await sharp(randomBytes(1200 * 900 * 3), { raw: { width: 1200, height: 900, channels: 3 } }).png().toBuffer();
  const requested = [];
  const capture = createArchiveCapture({
    verify: async () => ({ blocks: article.blocks }),
    download: async address => {
      requested.push(address);
      if (address === photos[0].url) throw Error('source restricted');
      return address === photos[1].url ? detailed : png;
    },
  });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 20, missing: 1, reason: 'incomplete', retryable: true });
  assert.deepEqual(requested, photos.map(block => block.url));
  assert.ok(await dao.archivedImage(state.conn, scope, 1, hash(photos.at(-1).url)));
  const stored = [...state.images.values()];
  assert.ok(stored.every(({ bytes }) => bytes.length <= Math.floor(4 * 1024 * 1024 / photos.length)));
  const imageKeys = [...state.images.keys()].map(key => key.slice(2));
  const view = forReader({ ...article, imageKeys });
  assert.equal(view.partial, true);
  assert.deepEqual(view.images, { saved: 20, missing: 1 });
  assert.deepEqual(view.blocks.slice(1, 4).map(block => block.imageStatus), ['missing', 'missing', 'saved']);
  assert.equal(view.blocks[1].key, view.blocks[2].key);
  await assert.rejects(encodeArchiveImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')),
    /INVALID_IMAGE/);
});

function animation(frames, format) {
  const width = 64, pageHeight = 48;
  const pixels = Buffer.concat(frames.map(rgba =>
    Buffer.alloc(width * pageHeight * 4, Buffer.from(rgba))));
  const image = sharp(pixels, { raw: { width, height: pageHeight * frames.length, pageHeight, channels: 4 } });
  return image[format]({ delay: frames.map(() => 60), loop: 0 }).toBuffer();
}

async function assertVisibleBlueStill(bytes, limit) {
  assert.ok(bytes.length <= limit);
  assert.equal((await sharp(bytes).metadata()).pages || 1, 1);
  const [r, g, b, alpha] = await sharp(bytes).ensureAlpha().raw().toBuffer();
  assert.ok(b > Math.max(r, g) + 40 && alpha > 240);
}

test('animation byte fallback keeps a visible frame and fitting GIF stays animated', async () => {
  const white = [255, 255, 255, 255];
  const frames = [white, ...Array.from({ length: 12 }, (_, i) => [25 + i * 7, 30, 160, 255])];
  const source = await animation(frames, 'gif');
  assert.ok((await sharp(await encodeArchiveImage(source)).metadata()).pages > 1);
  const limit = 350;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('animation over the GIF frame limit keeps a visible static frame', async () => {
  const frames = [[255, 255, 255, 255], ...Array.from({ length: 240 }, (_, i) => [20 + i % 2 * 42, 32, 180, 255])];
  const source = await animation(frames, 'gif');
  assert.equal((await sharp(source).metadata()).pages, 241);
  const limit = 1000;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('animation WebP static fallback skips transparent and white frames', async () => {
  const source = await animation([[240, 3, 5, 0], [255, 255, 255, 255], [20, 30, 160, 255]], 'webp');
  assert.equal((await sharp(source).metadata()).pages, 3);
  const limit = 350;
  await assertVisibleBlueStill(await encodeArchiveImage(source, limit), limit);
});

test('a white static photo still follows the ordinary encoding path', async () => {
  const source = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'white' } }).png().toBuffer();
  const result = await encodeArchiveImage(source, 350);
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, 'webp');
  assert.deepEqual([metadata.width, metadata.height], [64, 48]);
  assert.ok(result.length <= 350);
});

test('animation with no visible frame in the bounded sample stays missing', async () => {
  const frames = Array.from({ length: 24 }, (_, i) => [255, 255, 255, i % 2 ? 255 : 0]);
  const source = await animation([...frames, [20, 30, 160, 255]], 'webp');
  assert.equal((await sharp(source).metadata()).pages, 25);
  await assert.rejects(encodeArchiveImage(source, 350), /IMAGE_NO_VISIBLE_FRAME/);
});

test('an over-limit article samples the whole gallery while storing at most 32 URLs', async () => {
  const state = fixture();
  const photos = Array.from({ length: 60 }, (_, id) => photo(id));
  const article = { id: 1, eventId: 1, approvalId: 1, url, blocks: [paragraph('正文'), ...photos], linked: true, scope };
  state.assets.set(1, article);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
  let active = 0, maxActive = 0;
  const capture = createArchiveCapture({ verify: async () => ({ blocks: article.blocks }), download: async () => {
    maxActive = Math.max(maxActive, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return png;
  } });
  assert.deepEqual(await capture(state.pool, scope, article), { saved: 32, missing: 28, reason: 'limit', retryable: false });
  assert.equal(maxActive, 3);
  for (const block of [photos[0], photos.at(-1)]) assert.ok(await dao.archivedImage(state.conn, scope, 1, hash(block.url)));
});

test('最后一张配图符合单图上限但压缩后仍超过整篇剩余容量时，不提示重试', async () => {
  const photos = Array.from({ length: 32 }, (_, id) => photo(id));
  const article = { id: 1, url, blocks: [paragraph('正文'), ...photos],
    imageKeys: photos.slice(0, -1).map(block => hash(block.url)), imageBytes: 31 * 124 * 1024 };
  const { pending, bytesLeft } = archiveImagePlan(article);
  assert.deepEqual(pending, [photos.at(-1).url]);
  const raw = { width: 600, height: 1200, channels: 3 };
  const pixels = createHash('shake256', { outputLength: raw.width * raw.height * raw.channels }).update('offline').digest();
  const png = await sharp(pixels, { raw }).png().toBuffer();
  assert.ok((await encodeArchiveImage(png, 768 * 1024)).length <= 768 * 1024);
  await assert.rejects(encodeArchiveImage(png, bytesLeft), /IMAGE_TOO_LARGE/);
  const capture = createArchiveCapture({ verify: async () => article, download: async () => png, external: () => false });
  assert.deepEqual(await capture(null, scope, article), { saved: 31, missing: 1, reason: 'limit', retryable: false });
});

test('the third archive and duplicate work report busy; retry downloads only missing images', async () => {
  const state = fixture();
  const items = [1, 2, 3].map(id => ({
    id, eventId: id, approvalId: id, url, blocks: [paragraph('正文'), a, b], linked: true, scope,
  }));
  for (const item of items) state.assets.set(item.id, item);
  const first = Buffer.from(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer());
  const changed = Buffer.from(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer());
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let started = 0, allowB = false;
  const reads = [];
  const capture = createArchiveCapture({
    async verify(item) {
      if (++started === 2) ready.resolve();
      await release.promise;
      return { blocks: item.blocks };
    },
    async download(url) {
      reads.push(url);
      if (url === b.url && !allowB) throw Error('offline');
      return allowB ? changed : first;
    },
  });
  const running = items.slice(0, 2).map(article => capture(state.pool, scope, article));
  await ready.promise;
  try {
    for (const item of [items[0], items[2]]) {
      assert.deepEqual(await capture(state.pool, scope, item), { saved: 0, missing: 2, reason: 'busy', retryable: true });
    }
    assert.equal(started, 2);
  } finally { release.resolve(); }
  await Promise.all(running);
  assert.deepEqual(await capture(state.pool, scope, items[2]), { saved: 1, missing: 1, reason: 'incomplete', retryable: true });
  const old = await dao.archivedImage(state.conn, scope, 3, hash(a.url));
  reads.length = 0;
  allowB = true;
  assert.deepEqual(await capture(state.pool, scope, { ...items[2], imageKeys: [hash(a.url)], imageBytes: old.length }),
    { saved: 2, missing: 0 });
  assert.deepEqual(reads, [b.url]);
  assert.deepEqual(await dao.archivedImage(state.conn, scope, 3, hash(a.url)), old);
});

test('retry blocks credential-bearing and private sources before a network request', async t => {
  const dns = t.mock.method(require('node:dns').promises, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  const https = t.mock.method(require('node:https'), 'request', () => { throw Error('must not open a connection'); });
  const capture = createArchiveCapture({ download: async () => assert.fail('unverified pages must not download images') });
  const article = { id: 1, eventId: 1, approvalId: 1, title: '正文', blocks: [paragraph('已确认正文'), a] };
  const pool = { getConnection: async () => assert.fail('unverified pages must not write') };
  for (const unsafe of ['https://127.0.0.1/private', 'https://private.example.org/article',
    'https://user:pass@example.org/article', 'https://news.example.org/article?token=private-value']) {
    assert.deepEqual(await capture(pool, scope, { ...article, url: unsafe }),
      { saved: 0, missing: 1, reason: 'source_unavailable', retryable: true });
  }
  assert.deepEqual(await capture(pool, scope, { ...article, url, unverified: true }),
    { saved: 0, missing: 1, reason: 'archive_unverified', retryable: false });
  assert.equal(dns.mock.calls.length, 1);
  assert.equal(https.mock.calls.length, 0);
});

test('legacy repair needs a pinned revision and preserves repeated image order', async t => {
  const current = [a, b, a];
  const article = { id: 1, url, revisionId: 19, title: '旧稿', publishedAt: '2026-01-01' };
  const html = (text, photos) => ['<p>' + text + '</p>', ...photos.map(block => '<img src="' + block.url + '">')];
  const pinned = { id: 19, url, blocks: html('已确认正文', current) };
  const wrongOrder = { ...pinned, blocks: html('替换正文', [a, a, b]) };
  const report = { ...article, publisher: '同名媒体', blocks: [paragraph('替换正文'), a, a, b] };
  const ctx = { scope, reports: new Map([[url, report]]) };
  const snapshots = t.mock.method(dao, 'articleSnapshots', async () => new Map([[19, wrongOrder]]));
  const writes = [];
  const db = { async query(sql, params) {
    if (sql.startsWith('SELECT')) return [[{ id: 1, blocks: JSON.stringify(current), partial: 0 }]];
    writes.push(params);
    return [{ affectedRows: 1 }];
  } };
  assert.equal(legacySearchText({ ...article, savedBlocks: current }, report), '');
  assert.equal(legacySearchText({ ...article, savedBlocks: current, revisionBlocks: wrongOrder.blocks }), '');
  const mismatch = { ...article };
  await loadArchives(db, ctx, [mismatch], { includeLayout: true });
  assert.deepEqual(mismatch.archive.blocks, current);
  assert.equal(mismatch.archive.partial, true);
  assert.equal(writes.length, 0);
  snapshots.mock.mockImplementation(async () => new Map([[19, pinned]]));
  const restored = { ...article };
  await loadArchives(db, ctx, [restored], { includeLayout: true });
  assert.deepEqual(restored.archive.blocks, [paragraph('已确认正文'), ...current]);
  assert.equal(writes.length, 1);
  assert.equal(restored.archive.partial, false);
  assert.equal(forReader(restored.archive).partial, true);

  const fallback = { ...pinned, blocks: pinned.blocks.slice(1), plainText: '只有原文，没有段落位置' };
  snapshots.mock.mockImplementation(async () => new Map([[19, fallback]]));
  const partial = { ...article };
  await loadArchives(db, ctx, [partial], { includeLayout: true, capture: true });
  assert.deepEqual(partial.archive.blocks, [paragraph(fallback.plainText), ...current]);
  assert.equal(partial.archive.partial, true);
  assert.equal(partial.capture.unverified, true);
  assert.equal(writes.length, 2);
});

test('旧纯图归档从锁定版补回正文，按能否还原段落位置写入 partial', activityDbTest, () => sandbox(async db => {
  const manifest = [a, b, a];
  const images = manifest.map(block => '<img src="' + block.url + '">');
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'赛后回顾',7);
    INSERT INTO activity_assets(id,event_id,article_id,revision_id,channel,title,source_url,url_hash,state)
      VALUES (1,1,1,1,'公众号','赛后回顾',?,?,'linked');
    UPDATE wechat_monitor_articles SET source_url=? WHERE id=1`, [scope, url, hash(url), url]);
  for (const [previous, source, plain, partial] of [
    [0, ['<p style="color:#125">原文</p>', ...images], '', 0],
    [1, ['<p style="color:#125">原文</p>', ...images], '编辑校订', 0],
    [0, images, '', 1],
  ]) {
    await db.query(`UPDATE wechat_monitor_revisions SET blocks=?,plain_text='原文' WHERE id=1;
      REPLACE INTO activity_article_archives(asset_id,blocks,plain_text,partial) VALUES (1,?,?,?)`,
    [JSON.stringify(source), JSON.stringify(manifest), plain, previous]);
    const [article] = await dao.linkedArticles(db, scope, [1], 1);
    await loadArchives(db, { scope }, [article], { capture: true, includeLayout: true });
    const [[saved]] = await db.query('SELECT * FROM activity_article_archives WHERE asset_id=1');
    assert.deepEqual(saved.blocks, [paragraph('原文'), ...manifest]);
    assert.equal(saved.plain_text, plain || '原文');
    assert.equal(saved.partial, partial);
    assert.equal(Boolean(saved.wechat_layout), !partial);
    assert.deepEqual(article.archive.blocks, saved.blocks);
    assert.equal(article.archive.partial, !!partial);
    assert.equal(article.capture.unverified, !!partial);
  }
}));

test('photo matching cannot share a source URL between archived editions', async () => {
  const readIds = [];
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const matcher = createMatcher({
    readThumbnail: async () => bytes,
    download: async () => assert.fail('the matcher must not fetch a live or legacy image'),
    compare: async queries => queries.map(({ group }) => [[.99, true, group + 1]]),
  });
  const articles = [1, 2, 3].map(id => ({ id, archive: { blocks: [a], imageKeys: id < 3 ? [hash(a.url)] : [] } }));
  const input = { articles, scope, projectId: 1, photos: [1, 2].map(id => ({ id, thumbUrl: `fixture/${id}` })),
    readArchived: async (_scope, url, _signal, id) => {
      assert.equal(url, a.url);
      readIds.push(id);
      return bytes;
    } };
  const { matches } = await matcher(input);
  assert.deepEqual(readIds, [1, 2]);
  assert.deepEqual(matches.map(row => row.photoIds), [[1], [2], []]);
  assert.equal(matches[2].state, 'unavailable');
});

test('capture does not hold a database lock during download or write after a new approval',
  { ...activityDbTest, timeout: 7000 }, () => sandbox(async db => {
    const article = { id: 1, eventId: 1, url, blocks: [paragraph('已确认正文'), a] };
    await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'离线会务',7);
      INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
      INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
        VALUES (1,1,'公众号','离线正文',?,?,'linked');
      INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,?,'已确认正文')`,
    [scope, url, hash(url), JSON.stringify(article.blocks)]);
    const context = { workspace: { userId: 7 } };
    article.approvalId = await dao.record(db, context, article.eventId, 'linked', { assetId: article.id });
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    const downloading = Promise.withResolvers(), resume = Promise.withResolvers();
    const capture = createArchiveCapture({
      verify: async () => ({ blocks: article.blocks }),
      download: async () => { downloading.resolve(); await resume.promise; return png; },
    });
    const pending = capture(db, scope, article);
    await downloading.promise;
    try {
      await dao.setAssetState(db, article.eventId, article.id, 'excluded');
      await dao.record(db, context, article.eventId, 'excluded', { assetId: article.id });
      await dao.setAssetState(db, article.eventId, article.id, 'linked');
      const laterApproval = await dao.record(db, context, article.eventId, 'linked', { assetId: article.id });
      resume.resolve();
      assert.deepEqual(await pending, { saved: 0, missing: 1, reason: 'access_changed', retryable: false });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);

      const reapproved = { ...article, approvalId: laterApproval };
      assert.deepEqual(await capture(db, scope, reapproved, async () => false), { saved: 0, missing: 1, reason: 'access_changed', retryable: false });
      assert.equal(await dao.archivedImage(db, scope, article.id, hash(a.url)), undefined);
      assert.deepEqual(await capture(db, scope, reapproved, async () => true), { saved: 1, missing: 0 });
      assert.equal((await sharp(await dao.archivedImage(db, scope, article.id, hash(a.url))).metadata()).format, 'webp');
    } finally { resume.resolve(); }
  }));

test('confirmation and authorized retry supplement a stored edition without replacing bytes or accepting URLs',
  { ...activityDbTest, timeout: 8000 }, async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
    const stored = await encodeArchiveImage(png);
    const blocks = [paragraph('已确认正文'), a, b];
    const reads = [];
    const capture = createArchiveCapture({
      verify: async article => ({ blocks: article.blocks }),
      download: async address => { reads.push(address); return png; },
    });
    let busy = true;
    await sandbox(async (db, base) => {
      const root = base + '/api/activity-assets';
      const path = root + '/events/1/assets/1';
      const reader = root + '/albums/1/articles/1';
      const send = (body, headers = {}) => fetch(path, { method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (1,?,'离线会务',7);
        INSERT INTO activity_albums(event_id,project_id) VALUES (1,1);
        INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
          VALUES (1,1,'公众号','离线正文',?,?,'pending');
        INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,?,'已确认正文');
        INSERT INTO activity_article_archive_images VALUES (1,?,?,?)`,
      [scope, url, hash(url), JSON.stringify(blocks), hash(a.url), digest(stored), stored]);
      const linked = await send({ state: 'linked', previousState: 'pending' });
      assert.equal(linked.status, 200);
      assert.deepEqual((await linked.json()).images, { saved: 1, missing: 1, reason: 'busy', retryable: true });
      const status = await (await fetch(reader)).json();
      assert.deepEqual(status.archiveRetry, { eventId: 1 });
      busy = false;
      const retry = { action: 'retryArchiveImages', url: 'http://127.0.0.1/private', blocks: [] };
      assert.equal((await send(retry, { 'x-test-role': 'viewer' })).status, 403);
      assert.equal((await send(retry, { 'x-test-unit': '30' })).status, 404);
      assert.equal((await (await fetch(reader, { headers: { 'x-test-role': 'viewer' } })).json()).archiveRetry, undefined);
      assert.deepEqual(reads, []);
      const result = await send(retry);
      assert.equal(result.status, 200);
      assert.deepEqual((await result.json()).images, { saved: 2, missing: 0 });
      assert.deepEqual(reads, [b.url]);
      assert.deepEqual(await dao.archivedImage(db, scope, 1, hash(a.url)), stored);
      assert.deepEqual((await (await send(retry)).json()).images, { saved: 2, missing: 0 });
      assert.deepEqual(reads, [b.url]);
      await send({ state: 'pending', previousState: 'linked' });
      assert.equal((await send(retry)).status, 409);
      assert.deepEqual(reads, [b.url]);
    }, new Map(), undefined, new Map(), undefined, undefined, undefined, (pool, workspace, article, authorize) =>
      busy ? { saved: article.imageKeys.length, missing: 1, reason: 'busy', retryable: true }
        : capture(pool, workspace, article, authorize));
  });
