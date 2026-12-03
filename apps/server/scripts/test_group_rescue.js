// node --test apps/server/scripts/test_group_rescue.js
// All media/model responses are synthetic. MySQL is disposable and socket-only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const sharp = require('sharp');

const schema = `
  CREATE DATABASE group_rescue_test;
  USE group_rescue_test;
  CREATE TABLE users (id INT PRIMARY KEY, organization_id INT, role VARCHAR(30),
    active_unit_id INT, view_organization_photos INT);
  CREATE TABLE role_permissions (role VARCHAR(30), permission VARCHAR(30));
  CREATE TABLE organization_units (id INT PRIMARY KEY, organization_id INT, archived_at DATETIME);
  CREATE TABLE projects (id INT PRIMARY KEY, organization_id INT, unit_id INT,
    admin_id INT, restricted_to_user_id INT, tags JSON, photo_ids JSON);
  CREATE TABLE photos (id INT AUTO_INCREMENT PRIMARY KEY, uuid CHAR(36), organization_id INT,
    project_id INT, unit_id INT, timeline_section_id INT, photographer_id INT,
    type VARCHAR(30), url VARCHAR(255), thumb_url VARCHAR(255), playback_url VARCHAR(255),
    public_download_url VARCHAR(255), adjustments JSON,
    title VARCHAR(255), description TEXT, tags JSON, ai_status VARCHAR(30), ai_error TEXT,
    ai_score DOUBLE, original_filename TEXT, source_attribution JSON);
  CREATE TABLE photo_faces (photo_id INT, face_no INT, person_id INT, status VARCHAR(30),
    bbox_x DOUBLE, bbox_y DOUBLE, bbox_w DOUBLE, bbox_h DOUBLE, image_width INT, image_height INT,
    detection_score DOUBLE, quality_score DOUBLE, embedding JSON, normalized_embedding JSON);
  CREATE TABLE ai_image_embeddings (photo_id INT, model_name VARCHAR(30), embedding JSON);
  CREATE TABLE college_window_photos (active_photo_id INT);
  INSERT INTO users VALUES (7,2,'admin',NULL,1), (8,2,'admin',NULL,1),
    (9,3,'admin',NULL,1), (10,2,'viewer',NULL,1), (11,2,'editor',NULL,1);
  INSERT INTO role_permissions VALUES ('admin','photos.view'), ('viewer','photos.view'), ('editor','photos.view');
  INSERT INTO projects (id, organization_id, unit_id, admin_id) VALUES (20,2,NULL,7), (21,2,60,7);
`;

async function openMysql(t) {
  const root = await fs.mkdtemp('/tmp/mamage-group-rescue-db-');
  const datadir = path.join(root, 'data');
  const socketPath = path.join(root, 'db.sock');
  const binary = process.env.MAMAGE_TEST_MYSQLD || 'mysqld';
  let server, connection, pool;
  t.after(async () => {
    await pool?.end();
    await connection?.end();
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill('SIGTERM');
      await exited;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  execFileSync(binary, ['--no-defaults', '--initialize-insecure', '--datadir=' + datadir], { timeout: 90000, stdio: 'ignore' });
  server = spawn(binary, ['--no-defaults', '--datadir=' + datadir, '--socket=' + socketPath,
    '--skip-networking', '--mysqlx=OFF', '--skip-log-bin'], { stdio: 'ignore' });
  let error;
  server.on('error', failure => { error = failure; });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (error) throw error;
    assert.equal(server.exitCode, null, 'Disposable MySQL stopped during startup');
    try {
      connection = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true });
      break;
    } catch (_) { await pause(100); }
  }
  assert.ok(connection, 'Disposable MySQL did not start');
  await connection.query(schema);
  await connection.query(await fs.readFile(path.join(__dirname, 'migrations/20261013_003_shared_runtime.sql'), 'utf8'));
  pool = mysql.createPool({ socketPath, user: 'root', database: 'group_rescue_test' });
  return pool;
}

const names = ['base', 'manual', 'library', 'patch-fails', 'unselected', 'image-missing', 'other-unit'];
const mediaPath = name => '/uploads/fixture/' + name + '.jpg';
async function seed(pool) {
  const rows = names.map((name, i) => [i + 1, 2, i === 6 ? 21 : 20, i ? 8 : 7, 'normal', mediaPath(name),
    i ? name : 'Private base title', 100 - i]);
  await pool.query('INSERT INTO photos (id,organization_id,project_id,photographer_id,type,url,title,ai_score) VALUES ?', [rows]);
  const peopleByPhoto = [[1, 2, 3, 4, 5], [1, 2], [1, 3], [4], [5], [5], [1, 3]];
  const faces = peopleByPhoto.flatMap((people, i) => people.map(person => [
    i + 1, person, person, 'detected', 0.04 + (person - 1) * 0.18, 0.35, 0.12, 0.2, 300, 180,
    0.99, i === 6 ? 0.99 : 0.8, JSON.stringify([1, 2, 3, 4, 5].map(p => Number(p === person))),
  ]));
  await pool.query(`INSERT INTO photo_faces (photo_id, face_no, person_id, status, bbox_x, bbox_y, bbox_w, bbox_h,
    image_width, image_height, detection_score, quality_score, embedding) VALUES ?`, [faces]);
}

test('records only applied patches and authorizes each source on a fresh result read', { timeout: 120000 }, async t => {
  const pool = await openMysql(t);
  Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_NAME: 'group_rescue_test',
    UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image', INTERNAL_UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image',
    JWT_SECRET: 'group-rescue-test-local-only', MEDIA_URL_SECRET: 'group-rescue-test-local-only',
    MAMAGE_DISTRIBUTED_RUNTIME: '0' });
  const realDb = require('../db');
  await realDb.pool.end();
  realDb.pool = pool;
  await seed(pool);

  const storage = require('../lib/cos_storage');
  const objects = new Map();
  let failThumbnail = false;
  t.mock.method(storage, 'isConfigured', () => true);
  t.mock.method(storage, 'uploadBuffer', async (key, value) => {
    if (failThumbnail && key.includes('/thumbs/')) throw new Error('Fixture object storage unavailable');
    objects.set(key, value);
  });
  t.mock.method(storage, 'deleteObjects', async keys => { keys.forEach(key => objects.delete(key)); });
  const images = new Map();
  const svg = Buffer.from('<svg width="300" height="180"><rect width="300" height="180" fill="white"/><path d="M0 0h300L0 180z" fill="black"/></svg>');
  for (const [i, name] of names.entries()) {
    if (name !== 'image-missing') images.set(name, await sharp(svg).flop(i % 2 === 1).jpeg().toBuffer());
  }
  // Use a distinct candidate to force a patch-only failure after model selection.
  images.set('patch-fails', await sharp(svg).negate().jpeg().toBuffer());
  const originalResize = sharp.prototype.resize;
  t.mock.method(sharp.prototype, 'resize', function (width, height, options) {
    if (options?.fit === 'fill' && this.options.input.buffer?.equals(images.get('patch-fails'))) {
      throw new Error('Fixture patch failure');
    }
    return originalResize.call(this, width, height, options);
  });
  const fetched = new Set();
  const fetchModule = require.resolve('node-fetch');
  require('node-fetch');
  require.cache[fetchModule].exports = async value => {
    const url = new URL(value);
    assert.equal(url.origin, 'http://127.0.0.1:1');
    const name = path.basename(url.pathname, '.jpg');
    fetched.add(name);
    const bytes = images.get(name);
    return { ok: Boolean(bytes), status: bytes ? 200 : 404, arrayBuffer: async () => bytes };
  };
  let verdicts = [];
  let decisions = 0;
  const model = require('../ai_function/ai_for_tags/ai_for_tags');
  t.mock.method(model, 'callOllamaGenerate', async () => {
    decisions += 1;
    return JSON.stringify({ best: verdicts.shift() ?? 1 });
  });
  require.cache[require.resolve('../lib/ai_tags_worker')] = { exports: { enqueue() {} } };

  const app = express();
  app.use(express.json());
  app.use('/api/photos', require('../routes/photos'));
  const http = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => http.close(resolve)));
  await once(http, 'listening');
  const api = `http://127.0.0.1:${http.address().port}/api/photos/group-rescue`;
  async function call(endpoint = '', userId = 7, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (userId) headers.Authorization = 'Bearer ' + jwt.sign({ id: userId }, process.env.JWT_SECRET);
    const response = await fetch(api + endpoint, { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  const defaultParams = { basePhotoId: 1, referencePhotoIds: [2, 4, 5, 6] };
  async function run(choices, params = defaultParams) {
    verdicts = [...choices];
    const start = await call('', 7, params);
    assert.equal(start.status, 200, JSON.stringify(start.data));
    for (let i = 0; i < 150; i += 1) {
      const current = await call('/' + start.data.jobId);
      assert.equal(current.status, 200);
      if (current.data.status !== 'running') return { ...current.data, jobId: start.data.jobId };
      await pause(25);
    }
    assert.fail('Synthetic rescue did not finish');
  }

  assert.equal((await call('', 7, { basePhotoId: 1, referencePhotoIds: [7] })).status, 404);
  const first = await run([2, 2, 2, 2, 1]);
  assert.equal(decisions, 5);
  assert.equal(first.status, 'done');
  assert.equal(first.replacedCount, 3);
  assert.match(first.step, /含人脸库替补/);
  assert.ok(fetched.has('image-missing'));
  assert.ok(!fetched.has('other-unit'));
  assert.equal((await call('/' + first.jobId, 8)).status, 404);
  assert.equal((await call('/' + first.jobId, 9)).status, 404);

  const [resultRows] = await pool.query('SELECT id, url, title, source_attribution FROM photos WHERE id = ?', [first.resultPhotoId]);
  const [photo] = resultRows;
  assert.equal(photo.title, '合影救场');
  assert.equal(photo.source_attribution, null);
  assert.ok(objects.has(photo.url.slice(1)));
  // College Window reads the unmodified attribution rule on the same photo.
  await pool.query('UPDATE projects SET unit_id = 60 WHERE id = 20');
  await pool.query('INSERT INTO organization_units (id, organization_id) VALUES (60,2)');
  const collegeWindow = require('../lib/queries/college_window');
  assert.deepEqual(await collegeWindow.eligibleIds({ orgId: 2, unitId: 60 }, null, [photo.id], pool), [photo.id]);
  await pool.query('DELETE FROM organization_units WHERE id = 60');
  await pool.query('UPDATE projects SET unit_id = NULL WHERE id = 20');

  // Simulate a fresh worker, with no in-memory job or cached result.
  delete require.cache[require.resolve('../lib/group_rescue')];
  assert.equal((await call('/' + first.jobId)).status, 404);
  const resultEndpoint = '/results/' + photo.id;
  const receipt = await call(resultEndpoint);
  assert.equal(receipt.status, 200);
  assert.match(receipt.headers.get('cache-control'), /private, no-store/);
  assert.equal(receipt.data.base.photoId, 1);
  assert.deepEqual(receipt.data.references.map(({ photoId, source, replacedCount }) => [photoId, source, replacedCount]),
    [[2, 'ref', 2], [3, 'db', 1]]);
  const { verifyPayload, publicPhotoMedia, authorizeMediaKey } = require('../lib/media_access');
  for (const source of [receipt.data.base, ...receipt.data.references]) {
    const link = new URL(source.originalUrl);
    const token = verifyPayload(link.searchParams.get('ma'));
    assert.deepEqual([token.t, token.u, token.p], ['user', 7, source.photoId]);
    assert.equal(link.searchParams.get('original'), '1');
  }
  const publicMedia = publicPhotoMedia({ id: photo.id, url: photo.url }, 88);
  assert.deepEqual(Object.keys(publicMedia).sort(), ['playbackUrl', 'playback_url', 'publicDownloadUrl', 'thumbUrl', 'url']);
  assert.ok(!JSON.stringify(publicMedia).includes('Private base title'));
  assert.equal((await call(resultEndpoint, null)).status, 401);
  assert.equal((await call(resultEndpoint, 9)).status, 404);
  assert.equal((await call(resultEndpoint, 10)).status, 403);
  assert.equal((await call(resultEndpoint, 11)).status, 200);
  assert.equal((await call('/results/1')).status, 404);

  await pool.query('UPDATE users SET view_organization_photos = 0 WHERE id = 7');
  const restricted = await call(resultEndpoint);
  assert.equal(restricted.status, 200);
  assert.deepEqual(restricted.data.references, []);
  assert.equal(restricted.data.sourcesUnavailable, true);
  assert.ok(!JSON.stringify(restricted.data).includes('/manual.jpg'));
  const priorToken = new URL(receipt.data.references[0].originalUrl).searchParams.get('ma');
  assert.equal(await authorizeMediaKey(mediaPath('manual').slice(1), priorToken, pool), false);
  await pool.query('UPDATE users SET view_organization_photos = 1 WHERE id = 7');
  assert.equal(await authorizeMediaKey(mediaPath('manual').slice(1), priorToken, pool), true);

  await pool.query('UPDATE photos SET url = ? WHERE id = 3', [mediaPath('new-file')]);
  const changed = await call(resultEndpoint);
  assert.deepEqual(changed.data.references.map(ref => ref.photoId), [2]);
  assert.equal(changed.data.sourcesUnavailable, true);
  await pool.query('UPDATE photos SET url = ? WHERE id = 3', [mediaPath('library')]);

  await pool.query('UPDATE photos SET thumb_url = url, url = NULL WHERE id = 2');
  const manual = await run([2, 2, 1, 1, 1], { photoIds: [2, 1] });
  assert.equal(manual.status, 'done');
  assert.doesNotMatch(manual.step, /人脸库/);
  const manualReceipt = (await call('/results/' + manual.resultPhotoId)).data;
  assert.equal(manualReceipt.base.photoId, 1);
  assert.equal(manualReceipt.references[0].thumbnailOnly, true);
  const noop = await run([1, 1, 1, 2, 1]);
  assert.deepEqual([noop.status, noop.resultPhotoId, noop.replacedCount], ['done_noop', null, 0]);

  const beforeFailure = [...objects.keys()];
  failThumbnail = true;
  const storageFailure = await run([2, 2, 2, 2, 1]);
  assert.deepEqual([storageFailure.status, storageFailure.resultPhotoId], ['failed', null]);
  assert.deepEqual([...objects.keys()], beforeFailure, 'Failed thumbnail writes leave no partial result');
  failThumbnail = false;
  await pool.query(`CREATE TRIGGER fixture_fail_receipt BEFORE INSERT ON runtime_state FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Fixture receipt failure'`);
  const failed = await run([2, 2, 2, 2, 1]);
  assert.deepEqual([failed.status, failed.resultPhotoId, failed.replacedCount], ['failed', null, 0]);
  assert.doesNotMatch(failed.error, /Fixture/);
  assert.deepEqual([...objects.keys()], beforeFailure);
  const [[{ photos }]] = await pool.query("SELECT COUNT(*) AS photos FROM photos WHERE title='合影救场'");
  const [[{ receipts }]] = await pool.query("SELECT COUNT(*) AS receipts FROM runtime_state WHERE namespace='group-rescue-result'");
  assert.deepEqual([photos, receipts], [2, 2]);
});
