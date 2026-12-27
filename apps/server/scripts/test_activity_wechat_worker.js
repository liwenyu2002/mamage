const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { sandbox, activityDbTest } = require('./test_activity_assets_mysql');
const { createReplenisher } = require('../lib/activity_wechat_worker');

const feeds = new Map([['10:20', new Map([['active', { kind: 'wechat', account: '学校发布' }]])]]);
const url = 'https://mp.weixin.qq.com/s?__biz=TEST_ACCOUNT&mid=101&idx=1&sn=example';
const title = '实践活动现场报道';
const body = '同学们在实践基地分组开展观测，记录各组数据，并在现场交流了实践心得。';
const html = `<h1 id="activity-name">${title}</h1><a id="js_name">学校发布</a>
  <span id="publish_time">2024年4月2日</span><div id="js_content"><p>${body}</p>
  <img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/fixture-1/640?wx_fmt=jpeg" data-w="1080" data-ratio="0.666667"></div>`;
const file = path.join(__dirname, 'migrations/20261227_016_activity_wechat_archive_jobs.sql');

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

test('后台补图需同工作空间、有效订阅及当前版本，失败后可复用正文补图，完成后不再请求', activityDbTest, () => sandbox(async db => {
  await seed(db);
  let now = Date.now(), calls = 0, downloads = 0;
  const run = createReplenisher({ db, feeds, clock: () => now, read: async value => {
    calls++; assert.equal(value, url); return { html, finalUrl: value };
  }, download: async () => {
    if (++downloads === 1) throw Error('connection lost');
    return sharp({ create: { width: 64, height: 64, channels: 3, background: '#4D6789' } }).jpeg().toBuffer();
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
