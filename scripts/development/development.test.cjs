const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { options, receive } = require('./sync.cjs');
const { catalog, version, socket, serverRequire } = require('./paths.cjs');
const { environment } = require('./database.cjs');
const { localStorage } = require('./storage.cjs');
const { localPlugin } = require('./web.cjs');

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-dev-test-'));
  t.after(() => fs.rmSync(base, { force: true, recursive: true }));
  return base;
}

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
  for (const key of ['COS_SECRET_KEY', 'REDIS_URL', 'OIDC_CLIENT_SECRET', 'SMTP_PASS', 'DASHSCOPE_API_KEY']) {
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
