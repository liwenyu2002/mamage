const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { options, receive } = require('./sync.cjs');
const { root, catalog, version, socket, snapshotRequest, serverRequire } = require('./paths.cjs');
const { environment } = require('./database.cjs');
const { localStorage } = require('./storage.cjs');
const { localPlugin } = require('./web.cjs');
const { cacheReport, wechatReport, indexFile, imageFile } = require('./reports.cjs');

const { localArticleSources, installArticleSources, localWebReview, reviewFile } = require('./article-sources.cjs');
const { importIntel, localFeeds, runImport } = require('./intel.cjs');

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-dev-test-'));
  t.after(() => fs.rmSync(base, { force: true, recursive: true }));
  return base;
}

test('offline web review is limited to declared albums and cached page images, without enabling discovery', async t => {
  const profile = version('20261226100000000', sandbox(t));
  assert.equal(localWebReview(profile).scopes.size, 0);
  fs.mkdirSync(profile.snapshot, { recursive: true });
  fs.mkdirSync(path.dirname(indexFile(profile)), { recursive: true });
  fs.writeFileSync(path.join(profile.snapshot, 'catalog.json'), JSON.stringify({
    unit: { organization: '海岚大学' }, projects: [{ id: 1 }, { id: 2, restricted_to_user_id: 3 }],
  }));
  const image = 'https://example.org/visit.jpg';
  const page = { projectId: 1, url: 'https://example.org/news/visit', blocks: [
    { type: 'paragraph', text: '海岚大学师生参访' }, { type: 'image', url: image },
  ] };
  const load = change => {
    fs.writeFileSync(reviewFile(profile), JSON.stringify([{ ...page, ...change }]));
    return localWebReview(profile);
  };
  const { scopes, pages } = load();
  assert.deepEqual([...scopes], [['1:1', { organization: '海岚大学', projects: [1] }]]);
  assert.equal(serverRequire('./lib/activity_web_config').configuredWebScopes(environment(profile)).size, 0);
  const local = localArticleSources(profile, null, pages);
  fs.writeFileSync(imageFile(profile, image), 'cached');
  assert.equal((await local.download(image)).toString(), 'cached');
  await assert.rejects(local.download(image + '.jpg'), /Unknown local/);
  assert.deepEqual((await local.verify(page)).blocks, page.blocks);
  assert.equal(await local.verify({ url: 'https://example.org/other' }), null);
  for (const change of [{ projectId: 2 }, { projectId: 3 }, { url: 'http://localhost' },
    { blocks: [] }, { partial: true }]) assert.throws(() => load(change));
});

test('editorial report cache is per snapshot, validates first and publishes only complete downloads', async t => {
  const base = sandbox(t);
  const profile = version('20261226100000000', base);
  const image = 'https://q2.itc.cn/q_70/images03/20250715/0123456789abcdef0123456789abcdef.jpeg';
  const report = { url: 'https://www.sohu.com/a/1111111111_222222222', title: '学院大会召开',
    publishedAt: '2025-07-15', illustrationUrls: [image, image] };
  const calls = [];
  const download = async url => { calls.push(url); return Buffer.from('cached'); };
  await assert.rejects(cacheReport(profile, { ...report, illustrationUrls: [image, 'http://localhost/'] }, download));
  assert.equal(calls.length, 0);
  assert.equal(await cacheReport(profile, report, download), 1);
  await cacheReport(profile, report, download);
  assert.deepEqual(calls, [image]);
  assert.equal(fs.readFileSync(imageFile(profile, image), 'utf8'), 'cached');
  const index = indexFile(profile);
  const { configuredReports } = serverRequire('./lib/activity_reports');
  assert.deepEqual(configuredReports(index).get('1:1').get(report.url).illustrationUrls, [image]);
  const local = localArticleSources(profile);
  assert.equal((await local.verify(report)).title, report.title);
  assert.equal(await local.verify({ url: report.url + '?changed=1' }), null);
  assert.equal((await local.download(image)).toString(), 'cached');
  await assert.rejects(local.download('file:///etc/hosts'), /Unknown local/);
  const saved = fs.readFileSync(index, 'utf8');
  await assert.rejects(cacheReport(profile, { ...report, illustrationUrls: [image.replace('q2.', 'q3.')] },
    async () => { throw Error('unavailable'); }));
  assert.equal(fs.readFileSync(index, 'utf8'), saved);
  assert.equal(fs.existsSync(indexFile(version('empty', base))), false);
  assert.equal(fs.existsSync(profile.snapshot), false);
});

test('verified WeChat reports keep only selected article images, in original order', async t => {
  const profile = version('20261226100000000', sandbox(t));
  const row = { url: 'https://mp.weixin.qq.com/s/test-report', title: '学院大会召开',
    publisher: '学院研究生会', publishedAt: '2025-07-14', imageNumbers: [3, 2] };
  const image = n => 'https://mmbiz.qpic.cn/mmbiz_jpg/report/' + n;
  const fetch = async url => {
    assert.equal(url, row.url);
    return { html: `<h1 id="activity-name">学院大会召开</h1><a id="js_name">学院研究生会</a>
      <span id="publish_time">2025年7月14日</span><div id="js_content">
        <img data-src="${image(1)}"><p style="color:#136">七月十四日，学院大会在报告厅召开，学生代表参加会议。</p>
        <img data-src="${image(2)}"><p>第一场会议</p><img data-src="${image(3)}"></div>` };
  };
  for (const change of [{ url: 'https://example.org/s/test' }, { publisher: '其他账号' },
    { title: '标题不符' }, { publishedAt: '2025-07-15' }, { imageNumbers: [4] }]) {
    await assert.rejects(wechatReport({ ...row, ...change }, fetch), err => err.code !== 'ERR_ASSERTION');
  }
  const report = await wechatReport(row, fetch);
  const { configuredReports, normalizeReport } = serverRequire('./lib/activity_reports');
  assert.throws(() => normalizeReport({ ...report, blocks: [...report.blocks,
    { type: 'image', url: 'https://example.org/photo.jpg' }] }), /UNSUPPORTED_IMAGE/);
  const calls = [];
  await cacheReport(profile, report, async url => { calls.push(url); return Buffer.from('cached'); });
  assert.deepEqual(calls, [image(2), image(3)]);
  const item = configuredReports(indexFile(profile)).get('1:1').get(row.url);
  assert.equal(item.sourceLabel, row.publisher);
  assert.equal(item.channel, '公众号');
  assert.deepEqual(item.illustrationUrls, calls);
  assert.match(item.layout, /color:\s*#136/);
  assert.equal(item.layout.match(/data-article-image/g).length, 2);
  assert.doesNotMatch(item.layout, /https?:|wx-img/);
  assert.throws(() => normalizeReport({ ...report, wechatBlocks: ['<p>不同内容</p>'] }), /REPORT_CONTENT_CHANGED/);
  assert.equal(normalizeReport({ ...report, wechatBlocks: undefined, layout: '<script></script>' }).layout, undefined);
});

test('isolated API wires the actual matcher and archive factories to this snapshot only', async t => {
  const profile = version('20261226100000000', sandbox(t));
  const url = 'https://mp.weixin.qq.com/s/demo';
  const img = 'https://mmbiz.qpic.cn/example/640';
  const reading = { blocks: [{ type: 'paragraph', text: '开幕' }, { type: 'image', url: img }] };
  const source = { url, urls: [img], reading };
  fs.mkdirSync(path.join(profile.snapshot, 'article'), { recursive: true });
  fs.writeFileSync(path.join(profile.snapshot, 'article', '0'), 'first');
  const local = localArticleSources(profile, source);
  assert.deepEqual(await local.verify(source), reading);
  assert.equal((await local.download(img)).toString(), 'first');
  await assert.rejects(local.download(img, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(localArticleSources(version('empty', profile.base)).download(img), /Unknown local/);

  // Use the installed factories without replacing the process-wide exports in the tests.
  const modules = new Map();
  installArticleSources(profile, source, name => {
    const copy = { ...serverRequire(name) };
    modules.set(name, copy);
    return copy;
  });
  const matcher = modules.get('./lib/activity_article_photos').matchArticlePhotos;
  const capture = modules.get('./lib/activity_article_images').captureArchiveImages;
  assert.deepEqual(await matcher({ articles: [], photos: [] }, { cachedOnly: true }), { matches: [] });
  const changed = await capture(null, '1:1', { id: 1, url, blocks: [
    { type: 'paragraph', text: '闭幕' }, { type: 'image', url: img },
  ] });
  assert.equal(changed.reason, 'source_changed', 'the URL cannot stand in for a different edition');
});

test('a second album reading a seeded revision retains WeChat text, formatting and image order', () => {
  const { revisionBlocks } = require('./seed.cjs');
  const { wechatContent } = serverRequire('./lib/activity_article_content');
  const urls = ['https://mmbiz.qpic.cn/album/640?wx_fmt=jpeg&from=appmsg'];
  const reading = wechatContent({ blocks: ['<p style="color:#136">活动现场</p><img src="' + urls[0] + '">' +
    '<section style="background-image:url(' + urls[0] + ')"></section><p>代表发言</p>'] });
  const reread = o => wechatContent({ blocks: revisionBlocks({ urls, ...o }) });
  assert.deepEqual(reread({ reading }), reading);
  assert.deepEqual(reread({ reading: { blocks: reading.blocks } }).blocks, reading.blocks);
  assert.deepEqual(reread({}).blocks, [{ type: 'image', url: urls[0] }]);
});

test('sync requires explicit workspace and numeric IDs, with a paired album for the optional article', () => {
  for (const args of [[], ['--unit=1'], ['--unit=2', '--user=0'], ['--unit=2', '--user=1', '--article=9'],
    ['--unit=1a', '--user=2'], ['--user=2', '--unit=3', '--host=elsewhere']]) assert.throws(() => options(args));
  assert.deepEqual(options(['--unit=3', '--user=1', '--article=5', '--album=2']),
    { userId: 1, unitId: 3, projectId: 2, articleId: 5 });
  for (const invalid of ['../current', '', 'latest', '1', '12345678901234567/']) assert.throws(() => version(invalid));
});

test('API environment is socket-only and never inherits production credentials', t => {
  const profile = version('empty', sandbox(t));
  const env = environment(profile);
  assert.equal(env.MAMAGE_DEV_SOCKET, socket);
  assert.equal(env.DB_HOST, '127.0.0.1');
  assert.equal(env.DB_PORT, '1');
  assert.equal(env.DB_NAME, 'mamage_dev_empty');
  for (const key of ['COS_SECRET_KEY', 'REDIS_URL', 'OIDC_CLIENT_SECRET', 'SMTP_PASS', 'DASHSCOPE_API_KEY',
    'ACTIVITY_WEB_ENABLED', 'DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY_FILE']) {
    assert.equal(env[key], undefined);
  }
  assert.equal(env.UPLOAD_BASE_URL, 'http://127.0.0.1:5188/api/image');
  assert.notEqual(environment(profile).JWT_SECRET, env.JWT_SECRET);
});

test('truncated, invalid, or failed exports leave the previous workspace and local edits intact', async t => {
  const base = sandbox(t);
  const pointer = path.join(base, 'current');
  const previous = version('20260101010101000', base);
  fs.mkdirSync(previous.overlay, { recursive: true });
  const edit = path.join(previous.overlay, 'edit');
  fs.writeFileSync(edit, 'saved');
  fs.writeFileSync(pointer, previous.id);
  const line = row => 'snapshot ' + JSON.stringify(row);
  const lines = [
    line({ kind: 'catalog', total: 1, projects: [{ id: 1 }] }),
    line({ kind: 'photo', photo: { id: 10, project_id: 1 } }),
    line({ kind: 'thumb', id: 10, data: Buffer.from([255, 216, 255, 217]).toString('base64') }),
    line({ kind: 'end', count: 1 }),
  ];
  await assert.rejects(receive(lines.slice(0, 3), 0, base));
  await assert.rejects(receive(lines, 1, base));
  await assert.rejects(receive([...lines.slice(0, 2), line({ kind: 'thumb', id: '../edit' })], 0, base));
  assert.equal(fs.readFileSync(pointer, 'utf8'), previous.id);
  assert.equal(fs.readdirSync(path.join(base, 'snapshots')).length, 0);
  const id = await receive(lines, 0, base);
  assert.equal(fs.readFileSync(pointer, 'utf8'), id);
  assert.equal(catalog(version(id, base)).photos[0].id, 10);
  assert.equal(fs.readFileSync(edit, 'utf8'), 'saved');
  assert.notEqual(previous.database, version(id, base).database);
});

test('local uploads and deletions never write to snapshot media or escape the overlay', async t => {
  const profile = version('20260101010101000', sandbox(t));
  const media = path.join(profile.snapshot, 'media');
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(path.join(media, '2.jpg'), 'abcdef');
  const store = localStorage(profile, { ...serverRequire('./lib/cos_storage'), objectUrlForKey: key => key });
  const photo = 'uploads/units/1/snapshot/2.jpg', upload = 'uploads/units/1/new.jpg';
  await assert.rejects(store.uploadBuffer(photo, Buffer.alloc(1)));
  await assert.rejects(store.uploadBuffer('uploads/../../other', Buffer.alloc(1)));
  await store.uploadBuffer(upload, Buffer.from('new'));
  assert.equal((await store.headObject(upload)).ContentLength, 3);
  assert.deepEqual((await store.deleteObjects([photo, upload])).skipped, [photo]);
  await assert.rejects(store.headObject(upload));
  const request = new AbortController();
  const pending = store.getObject(photo, { signal: request.signal });
  request.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const { Body, ContentRange } = await store.getObject(photo, { range: 'bytes=1-3' });
  assert.equal(ContentRange, 'bytes 1-3/6');
  assert.equal(await require('node:stream/consumers').text(Body), 'bcd');
  assert.equal(fs.readFileSync(path.join(media, '2.jpg'), 'utf8'), 'abcdef');
});

test('auto-login is restricted to local same-origin POSTs', () => {
  let serve;
  localPlugin(() => ({})).configureServer({ middlewares: { use: fn => { serve = fn; } } });
  function request(headers, method = 'POST') {
    let code;
    serve({ url: '/__local/session', headers, method }, { writeHead(n) { code = n; return this; }, end() {} });
    return code;
  }
  const headers = { host: '127.0.0.1:5188', origin: 'http://127.0.0.1:5188', 'x-local-session': '1' };
  assert.equal(request(headers), 200);
  assert.equal(request(headers, 'GET'), 403);
  assert.equal(request({ ...headers, origin: 'https://other.invalid' }), 403);
  assert.equal(request({ ...headers, host: 'other.invalid' }), 403);
  assert.equal(request({ ...headers, 'x-local-session': undefined }), 403);
});

test('offline intel uses the private socket, production feed keys and only projected WeChat articles', async t => {
  const base = sandbox(t);
  const active = version('20261226100000000', base);
  const defaultProfile = version('20261226100000001', base);
  fs.writeFileSync(path.join(base, 'current'), defaultProfile.id);
  const pidFile = path.join(base, 'mysql.pid');
  const mysqlPid = 12345;
  fs.writeFileSync(pidFile, mysqlPid + '\n');
  const profile = { ...active, mysqlPid };
  const owner = {worktree:fs.realpathSync(root), pid:process.pid};
  let reply = JSON.stringify({ id: profile.id, mysqlPid, ...owner });
  const control = net.createServer(client => {
    client.once('data', data => {
      assert.equal(data.toString(), snapshotRequest);
      client.end(reply);
    });
  });
  control.listen(path.join(base, 'control.sock'));
  await once(control, 'listening');
  t.after(() => new Promise(resolve => control.close(resolve)));
  const feed = { kind: 'wechat', keyword: 'ICAIS', account: '学院', sourceId: 'news' };
  const row = { title: 'ICAIS 大会', post_url: 'https://mp.weixin.qq.com/s/report?scene=1&token=PRIVATE#top',
    published_at: '2025-07-14T18:00:00Z', source_id: 'news', content_text: '大会召开',
    author_display_name: '作者', authorization: 'Bearer PRIVATE', cookie: 'PRIVATE' };
  const writes = [], calls = [];
  let connections = 0;
  const vars = { dir: path.join(base, 'mysql'), offline: 1, db: profile.database, pid: pidFile };
  const connect = async options => {
    connections++;
    assert.deepEqual(options, { socketPath: path.join(base, 'db.sock'), user: 'root', database: profile.database });
    return {
      async query(sql, params) {
        if (sql.startsWith('SELECT @@')) return [[vars]];
        if (sql.includes('FROM activity_intel_articles')) return [[]];
        if (sql.startsWith('INSERT INTO activity_intel_articles')) writes.push(params);
        else assert.match(sql, /^DELETE FROM activity_intel_matches/);
      },
      async beginTransaction() { calls.push('begin'); },
      async commit() { calls.push('commit'); },
      async rollback() { calls.push('rollback'); },
      async end() { calls.push('end'); },
    };
  };
  const second = { kind: 'wechat', keyword: '大会' };
  const batch = { feed, items: [row, { ...row, source_id: 'other' }, { ...row, title: '无关' },
    { ...row, post_url: 'https://mp.weixin.qq.com/s?signature=PRIVATE' },
    { ...row, content_text: 'Authorization: Bearer PRIVATE' }] };
  const input = path.join(base, 'articles.json');
  fs.writeFileSync(input, JSON.stringify({ batches: [batch, { feed: second, items: [row] }] }));
  const run = (...args) => runImport([...args, input], { base, connect });
  await assert.rejects(run('--snapshot=' + defaultProfile.id), /DEV_SNAPSHOT_MISMATCH/);
  await assert.rejects(run('--snapshot='), /Invalid snapshot ID/);
  assert.equal(connections, 0);

  const wrongDb = async () => ({
    async query() { return [[{ ...vars, db: defaultProfile.database }]]; },
    async end() {},
  });
  await assert.rejects(runImport([input], { base, connect: wrongDb }), /UNEXPECTED_MYSQL/);
  fs.writeFileSync(pidFile, String(mysqlPid + 1));
  await assert.rejects(run('--snapshot=' + profile.id), /UNEXPECTED_MYSQL/);
  assert.deepEqual(calls, ['end']);
  assert.equal(fs.existsSync(profile.overlay), false);
  assert.equal(fs.existsSync(defaultProfile.overlay), false);
  fs.writeFileSync(pidFile, String(mysqlPid));
  calls.length = 0;

  assert.deepEqual(await run(), { id: profile.id, accepted: 2, skipped: 4 });
  assert.deepEqual(calls, ['begin', 'commit', 'end']);
  const expected = serverRequire('./lib/activity_intel_config').subscriptions({
    ACTIVITY_INTEL_ENABLED: '1', ACTIVITY_INTEL_FEEDS: JSON.stringify({ '1:1': [feed, second] }),
  });
  assert.deepEqual(localFeeds(profile), expected);
  assert.deepEqual(writes.map(values => values.slice(0, 2)), [...expected.get('1:1').keys()].map(key => ['1:1', key]));
  assert.deepEqual(writes[0].slice(4, 10), ['公众号', row.title, 'https://mp.weixin.qq.com/s/report',
    '2025-07-15', '大会召开', '大会召开']);
  assert.doesNotMatch(JSON.stringify(writes), /PRIVATE|scene=|作者/);
  const file = path.join(profile.overlay, 'intel-feeds.json');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE|post_url/);
  assert.equal(localFeeds(defaultProfile).size, 0);
  assert.equal(fs.readFileSync(path.join(base, 'current'), 'utf8'), defaultProfile.id);
  await run('--snapshot=' + profile.id);
  assert.deepEqual(localFeeds(profile), expected);

  const failing = async options => ({ ...await connect(options), async commit() { throw Error('failed'); } });
  await assert.rejects(importIntel(profile, { batches: [{ feed: { kind: 'wechat', account: '学院' }, items: [row] }] }, failing));
  assert.deepEqual(calls.slice(-3), ['begin', 'rollback', 'end']);
  assert.deepEqual(localFeeds(profile), expected);
  assert.deepEqual(fs.readdirSync(profile.overlay), ['intel-feeds.json']);

  const priorConnections = connections;
  reply = ''; // Older control sockets close the connection without a profile reply.
  await assert.rejects(run(), /DEV_SNAPSHOT_LEGACY/);
  reply = JSON.stringify({ id: profile.id, mysqlPid, ...owner, worktree:base });
  await assert.rejects(run(), /DEV_CONTROL_OTHER_WORKTREE/);
  reply = JSON.stringify({ id: 'empty', mysqlPid, ...owner });
  await assert.rejects(run(), /INVALID_IMPORT/);
  assert.equal(connections, priorConnections);
});

test('offline intel cannot use the default snapshot when the service is absent', async t => {
  const base = sandbox(t);
  const profile = version('20261226100000000', base);
  fs.writeFileSync(path.join(base, 'current'), profile.id);
  const connect = () => assert.fail('must not connect to MySQL');
  await assert.rejects(runImport(['articles.json'], { base, connect }), /DEV_SNAPSHOT_UNAVAILABLE/);
  assert.equal(fs.existsSync(profile.overlay), false);
});

test('invalid offline subscriptions and empty profiles never open MySQL', async t => {
  const base = sandbox(t);
  const profile = { ...version('20261226100000000', base), mysqlPid: 12345 };
  const batch = { feed: { kind: 'wechat', keyword: '大会' }, items: [] };
  let connections = 0;
  const connect = () => { connections++; throw Error('unexpected connection'); };
  for (const feed of [{ ...batch.feed, token: 'PRIVATE' }, { kind: 'wechat' },
    { kind: 'wechat', keyword: 'Bearer PRIVATE' }, { kind: 'official', sourceId: 'news' }]) {
    await assert.rejects(importIntel(profile, { batches: [batch, { feed, items: [] }] }, connect));
  }
  await assert.rejects(importIntel({ ...version('empty', base), mysqlPid: 12345 }, { batches: [batch] }, connect));
  assert.equal(connections, 0);
  assert.equal(fs.existsSync(profile.overlay), false);
});
