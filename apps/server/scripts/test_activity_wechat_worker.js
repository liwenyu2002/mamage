const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const { createReplenisher } = require('../lib/activity_wechat_worker');
const { parseWechatEdition } = require('../lib/activity_wechat_edition');
const { copyArticle } = require('../lib/queries/activity_related_albums');
const { hash } = require('../lib/wechat_monitor_content');

const feeds = new Map([['10:20', new Map([['active', { kind: 'wechat', account: '学校发布' }]])]]);
const url = 'https://mp.weixin.qq.com/s?__biz=TEST_ACCOUNT&mid=101&idx=1&sn=example';
const title = '实践活动现场报道';
const body = '同学们在实践基地分组开展观测，记录各组数据，并在现场交流了实践心得。';
const img = '<img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/fixture-1/640?wx_fmt=jpeg" data-w="1080" data-ratio="0.666667">';
const html = `<h1 id="activity-name">${title}</h1><a id="js_name">学校发布</a>
  <span id="publish_time">2024年4月2日</span><div id="js_content"><p>${body}</p>${img}</div>`;
const file = path.join(__dirname, 'migrations/20261227_016_activity_wechat_archive_jobs.sql');
const reference = 'cos:v1:' + 'a'.repeat(64);
const photo = () => sharp({ create: { width: 64, height: 64, channels: 3, background: '#4D6789' } }).jpeg().toBuffer();

async function illustrated(db, page = html, layout = reference) {
  const { blocks } = parseWechatEdition({ url, title, publishedAt: '2024-04-02' }, page);
  await db.query('UPDATE activity_article_archives SET blocks=?,wechat_layout=?,partial=0 WHERE asset_id=101',
    [JSON.stringify(blocks), layout]);
  return blocks.filter(block => block.type === 'image').map(block => block.url);
}

async function seed(db) {
  await db.query(fs.readFileSync(file, 'utf8'));
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (101,'10:20','实践',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (101,1);
    INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,published_at,state)
      VALUES (101,101,'公众号',?,?,'hash','2024-04-02','linked');
    INSERT INTO activity_history(event_id,actor_id,asset_id,action) VALUES (101,7,101,'linked');
    INSERT INTO activity_intel_articles(id,scope_key,feed_key,url_hash,version,channel,title,source_url,published_at,summary,plain_text)
      VALUES (101,'10:20','active','hash','first','公众号',?,?,'2024-04-02','摘要',?);
    INSERT INTO activity_intel_reviews VALUES (101,101,'first');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial) VALUES (101,?,?,1)`,
  [title, url, title, url, body, JSON.stringify([{ type: 'paragraph', text: body }]), body]);
}

function offlineJob(page = html, imageKeys = [], partial = 0) {
  const job = { id: 101, eventId: 101, approvalId: 1, attempts: 0, partial,
    scope: '10:20', feedKey: 'active', url, title, publishedAt: '2024-04-02' };
  const { blocks } = parseWechatEdition(job, page);
  const state = { now: 1000, leader: true, owned: 1, linked: true, writes: [], records: [], blocks, inserted: [] };
  let pending;
  const conn = {
    release() {}, async beginTransaction() {}, async rollback() { pending = undefined; },
    async commit() {
      if (pending) state.records.push(pending);
      pending = undefined;
    },
    async query(sql, params) {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('IS_USED_LOCK')) return [[{ owned: state.owned }]];
      if (sql.includes('RELEASE_LOCK')) return [[]];
      const last = state.records.at(-1);
      if (sql.startsWith('INSERT INTO runtime_state')) {
        state.blockedUntil = Math.max(state.blockedUntil || 0, params[0]);
        return [{}];
      }
      if (sql.includes("state='blocked'")) {
        const shared = sql.includes('FROM runtime_state') && state.blockedUntil > params[0];
        return [shared || (last?.state === 'blocked' && last.next > params.at(-1)) ? [{}] : []];
      }
      if (sql.startsWith('INSERT INTO activity_wechat_archive_jobs')) {
        const [, , attempts, status, code, next] = params;
        pending = { attempts, state: status, code, next };
        if (code === state.stopOnCode) state.leader = false;
        return [{}];
      }
      if (sql.includes('JSON_ARRAYAGG')) {
        return [[{ id: job.id, blocks: structuredClone(state.blocks), imageKeys: [...imageKeys], imageBytes: state.imageBytes, partial }]];
      }
      if (sql.includes('SELECT c.asset_id FROM activity_article_archives c')) {
        assert.match(sql, /c.blocks=CAST\(\? AS JSON\) FOR UPDATE/);
        return [params.at(-1) === JSON.stringify(state.blocks) ? [{ asset_id: job.id }] : []];
      }
      if (sql.includes('SELECT id,action FROM activity_history')) return [[{ id: job.approvalId, action: 'linked' }]];
      if (sql.includes('SELECT image_key AS imageKey')) return [imageKeys.map(imageKey => ({ imageKey, imageBytes: 123 }))];
      if (sql.startsWith('INSERT INTO activity_article_archive_images')) {
        state.inserted.push(...params[0].map(([, key]) => key));
        return [{}];
      }
      if (sql.includes('JOIN activity_wechat_archive_jobs')) {
        if (!state.linked) return [[]];
        if (!sql.includes('FOR UPDATE') && last && (last.next > state.now || last.state === 'review')) return [[]];
        return [[{ ...job, attempts: last?.attempts || 0 }]];
      }
      if (sql.startsWith('SELECT')) return [[{ ...job }]];
      state.writes.push(sql);
      return [{}];
    },
  };
  state.run = options => createReplenisher({ db: { getConnection: async () => conn }, feeds,
    clock: () => state.now, read: async () => ({ html: page }), ...options })(() => state.leader);
  return state;
}

test('剩余容量装不下最后一张时结束补图，下载中断仍可重试', async () => {
  const page = html.replace(img, Array.from({length: 8}, (_, i) => img.replace('fixture-1', 'fixture-' + i)).join(''));
  for (const interrupted of [false, true]) {
    const keys = [];
    const job = offlineJob(page, keys);
    const photos = job.blocks.filter(block => block.type === 'image');
    assert.equal(photos.length, 8);
    keys.push(...photos.slice(0, -1).map(block => hash(block.url)));
    job.imageBytes = 4 * 1024 * 1024 - 2048;
    let attempts = 0;
    const result = await job.run({ download: async url => {
      attempts++;
      assert.equal(url, photos.at(-1).url);
      if (interrupted) throw Error('IMAGE_TOO_LARGE');
      const raw = { width: 160, height: 160, channels: 3 };
      const pixels = require('node:crypto').createHash('shake256', {outputLength: 160*160*3}).update('fixture').digest();
      return sharp(pixels, {raw}).png().toBuffer();
    } });
    assert.equal(attempts, 1);
    assert.deepEqual(result, interrupted ? {state:'retry', code:'unavailable'} : {state:'done',code:'limit'});
    assert.deepEqual(job.inserted, []);
  }
});

test('旧版残稿只给逐块相同的已有图位补缺，重复图片只下载一次，不重写存档', async t => {
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  const second = img.replace('fixture-1', 'fixture-2');
  const page = html.replace(img, img + second + second);
  const keys = [];
  const job = offlineJob(page, keys, 1);
  const [first, missing] = job.blocks.filter(block => block.type === 'image');
  keys.push(hash(first.url));
  const before = structuredClone(job.blocks);
  const downloads = [];
  const result = await job.run({ download: async src => { downloads.push(src); return photo(); } });
  assert.deepEqual(result, { state: 'done', code: 'complete' });
  assert.deepEqual(downloads, [missing.url]);
  assert.deepEqual(job.inserted, [hash(missing.url)]);
  assert.deepEqual(job.blocks, before);
  assert.deepEqual(job.writes, []);
});

test('残稿手改正文、图序、图位或图片数与原文不符时不推断缺图', async () => {
  const second = img.replace('fixture-1', 'fixture-2');
  const page = html.replace(img, img + second);
  for (const changed of [page.replace(body, body + '编者按'), page.replace(img + second, second + img),
    page.replace('<p>' + body + '</p>' + img, img + '<p>' + body + '</p>'), page.replace(second, '')]) {
    const job = offlineJob(page, [], 1);
    let downloads = 0;
    const result = await job.run({ read: async () => ({ html: changed }), download: async () => { downloads++; } });
    assert.deepEqual(result, { state: 'review', code: 'edition_mismatch' });
    assert.equal(downloads, 0);
    assert.deepEqual(job.writes, []);
    assert.deepEqual(job.inserted, []);
  }
});

test('残稿已存齐不读上游，读取时改为纯文字也不替换正文', async () => {
  const keys = [];
  const full = offlineJob(html, keys, 1);
  keys.push(hash(full.blocks.find(block => block.type === 'image').url));
  let reads = 0;
  assert.equal((await full.run({ read: async () => { reads++; return { html }; } })).state, 'done');
  assert.equal(reads, 0);
  assert.equal(full.records.at(-1).attempts, 0);
  const edited = offlineJob(html, [], 1);
  const result = await edited.run({ read: async () => {
    edited.blocks = [{ type: 'paragraph', text: body }];
    return { html };
  } });
  assert.equal(result.state, 'review');
  assert.deepEqual(edited.writes, []);
  assert.deepEqual(edited.inserted, []);
});

test('残稿下载中被手改时按内容复核，不以时间戳覆盖', async t => {
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  const job = offlineJob(html, [], 1);
  await job.run({ download: async () => {
    job.blocks[0].text = '保留手改';
    return photo();
  } });
  assert.equal(job.blocks[0].text, '保留手改');
  assert.deepEqual(job.inserted, []);
  assert.deepEqual(job.writes, []);
});

test('原文 503 按 Retry-After 和原有退避中较长者重试，第三次失败停止', async t => {
  const job = offlineJob();
  const { readPublicArticle } = require('../lib/activity_wechat_browser');
  const delays = ['7200', '60', '86400'];
  const open = t.mock.method(require('../lib/public_remote_fetch'), 'openPublicHttps', async target => ({
    url: target, response: Object.assign(Readable.from([]), {
      statusCode: 503, headers: { 'retry-after': delays.shift() },
    }),
  }));
  const run = () => job.run({ read: readPublicArticle });
  for (const [i, hours] of [2, 6].entries()) {
    assert.deepEqual(await run(), { state: 'retry', code: 'unavailable' });
    const next = job.now + hours * 3600000;
    assert.equal(job.records.at(-1).next, next);
    job.now = next - 1;
    assert.equal(await run(), undefined);
    assert.equal(open.mock.callCount(), i + 1);
    job.now++;
  }
  assert.deepEqual(await run(), { state: 'review', code: 'unavailable' });
  assert.equal(open.mock.callCount(), 3);
  assert.equal(job.blockedUntil, undefined);
});

test('原文 503 给出 HTTP 日期时，维护结束前不耗尽三次补图机会', async t => {
  t.mock.method(require('../lib/activity_archive_storage'), 'enabled', () => false);
  const job = offlineJob(), start = Date.parse('2026-06-04T00:00:00Z'), hour = 3600000;
  const { readPublicArticle } = require('../lib/activity_wechat_browser');
  t.mock.method(Date, 'now', () => job.now);
  const open = t.mock.method(require('../lib/public_remote_fetch'), 'openPublicHttps', async target => ({
    url: target, response: Object.assign(Readable.from([]), {
      statusCode: 503, headers: { 'retry-after': new Date(start + 8 * hour).toUTCString() },
    }),
  }));
  for (const hours of [0, 1, 7]) {
    job.now = start + hours * hour;
    await job.run({ read: readPublicArticle });
  }
  assert.equal(open.mock.callCount(), 1);
  assert.equal(job.records.at(-1).next, start + 8 * hour);
  job.now = start + 8 * hour;
  assert.deepEqual(await job.run({ download: photo }), { state: 'done', code: 'complete' });
  assert.equal(job.records.at(-1).attempts, 2);
});

test('限流冷却期间配图已补齐，期满只核对本地进度，不多记尝试', async () => {
  for (const partial of [0, 1]) {
    const keys = [], job = offlineJob(html, keys, partial);
    let reads = 0;
    const run = () => job.run({ read: async () => {
      reads++;
      throw Object.assign(Error(), { code: 'SOURCE_RATE_LIMITED' });
    } });
    assert.deepEqual(await run(), { state: 'blocked', code: 'restricted' });
    keys.push(hash(job.blocks.find(block => block.type === 'image').url));
    job.now += 86400000 - 1;
    assert.equal(await run(), undefined);
    job.now++;
    assert.deepEqual(await run(), { state: 'done', code: 'complete' });
    assert.equal(reads, 1);
    assert.equal(job.records.at(-1).attempts, 1);
  }
});

test('冷却后最后一次下载失败时，同版已被并发补齐则记为完成', async () => {
  const keys = [], job = offlineJob(html, keys);
  let downloads = 0;
  const run = () => job.run({ download: async src => {
    downloads++;
    if (downloads === 3) keys.push(hash(src));
    throw Object.assign(Error(), { httpStatus: downloads === 2 ? 429 : 503 });
  } });
  assert.equal((await run()).state, 'retry');
  job.now += 3600000;
  assert.equal((await run()).state, 'blocked');
  job.now += 86400000;
  assert.deepEqual(await run(), { state: 'done', code: 'complete' });
  assert.deepEqual(job.records.at(-1), { attempts: 3, state: 'done', code: 'complete', next: 0 });
  assert.deepEqual(job.inserted, []);
  assert.deepEqual(job.writes, []);
});

test('并发补齐不能取消限流冷却，也不能用改版后的库存确认旧版', async () => {
  for (const httpStatus of [429, 503]) {
    const keys = [], job = offlineJob(html, keys);
    const result = await job.run({ download: async src => {
      keys.push(hash(src));
      if (httpStatus === 503) job.blocks[0].text = '编辑已校订正文';
      throw Object.assign(Error(), { httpStatus });
    } });
    if (httpStatus === 429) {
      assert.deepEqual(result, { state: 'blocked', code: 'restricted' });
      assert.equal(job.blockedUntil, job.now + 86400000);
    } else assert.notEqual(result.state, 'done');
    assert.deepEqual(job.writes, []);
  }
});

test('原文读取前已提交占用，失主后跨实例按 1h、6h 恢复，第三次中断后停止', async () => {
  const job = offlineJob();
  const seen = [];
  const run = () => job.run({ read: async () => {
    seen.push(job.records.at(-1));
    job.leader = false;
    return { html };
  } });
  for (const [i, hours] of [1, 6, 6].entries()) {
    await run();
    assert.deepEqual(seen[i], { attempts: i + 1, state: 'retry', code: 'capturing', next: job.now + hours * 3600000 });
    job.leader = true;
    job.now = seen[i].next - 1;
    await run();
    assert.equal(seen.length, i + 1);
    job.now++;
  }
  await run();
  assert.equal(seen.length, 3);
  assert.equal(job.records.at(-1).state, 'review');
  assert.equal(job.records.at(-1).attempts, 3);
  assert.deepEqual(job.writes, []);
});

test('配图下载中失主后停止余图，已收到的 429 仍保护整队', async () => {
  const page = html.replace(img, Array.from({ length: 8 }, (_, i) => img.replace('fixture-1', 'image-' + i)).join(''));
  for (const httpStatus of [503, 429]) {
    const job = offlineJob(page);
    let attempts = 0;
    await job.run({ download: async () => {
      attempts++;
      job.leader = false;
      throw Object.assign(Error(), { httpStatus });
    } });
    assert.equal(attempts, 1);
    const last = job.records.at(-1);
    assert.equal(last.attempts, 1);
    assert.equal(last.state, httpStatus === 429 ? 'blocked' : 'retry');
    assert.equal(last.next, job.now + (httpStatus === 429 ? 24 : 1) * 3600000);
    assert.deepEqual(job.writes, []);
  }
});

test('失主与原文限流同时发生时仍保留 24 小时冷却，连续限流不无限请求', async () => {
  const job = offlineJob();
  let reads = 0;
  const run = () => job.run({ read: async () => {
    reads++;
    job.leader = false;
    throw Object.assign(Error(), { code: 'SOURCE_RATE_LIMITED' });
  } });
  for (let i = 1; i <= 3; i++) {
    await run();
    assert.deepEqual(job.records.at(-1), { attempts: i, state: 'blocked', code: 'restricted', next: job.now + 86400000 });
    job.leader = true;
    job.now += 86400000 - 1;
    assert.equal(await run(), undefined);
    job.now++;
  }
  assert.equal((await run()).state, 'review');
  assert.equal(reads, 3);
  assert.deepEqual(job.writes, []);
});

test('撤回关联时原文验证或配图拒绝仍冷却整队，普通故障不冷却', async () => {
  for (const phase of ['verification', 'image', 'offline']) {
    const job = offlineJob();
    const revoke = async () => {
      job.linked = false;
      if (phase === 'verification') throw Object.assign(Error(), { code: 'SOURCE_VERIFICATION_REQUIRED' });
      throw Object.assign(Error(), { httpStatus: phase === 'image' ? 429 : 503 });
    };
    await job.run(phase === 'verification' ? { read: revoke } : { download: revoke });
    assert.equal(job.linked, false);
    assert.deepEqual(job.records.map(row => row.code), ['capturing']);
    assert.deepEqual(job.writes, []);
    assert.deepEqual(job.inserted, []);
    assert.equal(job.blockedUntil, phase === 'offline' ? undefined : job.now + 86400000);
    // Re-link after the reservation expires. Only the queue deadline can stop a new worker.
    job.linked = true;
    job.now += 86400000 - 1;
    let reads = 0;
    const run = () => job.run({ read: async () => { reads++; throw Error('offline'); } });
    await run();
    assert.equal(reads, phase === 'offline' ? 1 : 0);
    job.now++;
    await run();
    assert.equal(reads, 1);
  }
});

test('提交外部结果前失主时回滚结果，保留原占用', async () => {
  const job = offlineJob();
  job.stopOnCode = 'edition_mismatch';
  await job.run({ read: async () => ({ html: html.replace(title, '不同报道') }) });
  assert.deepEqual(job.records.map(row => row.code), ['capturing']);
});

test('失去任务锁时不得发起原文读取', async () => {
  const job = offlineJob();
  job.owned = 0;
  let reads = 0;
  await assert.rejects(job.run({ read: async () => { reads++; return { html }; } }), { code: 'JOB_LOCK_LOST' });
  assert.equal(reads, 0);
  assert.deepEqual(job.records, []);
});

test('微信图片响应 403/429 后整队冷却 24 小时，保留较完整的旧版', async t => {
  const page = html.replace(img, img + img.replace('fixture-1', 'fixture-2'));
  const { blocks } = parseWechatEdition({ url, title, publishedAt: '2024-04-02' }, page);
  const [saved, missing] = blocks.filter(b => b.type === 'image');
  const job = offlineJob(page, [hash(saved.url)]);
  let reads = 0;
  t.mock.method(require('node:dns').promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const requests = [], statuses = [403, 429];
  t.mock.method(require('node:https'), 'request', (target, options, respond) => {
    const statusCode = statuses[requests.length];
    requests.push(target.href);
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => respond(Object.assign(Readable.from([]), { statusCode, headers: {} }));
    return request;
  });
  const run = (source = page) => job.run({ read: async () => { reads++; return { html: source }; } });
  for (let i = 0; i < statuses.length; i++) {
    assert.deepEqual(await run(), { state: 'blocked', code: 'restricted' });
    assert.equal(job.records.at(-1).next, job.now + 86400000);
    job.now += 86400000 - 1;
    assert.equal(await run(), undefined);
    job.now++;
  }
  assert.equal(reads, 2);
  assert.deepEqual(await run(html), { state: 'review', code: 'edition_mismatch' });
  assert.deepEqual(requests, [missing.url, missing.url]);
  assert.deepEqual(job.writes, []);
});

test('后台补图需同工作空间、有效订阅及当前版本，失败后可复用正文补图，完成后不再请求', activityDbTest, () => sandbox(async db => {
  await seed(db);
  await db.query('UPDATE activity_article_archives SET wechat_layout=? WHERE asset_id=101', [reference]);
  let now = Date.now(), calls = 0, downloads = 0;
  const run = createReplenisher({ db, feeds, clock: () => now, read: async value => {
    calls++; assert.equal(value, url); return { html, finalUrl: value };
  }, download: async () => {
    if (++downloads === 1) throw Error('connection lost');
    return photo();
  } });
  for (const [key, bad, good] of [['version', 'edited', 'first'], ['feed_key', 'off', 'active'], ['scope_key', '10:30', '10:20']]) {
    await db.query('UPDATE activity_intel_articles SET ??=? WHERE id=101', [key, bad]);
    assert.equal(await run(), undefined);
    await db.query('UPDATE activity_intel_articles SET ??=? WHERE id=101', [key, good]);
  }
  await db.query('INSERT INTO activity_albums(event_id,project_id) VALUES (101,4)');
  await run();
  assert.equal(calls, 0);
  await db.query('UPDATE activity_albums SET detached=1 WHERE project_id=4');
  assert.equal((await run()).state, 'retry');
  assert.equal(await run(), undefined);
  now += 3600000;
  assert.equal((await run()).state, 'done');
  await run();
  assert.equal(calls, 2);
  const [[info]] = await db.query(`SELECT partial, wechat_layout IS NOT NULL AS styled,
    (SELECT COUNT(*) FROM activity_article_archive_images WHERE asset_id=101) AS n FROM activity_article_archives WHERE asset_id=101`);
  assert.deepEqual(info, { partial: 0, styled: 1, n: 1 });
}));

test('纯文字稿升级后，后台下载失败不会让已由人工补齐的图文再次排队', activityDbTest, () => sandbox(async (db, base) => {
  await seed(db);
  let now = 1000, manual;
  const run = createReplenisher({ db, feeds, clock: () => now, read: async () => ({ html }), download: async () => {
    const response = await fetch(base + '/api/activity-assets/events/101/assets/101', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'retryArchiveImages' }),
    });
    manual = await response.json();
    throw Error('connection lost');
  } });
  const result = await run();
  assert.deepEqual(manual?.images, { saved: 1, missing: 0 });
  assert.deepEqual(result, { state: 'done', code: 'complete' });
  now += 3600000;
  assert.equal(await run(), undefined);
}, feeds, undefined, new Map(), photo));

test('验证页跨进程冷却，正文变化和审批撤回均不允许写入', activityDbTest, () => sandbox(async db => {
  await seed(db);
  let now = 1000, calls = 0;
  const run = read => createReplenisher({ db, feeds, clock: () => now, read, download: async () => { throw Error('offline'); } })();
  assert.equal((await run(async () => { throw Object.assign(Error(), { code: 'SOURCE_VERIFICATION_REQUIRED' }); })).state, 'blocked');
  now += 18 * 3600000;
  assert.equal(await run(async () => { calls++; return { html }; }), undefined);
  assert.equal(calls, 0);
  now += 6 * 3600000;
  assert.equal((await run(async () => ({ html: html.replace('学校发布', '另一公众号') }))).state, 'review');
  await db.query("INSERT INTO activity_history(event_id,actor_id,asset_id,action) VALUES (101,7,101,'linked')");
  assert.equal((await run(async () => ({ html: html.replace(body, '重新编辑。' + body) }))).state, 'review');
  await db.query("INSERT INTO activity_history(event_id,actor_id,asset_id,action) VALUES (101,7,101,'linked')");
  await run(async () => {
    calls++;
    await db.query("UPDATE activity_assets SET state='excluded' WHERE id=101");
    return { html };
  });
  assert.equal(calls, 1);
  const [[{ partial }]] = await db.query('SELECT partial FROM activity_article_archives WHERE asset_id=101');
  assert.equal(partial, 1);
}));

async function copyToSecondAlbum(db) {
  await db.query(`INSERT INTO activity_events(id,scope_key,name,created_by) VALUES (102,'10:20','实践分册',7);
    INSERT INTO activity_albums(event_id,project_id) VALUES (102,2)`);
  await copyArticle(db, { workspace: { userId: 7 } }, { id: 101, eventId: 101 }, 102);
}

test('下载期间撤回原文关联，其他相册在拒绝后 24 小时内不再读取', activityDbTest, () => sandbox(async db => {
  await seed(db);
  await illustrated(db);
  await copyToSecondAlbum(db);
  let now = 1000, reads = 0;
  const run = () => createReplenisher({ db, feeds, clock: () => now,
    read: async () => { reads++; return { html }; },
    download: async () => {
      await db.query("UPDATE activity_assets SET state='excluded' WHERE id=101");
      throw Object.assign(Error(), { httpStatus: 429 });
    },
  })();
  await run();
  const [jobs] = await db.query('SELECT asset_id,last_code FROM activity_wechat_archive_jobs');
  assert.deepEqual(jobs, [{ asset_id: 101, last_code: 'capturing' }]);
  now += 86400000 - 1;
  assert.equal(await run(), undefined);
  assert.equal(reads, 1);
  now++;
  assert.deepEqual(await run(), { state: 'blocked', code: 'restricted' });
  assert.equal(reads, 2);
}));

test('验证冷却覆盖其他相册，期满后补齐没有任务记录的独立 COS 副本，保留原版', activityDbTest, () => sandbox(async db => {
  await seed(db);
  await illustrated(db);
  let now = 1000, reads = 0;
  const run = () => createReplenisher({ db, feeds, clock: () => now, download: photo, read: async () => {
    if (++reads === 1) throw Object.assign(Error(), { code: 'SOURCE_VERIFICATION_REQUIRED' });
    return { html };
  } })();
  assert.deepEqual(await run(), { state: 'blocked', code: 'restricted' });
  await copyToSecondAlbum(db);
  const snapshot = async () => (await db.query('SELECT * FROM activity_article_archives ORDER BY asset_id'))[0];
  const before = await snapshot();
  now += 24 * 3600000 - 1;
  assert.equal(await run(), undefined);
  assert.equal(reads, 1);
  now++;
  assert.deepEqual(await run(), { state: 'done', code: 'complete' });
  const [images] = await db.query('SELECT asset_id FROM activity_article_archive_images');
  assert.deepEqual(images, [{ asset_id: 102 }]);
  assert.deepEqual(await run(), { state: 'done', code: 'complete' });
  assert.equal(await run(), undefined);
  assert.equal(reads, 3);
  assert.deepEqual(await snapshot(), before);
}));

test('按本篇图片地址补缺，已存的重复图、完整副本及完整纯文字稿不触发读取', activityDbTest, () => sandbox(async db => {
  await seed(db);
  let reads = 0;
  const downloads = [];
  const page = html.replace(img, img + img + img.replace('fixture-1', 'fixture-2'));
  const run = createReplenisher({ db, feeds, read: async () => { reads++; return { html: page }; },
    download: async src => { downloads.push(src); return photo(); } });
  await db.query('UPDATE activity_article_archives SET partial=0 WHERE asset_id=101');
  assert.equal(await run(), undefined);
  const [first, , last] = await illustrated(db, page, null);
  await db.query('INSERT INTO activity_article_archive_images VALUES (101,?,?,?)',
    [hash(first), 'digest', Buffer.from('cos:v1:1234')]);
  assert.deepEqual(await run(), { state: 'done', code: 'complete' });
  assert.deepEqual(downloads, [last]);
  await db.query('DELETE FROM activity_wechat_archive_jobs WHERE asset_id=101');
  assert.equal(await run(), undefined);
  // A concurrent manual capture can also finish a scheduled retry.
  await db.query(`INSERT INTO activity_wechat_archive_jobs(asset_id,approval_id,attempts,state,last_code,next_run)
    SELECT 101,id,1,'retry','capturing',0 FROM activity_history WHERE asset_id=101`);
  assert.deepEqual(await run(), { state: 'done', code: 'complete' });
  assert.equal(reads, 1);
}));

test('已触及图片上限的副本只记 limit，不再读取原文', activityDbTest, () => sandbox(async db => {
  await seed(db);
  const page = html.replace(img, Array.from({ length: 33 }, (_, i) => img.replace('fixture-1', 'fixture-' + i)).join(''));
  const urls = await illustrated(db, page);
  await db.query('INSERT INTO activity_article_archive_images VALUES ?',
    [urls.slice(0, 32).map(src => [101, hash(src), 'digest', Buffer.from('cos:v1:1234')])]);
  let reads = 0;
  const run = createReplenisher({ db, feeds, read: async () => { reads++; return { html: page }; }, download: photo });
  assert.deepEqual(await run(), { state: 'done', code: 'limit' });
  assert.equal(await run(), undefined);
  assert.equal(reads, 0);
}));

test('历史图文缺少当前审批或版本时不读取，原图变化保留存档并等待复核', activityDbTest, () => sandbox(async db => {
  await seed(db);
  await illustrated(db);
  let reads = 0, downloads = 0;
  const run = createReplenisher({ db, feeds, read: async () => {
    reads++;
    return { html: html.replace('fixture-1', 'changed') };
  }, download: async () => { downloads++; return photo(); } });
  await db.query('DELETE FROM activity_intel_reviews WHERE asset_id=101');
  assert.equal(await run(), undefined);
  await db.query("INSERT INTO activity_intel_reviews VALUES (101,101,'old')");
  assert.equal(await run(), undefined);
  await db.query("UPDATE activity_intel_reviews SET version='first' WHERE asset_id=101");
  await db.query('UPDATE activity_assets SET revision_id=1 WHERE id=101');
  assert.equal(await run(), undefined);
  await db.query('UPDATE activity_assets SET revision_id=NULL WHERE id=101');
  const [before] = await db.query('SELECT * FROM activity_article_archives');
  assert.deepEqual(await run(), { state: 'review', code: 'edition_mismatch' });
  assert.equal(await run(), undefined);
  assert.equal(reads, 1);
  assert.equal(downloads, 0);
  assert.deepEqual((await db.query('SELECT * FROM activity_article_archives'))[0], before);
}));

test('读取期间切换到另一个有效订阅，旧任务不得沿用新来源的授权', activityDbTest, () => sandbox(async db => {
  await seed(db);
  const sources = new Map(feeds.get('10:20'));
  sources.set('other', { kind: 'wechat', account: '另一公众号' });
  let downloads = 0;
  const run = createReplenisher({ db, feeds: new Map([['10:20', sources]]), read: async () => {
    await db.query("UPDATE activity_intel_articles SET feed_key='other' WHERE id=101");
    return { html };
  }, download: async () => { downloads++; return photo(); } });
  assert.equal(await run(), undefined);
  assert.equal(downloads, 0);
  // Only the pre-request reservation remains. No result from the old feed was applied.
  const [[info]] = await db.query(`SELECT c.partial,i.feed_key AS feedKey,j.attempts,j.state,j.last_code AS code
    FROM activity_article_archives c JOIN activity_intel_reviews v ON v.asset_id=c.asset_id
    JOIN activity_wechat_archive_jobs j ON j.asset_id=c.asset_id
    JOIN activity_intel_articles i ON i.id=v.intel_id WHERE c.asset_id=101`);
  assert.deepEqual(info, { partial: 1, feedKey: 'other', attempts: 1, state: 'retry', code: 'capturing' });
}));
