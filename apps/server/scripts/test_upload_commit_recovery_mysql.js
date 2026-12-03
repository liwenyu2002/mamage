const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { mock } = require('node:test');
const sharp = require('sharp');
if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) throw Error('Loopback isolated MySQL required');
Object.assign(process.env, { MAMAGE_DISTRIBUTED_RUNTIME:'1', VIDEO_FASTSTART_ENABLED:'0', VIDEO_PLAYBACK_ENABLED:'0',
  VIDEO_PREVIEW_ENABLED:'0', VIDEO_TMP_MIN_FREE_MB:'0', MEDIA_URL_SECRET:'isolated-upload-test' });
const { pool } = require('../db');
const storage = require('../lib/cos_storage');
const remote = require('../lib/public_remote_fetch');
const objects = new Map();
let pixels, downloads = 0;
mock.method(storage, 'isConfigured', () => true);
mock.method(storage, 'uploadBuffer', async (key, value) => { objects.set(key, value); });
mock.method(storage, 'uploadFile', async (key, file) => { objects.set(key, await fs.readFile(file)); });
mock.method(storage, 'uploadStream', async (key, stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  objects.set(key, Buffer.concat(chunks));
});
mock.method(storage, 'getObject', async key => ({ Body: Readable.from([objects.get(key)]) }));
mock.method(storage, 'deleteObjects', async keys => {
  keys.forEach(key => objects.delete(key));
  return { deleted:keys };
});
mock.method(remote, 'openPublicHttps', async url => {
  assert.equal(new URL(url).hostname, 'fixture.example');
  downloads++;
  const response = Readable.from([pixels]);
  Object.assign(response, { statusCode:200, headers:{ 'content-type':'image/jpeg' } });
  return { response, url };
});
const upload = require('../routes/upload');
const { runJob } = require('../lib/external_import_worker');
const uploadDao = require('../lib/queries/upload');

async function loseNextPhotoCommit(run) {
  const acquire = pool.getConnection.bind(pool);
  let lost = false;
  const hook = mock.method(pool, 'getConnection', async () => {
    const conn = await acquire();
    const query = conn.query.bind(conn), commit = conn.commit.bind(conn);
    let inserted = false;
    conn.query = (sql, ...args) => {
      if (/^\s*INSERT INTO photos\b/i.test(sql)) inserted = true;
      return query(sql, ...args);
    };
    conn.commit = async () => {
      await commit();
      if (inserted && !lost) { lost = true; throw Error('Fixture lost upload commit acknowledgement'); }
    };
    return conn;
  });
  try { await run(); assert.ok(lost); } finally { hook.mock.restore(); }
}

async function main() {
  pixels = await sharp({ create:{ width:32, height:24, channels:3, background:'#7c8b60' } }).jpeg().toBuffer();
  const insert = async (sql, params) => (await pool.query(sql, params))[0].insertId;
  const one = async (sql, params) => (await pool.query(sql, params))[0][0];
  const org = await insert("INSERT INTO organizations(name,slug,code) VALUES('Upload recovery',UUID(),LEFT(UUID(),8))");
  const user = await insert("INSERT INTO users(student_no,name,organization_id) VALUES(LEFT(UUID(),16),'Test editor',?)", [org]);
  const project = await insert("INSERT INTO projects(uuid,name,organization_id) VALUES(UUID(),'Upload fixture',?)", [org]);
  const req = { user:{id:user,organization_id:org}, workspace:{enabled:false} };
  async function proxy(title, video = false, responseFails = false) {
    const res = { statusCode:200, status(code) { this.statusCode=code; return this; },
      json(data) {
        if (responseFails && data.id) throw Error('Fixture response serialization failed');
        this.data=data; return this;
      } };
    const file = { originalname:title + (video ? '.mp4' : '.jpg'), mimetype:video ? 'video/mp4' : 'image/jpeg', size:pixels.length };
    if (video) {
      file.path = path.join(os.tmpdir(), title + '.mp4');
      await fs.writeFile(file.path, Buffer.from('opaque video fixture'));
      file.size = (await fs.stat(file.path)).size;
    } else file.buffer = pixels;
    await (video ? upload.processVideoUpload : upload.processUpload)({ ...req, file, body:{projectId:project,title} }, res);
    return res;
  }
  async function assertObjects(title) {
    const row = await one('SELECT id,url,thumb_url FROM photos WHERE project_id=? AND title=?', [project,title]);
    assert.ok(row, title);
    for (const rel of [row.url,row.thumb_url].filter(Boolean)) assert.ok(objects.has(storage.normalizeKey(rel)), title + ' retains ' + rel);
    assert.ok(await one("SELECT id FROM runtime_tasks WHERE kind='semantic' AND dedupe_key=?", [String(row.id)]));
    return row;
  }
  for (const video of [false,true]) {
    const title = video ? 'lost-video' : 'lost-photo';
    await loseNextPhotoCommit(async () => {
      const res = await proxy(title,video);
      const row = await assertObjects(title);
      assert.equal(res.statusCode,200);
      assert.equal(res.data.id,row.id);
    });
    const responseTitle = 'response-' + title;
    assert.equal((await proxy(responseTitle,video,true)).statusCode,500);
    await assertObjects(responseTitle);
  }
  const noRead = mock.method(uploadDao,'findLivePhoto',async () => { throw Error('Fixture reconciliation unavailable'); });
  try {
    await loseNextPhotoCommit(async () => {
      assert.equal((await proxy('unconfirmed')).statusCode,500);
      await assertObjects('unconfirmed');
    });
  } finally { noRead.mock.restore(); }
  const source = 'https://fixture.example/gallery';
  async function newImport(filename, target = project) {
    const jobId = await insert(`INSERT INTO external_import_jobs
      (provider,source_url,source_title,source_quality,organization_id,project_id,requested_by,status,scan_status,selected_count)
      VALUES('generic',?,'Fixture','original',?,?,?,'running','completed',1)`, [source,org,target,user]);
    const itemId = await insert(`INSERT INTO external_import_items
      (job_id,provider_photo_id,filename,asset_url,preview_url,source_capture_time) VALUES(?,?,?,?,?,'2026-10-06 12:45:12')`,
      [jobId,filename,filename,source+'/original.jpg',source+'/preview.jpg']);
    return { job:await one('SELECT * FROM external_import_jobs WHERE id=?', [jobId]), itemId };
  }
  const { job, itemId } = await newImport('source.jpg');
  await loseNextPhotoCommit(() => runJob(job));
  assert.equal(downloads,1,'lost commit acknowledgement must not fetch the source again');
  const item = await one('SELECT * FROM external_import_items WHERE id=?',[itemId]);
  assert.equal(item.status,'done');
  const row = await assertObjects('source.jpg');
  assert.equal(item.photo_id,row.id);
  const saved = await one("SELECT source_attribution,DATE_FORMAT(capture_time,'%Y-%m-%d') AS day FROM photos WHERE id=?",[row.id]);
  assert.equal(saved.source_attribution.importItemId,itemId);
  assert.equal(saved.day,'2026-10-06');
  const overlap = await newImport('restarted.jpg');
  let releaseFirst, firstReady;
  const ready = new Promise(resolve => { firstReady = resolve; });
  const resume = new Promise(resolve => { releaseFirst = resolve; });
  let first = true;
  const hold = mock.method(storage, 'uploadBuffer', async (key, buffer) => {
    objects.set(key, buffer);
    if (first) { first=false; firstReady(); await resume; }
  });
  const earlier = runJob(overlap.job);
  try {
    await ready;
    // The replacement worker reclaims an interrupted item while the old upload is returning.
    await pool.query("UPDATE external_import_items SET status='pending' WHERE id=? AND status='running'",[overlap.itemId]);
    await runJob(overlap.job);
  } finally { releaseFirst(); await earlier; hold.mock.restore(); }
  const latest = await assertObjects('restarted.jpg');
  const receipt = await one('SELECT photo_id,status FROM external_import_items WHERE id=?',[overlap.itemId]);
  assert.deepEqual([receipt.photo_id,receipt.status],[latest.id,'done']);
  assert.equal((await one("SELECT COUNT(*) AS n FROM photos WHERE project_id=? AND title='restarted.jpg'",[project])).n,1);
  const duplicate = await newImport('restarted.jpg');
  const beforeDuplicate = downloads;
  await runJob(duplicate.job);
  assert.equal((await one('SELECT status FROM external_import_items WHERE id=?',[duplicate.itemId])).status,'skipped');
  const target = await insert("INSERT INTO projects(uuid,name,organization_id) VALUES(UUID(),'Moved originals',?)",[org]);
  await pool.query('UPDATE photos SET project_id=? WHERE id=?',[target,latest.id]);
  const imports = require('../lib/queries/external_imports');
  const sourcesIn = id => imports.listAttributedSources(pool,{projectId:id,args:[id]});
  assert.equal(Number((await sourcesIn(project))[0].photo_count),1, 'moved media no longer contributes to the original album source count');
  const moved = await newImport('restarted.jpg',target);
  await runJob(moved.job);
  assert.equal((await one('SELECT photo_id FROM external_import_items WHERE id=?',[moved.itemId])).photo_id,latest.id);
  assert.equal(downloads,beforeDuplicate,'a photo already in the destination avoids a fetch even if an editor moved it there');
  assert.equal(Number((await sourcesIn(target))[0].photo_count),1);
  await insert(`INSERT INTO external_import_items(job_id,provider_photo_id,filename,asset_url,preview_url,status,error_code)
    VALUES(?,'raw-file','raw.CR3',?,?,'skipped','UNSUPPORTED_RAW')`, [moved.job.id,source,source]);
  const skipped = (await imports.countItemsByStatus(pool,moved.job.id)).find(row => row.status === 'skipped');
  assert.deepEqual([Number(skipped.count),Number(skipped.existingCount)],[2,1]);
  const issues = await imports.listIssuesPage(pool,{jobId:moved.job.id,afterItemId:0});
  assert.deepEqual(issues.map(row => row.filename),['raw.CR3']);
  const repeat = await newImport('restarted.jpg');
  await runJob(repeat.job);
  assert.equal((await one('SELECT status FROM external_import_items WHERE id=?',[repeat.itemId])).status,'done');
  assert.equal(downloads,beforeDuplicate + 1,'an explicit later import fills the original album after a move');
  const interrupted = await newImport('atomic.jpg');
  await pool.query('UPDATE external_import_items SET attempt_count=2 WHERE id=?',[interrupted.itemId]);
  const coordinator = require('../lib/distributed_runtime').coordinator;
  const enqueue = coordinator.enqueue.bind(coordinator);
  const broken = mock.method(coordinator,'enqueue',async (kind,...args) => {
    if (kind === 'image-similarity') throw Error('Fixture processing queue unavailable');
    return enqueue(kind,...args);
  });
  const beforeKeys = [...objects.keys()].sort();
  const beforeTasks = (await one('SELECT COUNT(*) AS total FROM runtime_tasks')).total;
  try { await runJob(interrupted.job); } finally { broken.mock.restore(); }
  assert.equal((await one('SELECT status FROM external_import_items WHERE id=?',[interrupted.itemId])).status,'failed');
  assert.equal(await one("SELECT id FROM photos WHERE title='atomic.jpg' AND project_id=?",[project]),undefined);
  assert.equal((await one('SELECT COUNT(*) AS total FROM runtime_tasks')).total,beforeTasks);
  assert.deepEqual([...objects.keys()].sort(),beforeKeys,'precommit failure only removes the attempted files');
  const uncertain = await newImport('verified-later.jpg');
  const priorDownloads = downloads;
  const unavailable = mock.method(uploadDao,'findLivePhoto',async () => { throw Error('Confirmation unavailable'); });
  try { await loseNextPhotoCommit(() => runJob(uncertain.job)); } finally { unavailable.mock.restore(); }
  assert.equal(downloads,priorDownloads + 1);
  assert.equal((await one('SELECT status FROM external_import_items WHERE id=?',[uncertain.itemId])).status,'done');
  await assertObjects('verified-later.jpg');
  console.log('PASS: proxy photo, video and external import preserve committed media, provenance and processing tasks');
}
main().finally(async () => { await upload.stopBackgroundTasks(); await pool.end(); }).catch(error => { console.error(error); process.exitCode=1; });
