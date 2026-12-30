const assert = require('node:assert/strict');
const crypto = require('node:crypto');

if (!String(process.env.DB_NAME || '').endsWith('_workspace_test')) {
  throw new Error('Set DB_NAME to an isolated *_workspace_test database');
}
process.env.ORGANIZATION_UNITS_ACTIVE = '1';

const { pool } = require('../db');
const storage = require('../lib/cos_storage');
const { mock } = require('node:test');
const similarity = mock.method(require('../lib/image_similarity_jobs'), 'enqueueLocalSimilarity', () => {});
const faceJobs = mock.method(require('../lib/face_auto_worker'), 'enqueueFaceAutoJob', () => {});
const locks = require('../lib/job_lock');
const acquire = locks.acquireJobLock;
let captureLock;
mock.method(locks, 'acquireJobLock', async (db, resource) => {
  const lock = await acquire(db, resource);
  if (lock) captureLock?.(resource, lock);
  return lock;
});
const worker = require('../lib/organization_copy_worker');
const aiWorker = require('../lib/ai_tags_worker');

async function waitForCopy(jobId) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const [[row]] = await pool.query('SELECT * FROM organization_copy_jobs WHERE id=?', [jobId]);
    if (row.status === 'ready' || row.status === 'failed') {
      // Another session can see 'ready' before the worker gets its COMMIT reply.
      // Its job lock covers post-commit analysis dispatch as well as the copy.
      const finished = await acquire(pool, 'organization-copy:' + jobId, 5);
      assert.ok(finished, 'Copy worker did not finish post-commit dispatch');
      await finished.release();
      return row;
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw Error('Copy job timed out');
}

async function verifyWorkerHandover(ids, storedKeys) {
  const jobs = [];
  const enqueue = async () => {
    const [job] = await pool.query(`INSERT INTO organization_copy_jobs
      (share_id,organization_id,target_unit_id,requested_by,target_project_id,system_initiated)
      VALUES (?,?,?,?,?,1)`, [ids.restartShare, ids.org, ids.targetUnit, ids.owner, ids.copiedProject]);
    jobs.push(job.insertId);
    return job.insertId;
  };
  const countCopies = async () => {
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM photos WHERE project_id=?
      AND JSON_UNQUOTE(JSON_EXTRACT(source_attribution,'$.shareId'))=?`, [ids.copiedProject, String(ids.restartShare)]);
    return row.n;
  };
  const copy = storage.copyObject;
  const staged = Promise.withResolvers(), resume = Promise.withResolvers();
  const delayed = Promise.withResolvers(), finishLate = Promise.withResolvers();
  let held = false;
  const freshWorker = () => {
    delete require.cache[require.resolve('../lib/organization_copy_worker')];
    return require('../lib/organization_copy_worker');
  };
  await worker.stop();
  let primary = freshWorker(), replacement = freshWorker();
  try {
    const before = await countCopies();
    const first = await enqueue();
    storage.copyObject = async (source, destination, options) => {
      if (!held && destination.includes('/copies/' + first + '/')) {
        held = true;
        staged.resolve();
        await resume.promise;
      }
      return copy(source, destination, options);
    };
    primary.wake();
    await Promise.race([staged.promise, waitForCopy(first).then(() => { throw Error('First copy finished before staging'); })]);
    await pool.query('UPDATE organization_copy_jobs SET updated_at=DATE_SUB(NOW(), INTERVAL 3 HOUR) WHERE id=?', [first]);
    const second = await enqueue();
    replacement.start();
    assert.equal((await waitForCopy(second)).status, 'ready', 'Another worker can run independent jobs');
    const [[inProgress]] = await pool.query('SELECT status FROM organization_copy_jobs WHERE id=?', [first]);
    assert.equal(inProgress.status, 'copying', 'Restarting a worker must not reclaim a long-running copy that another worker still owns');
    resume.resolve();
    assert.equal((await waitForCopy(first)).status, 'ready');
    assert.equal(await countCopies(), before + 2, 'Each requested copy publishes exactly one photo');

    await Promise.all([primary.stop(), replacement.stop()]);
    primary = freshWorker();
    replacement = freshWorker();
    const interrupted = await enqueue();
    let session;
    captureLock = (resource, lock) => {
      if (resource === 'organization-copy:' + interrupted && !session) session = lock.connection;
    };
    let oldKey;
    storage.copyObject = async (source, destination, options) => {
      if (!oldKey && destination.includes('/copies/' + interrupted + '/')) {
        oldKey = destination;
        delayed.resolve();
        await finishLate.promise;
      }
      return copy(source, destination, options);
    };
    primary.wake();
    await Promise.race([delayed.promise, waitForCopy(interrupted).then(() => { throw Error('Expected an in-flight copy'); })]);
    session.destroy(); // Drop only this disposable fixture connection while its object-store request remains in flight.
    const released = await pool.getConnection();
    try {
      const name = crypto.createHash('sha256').update('organization-copy:' + interrupted).digest('hex');
      const [[row]] = await released.query('SELECT GET_LOCK(?, 3) AS acquired', [name]);
      assert.equal(row.acquired, 1, 'MySQL released the disconnected session lock');
      await released.query('SELECT RELEASE_LOCK(?)', [name]);
    } finally { released.release(); }
    replacement.wake();
    const recovered = await waitForCopy(interrupted);
    assert.equal(recovered.status, 'ready', recovered.error_code);
    const [[published]] = await pool.query('SELECT url FROM photos WHERE id=?', [recovered.result_json.photoIds[0]]);
    finishLate.resolve();
    await primary.stop();
    assert.notEqual(published.url, '/' + oldKey);
    assert.ok(storedKeys.has(published.url.slice(1)), 'The late worker cannot remove the delivered file');
    assert.ok(!storedKeys.has(oldKey), 'The late write removes its own abandoned object');
    assert.equal(await countCopies(), before + 3);
  } finally {
    captureLock = null;
    resume.resolve();
    finishLate.resolve();
    await Promise.all([primary.stop(), replacement.stop()]);
    storage.copyObject = copy;
    if (jobs.length) await pool.query('DELETE FROM organization_copy_jobs WHERE id IN (?)', [jobs]);
  }
}

async function main() {
  const suffix = crypto.randomBytes(10).toString('hex');
  const ids = {};
  const copiedKeys = [];
  const storedKeys = new Set();
  const semanticJobs = [];
  const enqueue = aiWorker.enqueue;
  aiWorker.enqueue = item => semanticJobs.push(item);
  let copyAttempts = 0;
  storage.copySourceInfo = async sourceKey => ({ sourceKey, bytes: 100, eTag: '"fixture-version"', contentType: 'image/jpeg' });
  storage.copyObject = async (source, destination, options) => {
    assert.equal(options.sourceInfo.sourceKey, source, 'The job uses the version of the exact object in its plan, including rendered edits');
    assert.equal(options.sourceInfo.eTag, '"fixture-version"');
    copyAttempts += 1;
    if (copyAttempts === 1) throw new Error('transient storage error');
    copiedKeys.push({ source, destination });
    storedKeys.add(destination);
    return { key: destination, size: 100 };
  };
  const removedKeys = [];
  storage.deleteObjects = async keys => {
    removedKeys.push(...keys);
    keys.forEach(key => storedKeys.delete(key));
    return { deleted: keys };
  };
  try {
    const [org] = await pool.query('INSERT INTO organizations (name, slug, code) VALUES (?, ?, ?)',
      ['Copy test', `copy-test-${suffix}`, `TEST-${suffix}`]);
    ids.org = org.insertId;
    const makeUser = async (name) => {
      const [result] = await pool.query(
        'INSERT INTO users (student_no, name, role, organization_id) VALUES (?, ?, ?, ?)',
        [`${name}-${suffix}`, name, 'photographer', ids.org]);
      return result.insertId;
    };
    ids.owner = await makeUser('owner');
    ids.recipient = await makeUser('recipient');
    const makeUnit = async (name) => {
      const [result] = await pool.query(
        'INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
        [ids.org, `${name}-${suffix}`, name]);
      return result.insertId;
    };
    ids.sourceUnit = await makeUnit('source');
    ids.targetUnit = await makeUnit('target');
    await pool.query('INSERT INTO organization_unit_memberships (unit_id, user_id, role) VALUES (?, ?, ?)',
      [ids.targetUnit, ids.recipient, 'member']);
    const [project] = await pool.query(
      'INSERT INTO projects (uuid, name, event_date, meta, organization_id, unit_id) VALUES (UUID(), ?, ?, ?, ?, ?)',
      ['Original album', '2026-09-27', JSON.stringify({ customMarker: 'kept',
        shareLineage: [{ shareId: 999, organizationName: 'Prior org', unitName: 'Prior unit' }] }),
      ids.org, ids.sourceUnit]);
    ids.sourceProject = project.insertId;
    const [photo] = await pool.query(
      `INSERT INTO photos
         (uuid, project_id, organization_id, unit_id, url, thumb_url, public_download_url,
          title, ai_started_at, ai_finished_at, capture_time)
       VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ids.sourceProject, ids.org, ids.sourceUnit,
        `/uploads/units/${ids.sourceUnit}/original.jpg?quality=full#view`,
        `/uploads/units/${ids.sourceUnit}/thumb.jpg`,
        `/uploads/units/${ids.sourceUnit}/public.jpg`, 'Test photo',
        '2026-09-22 10:30:18', '2026-09-22 10:30:41', '2026-09-21']);
    ids.sourcePhoto = photo.insertId;
    const { getBakedEdit } = require('../lib/photo_tone/artifacts.cjs');
    const revision = crypto.randomUUID();
    const prefix = `uploads/photo-edits/${ids.sourcePhoto}/${revision}/`;
    const baked = { photoId: ids.sourcePhoto, revision, width: 300, height: 200,
      url: prefix + 'image.jpg', thumbUrl: prefix + 'thumb.webp' };
    await pool.query("UPDATE photos SET adjustments=?,description_source='editor',tags_source='ai',tags=JSON_QUOTE('合影，推荐') WHERE id=?", [JSON.stringify({ exposure: 12, baked }), ids.sourcePhoto]);
    await pool.query("INSERT INTO ai_image_embeddings(photo_id,model_name,embedding) VALUES(?, 'resnet50',JSON_ARRAY(1,2))", [ids.sourcePhoto]);
    const [[sourcePhoto]] = await pool.query(
      'SELECT ph.*, p.name AS source_album_name FROM photos ph JOIN projects p ON p.id = ph.project_id WHERE ph.id = ?',
      [ids.sourcePhoto]
    );
    const [[sourceProject]] = await pool.query(
      'SELECT name, description, event_date, meta, tags, type FROM projects WHERE id = ?',
      [ids.sourceProject]
    );
    const [share] = await pool.query(
      `INSERT INTO internal_shares
         (organization_id, source_unit_id, target_unit_id, share_type, mode, project_id,
          created_by, expires_at, snapshot_json)
       VALUES (?, ?, ?, 'album', 'copy', ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY), ?)`,
      [ids.org, ids.sourceUnit, ids.targetUnit, ids.sourceProject, ids.owner,
        JSON.stringify({ project: sourceProject, sections: [] })]);
    ids.share = share.insertId;
    await pool.query('INSERT INTO internal_share_items (share_id, photo_id, snapshot_json) VALUES (?, ?, ?)',
      [ids.share, ids.sourcePhoto, JSON.stringify(sourcePhoto)]);
    const [video] = await pool.query(`INSERT INTO photos
      (uuid, project_id, organization_id, unit_id, url, type, ai_status, ai_started_at)
      VALUES (UUID(), ?, ?, ?, ?, 'video', 'running', NOW())`,
      [ids.sourceProject, ids.org, ids.sourceUnit, `/uploads/units/${ids.sourceUnit}/film.mp4`]);
    ids.sourceVideo = video.insertId;
    await pool.query('INSERT INTO internal_share_items (share_id, photo_id) VALUES (?, ?)', [ids.share, ids.sourceVideo]);
    const timeline = { version: 5, segments: [{ start: 0, end: 9 }], transcript: {
      status: 'done', segments: [{ start: 2, end: 4, text: '校运会开始' }], text: '校运会开始',
    } };
    const variants = ['complete', 'missing', 'malformed', 'empty', 'array', 'replaced'];
    for (const variant of variants) {
      const [entry] = await pool.query(`INSERT INTO photos
        (uuid, project_id, organization_id, unit_id, url, type, ai_status, ai_finished_at, description, description_source)
        VALUES (UUID(), ?, ?, ?, ?, 'normal', 'done', NOW(), '编辑写的说明', 'editor')`,
        [ids.sourceProject, ids.org, ids.sourceUnit, `/uploads/units/${ids.sourceUnit}/${variant}.MOV`]);
      if (variant !== 'missing') {
        await pool.query('INSERT INTO photo_video_semantics (photo_id, analysis_json) VALUES (?, ?)',
          [entry.insertId, ({ malformed: 'incomplete {', empty: '{}', array: '[]' })[variant] ?? JSON.stringify(timeline)]);
      }
      const [[snapshot]] = await pool.query('SELECT * FROM photos WHERE id = ?', [entry.insertId]);
      await pool.query('INSERT INTO internal_share_items (share_id, photo_id, snapshot_json) VALUES (?, ?, ?)',
        [ids.share, entry.insertId, JSON.stringify(snapshot)]);
      if (variant === 'replaced') {
        await pool.query('UPDATE photos SET url = ? WHERE id = ?', ['/uploads/later-recording.MOV', entry.insertId]);
      }
    }
    // Object storage is case-sensitive. The share points at the original, while the gallery now has another picture.
    const [changed] = await pool.query(`INSERT INTO photos
      (uuid, project_id, organization_id, unit_id, url, ai_status, photographer_id)
      VALUES (UUID(), ?, ?, ?, ?, 'done', ?)`, [ids.sourceProject, ids.org, ids.sourceUnit, '/uploads/Portrait.jpg', ids.owner]);
    const [[portrait]] = await pool.query('SELECT * FROM photos WHERE id=?', [changed.insertId]);
    await pool.query('INSERT INTO internal_share_items (share_id, photo_id, snapshot_json) VALUES (?, ?, ?)',
      [ids.share, portrait.id, JSON.stringify(portrait)]);
    await pool.query("UPDATE photos SET url='/uploads/portrait.jpg' WHERE id=?", [portrait.id]);
    await pool.query("INSERT INTO ai_image_embeddings(photo_id,model_name,embedding) VALUES(?, 'resnet50', JSON_ARRAY(9, 2))", [portrait.id]);
    const [person] = await pool.query("INSERT INTO face_persons (organization_id,person_no,name) VALUES (?,1,'测试人物')", [ids.org]);
    ids.person = person.insertId;
    const [event] = await pool.query("INSERT INTO face_feedback_events (organization_id,action,details) VALUES (?, 'confirm', JSON_OBJECT())", [ids.org]);
    ids.event = event.insertId;
    for (const photoId of [ids.sourcePhoto, portrait.id]) {
      const [face] = await pool.query(`INSERT INTO photo_faces (photo_id,project_id,organization_id,person_id,face_no,
        bbox_x,bbox_y,bbox_w,bbox_h,bbox_unit,model_name,status) VALUES (?,?,?,?,1,.1,.1,.2,.2,'ratio','fixture','confirmed')`,
        [photoId, ids.sourceProject, ids.org, ids.person]);
      await pool.query(`INSERT INTO face_identity_feedback (organization_id,person_id,face_id,photo_id,sample_kind,bbox,model_name,event_id)
        VALUES (?,?,?,?,'explicit',JSON_OBJECT(),'fixture',?)`, [ids.org, ids.person, face.insertId, photoId, ids.event]);
    }
    await pool.query('UPDATE photos SET title = ? WHERE id = ?', ['Changed later', ids.sourcePhoto]);
    await pool.query('UPDATE projects SET name = ? WHERE id = ?', ['Changed album', ids.sourceProject]);
    const [job] = await pool.query(
      `INSERT INTO organization_copy_jobs
         (share_id, organization_id, target_unit_id, requested_by, system_initiated)
       VALUES (?, ?, ?, ?, 1)`, [ids.share, ids.org, ids.targetUnit, ids.owner]);
    ids.job = job.insertId;

    worker.wake();
    const row = await waitForCopy(ids.job);
    assert.equal(row.status, 'ready', row.error_code || 'copy job timed out');
    const result = typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json;
    ids.copiedProject = result.projectId;
    assert.equal(result.photoIds.length, 3 + variants.length);
    const [[copiedVideo]] = await pool.query('SELECT id, type, ai_status, ai_started_at, url FROM photos WHERE id=?', [result.photoIds[1]]);
    assert.equal(copiedVideo.type, 'video');
    assert.equal(copiedVideo.ai_status, 'pending');
    assert.equal(copiedVideo.ai_started_at, null);
    const [videoCopies] = await pool.query(`SELECT p.id, p.ai_status, p.ai_finished_at, p.description, p.description_source, v.analysis_json
      FROM photos p LEFT JOIN photo_video_semantics v ON v.photo_id = p.id WHERE p.id IN (?) ORDER BY p.id`,
      [result.photoIds.slice(2, -1)]);
    assert.equal(videoCopies[0].ai_status, 'done');
    assert.deepEqual(JSON.parse(videoCopies[0].analysis_json), timeline);
    assert.ok(videoCopies[0].ai_finished_at);
    for (const [index, copy] of videoCopies.entries()) {
      assert.deepEqual([copy.description, copy.description_source], ['编辑写的说明', 'editor']);
      if (index > 0) assert.deepEqual([copy.ai_status, copy.ai_finished_at, copy.analysis_json], ['pending', null, null], variants[index]);
    }
    const pendingIds = [copiedVideo.id, ...videoCopies.slice(1).map(copy => copy.id)];
    assert.deepEqual(semanticJobs, pendingIds.map(id => ({ id, isVideo: true, priority: 'low' })));
    assert.ok(copiedKeys.some(item => '/' + item.destination === copiedVideo.url));
    const changedCopy = result.photoIds.at(-1);
    const [[copiedPortrait]] = await pool.query('SELECT id, url, ai_status FROM photos WHERE id=?', [changedCopy]);
    assert.ok(copiedKeys.some(item => item.source === 'uploads/Portrait.jpg' && '/' + item.destination === copiedPortrait.url));
    const [identities] = await pool.query(`SELECT f.photo_id,f.person_id,r.sample_kind FROM photo_faces f
      LEFT JOIN face_identity_feedback r ON r.face_id=f.id WHERE f.photo_id IN (?) ORDER BY f.photo_id`, [[result.photoIds[0], changedCopy]]);
    assert.deepEqual(identities, [{ photo_id: result.photoIds[0], person_id: ids.person, sample_kind: 'inherited' }],
      'Only the unchanged picture can inherit a reviewed face');
    const [wrongEmbeddings] = await pool.query('SELECT id FROM ai_image_embeddings WHERE photo_id=?', [changedCopy]);
    assert.deepEqual(wrongEmbeddings, []);
    assert.equal(copiedPortrait.ai_status, 'done');
    assert.deepEqual(similarity.mock.calls.map(call => call.arguments[0]), [{ insertedId: changedCopy, thumbRel: copiedPortrait.url }]);
    assert.deepEqual(faceJobs.mock.calls.map(call => call.arguments[0]), [{ photoId: changedCopy, uploaderId: ids.owner, priority: 'low' }]);
    // The cluster queue must register the destination in the same transaction as its media.
    aiWorker.enqueue = enqueue;
    faceJobs.mock.restore();
    const runtime = process.env.MAMAGE_DISTRIBUTED_RUNTIME;
    const conn = await pool.getConnection();
    try {
      process.env.MAMAGE_DISTRIBUTED_RUNTIME = '1';
      await conn.beginTransaction();
      await require('../lib/photo_copy_metadata').copyPhotoAnalysis(conn, [{
        source: { id: ids.sourceVideo, type: 'normal', url: '/uploads/archive.MOV', ai_status: 'running' }, photoId: copiedVideo.id, media: copiedVideo,
      }], ids.copiedProject, ids.org);
      await require('../lib/photo_copy_metadata').copyPhotoAnalysis(conn, [{
        source: portrait, photoId: changedCopy, media: copiedPortrait,
      }], ids.copiedProject, ids.org);
      const [portraitTasks] = await conn.query('SELECT kind, priority, payload FROM runtime_tasks WHERE dedupe_key=? ORDER BY kind', [String(changedCopy)]);
      assert.deepEqual(portraitTasks, [
        { kind: 'face', priority: 10, payload: { photoId: changedCopy, uploaderId: ids.owner } },
        { kind: 'image-similarity', priority: 0, payload: { insertedId: changedCopy, thumbRel: copiedPortrait.url } },
      ]);
      const [tasks] = await conn.query('SELECT kind, priority, payload FROM runtime_tasks WHERE dedupe_key=?', [String(copiedVideo.id)]);
      assert.deepEqual(tasks, [{ kind: 'semantic', priority: 100, payload: semanticJobs[0] }]);
    } finally {
      await conn.rollback();
      conn.release();
      if (runtime === undefined) delete process.env.MAMAGE_DISTRIBUTED_RUNTIME;
      else process.env.MAMAGE_DISTRIBUTED_RUNTIME = runtime;
    }
    const [remaining] = await pool.query('SELECT id FROM runtime_tasks WHERE dedupe_key IN (?)', [[String(changedCopy), String(copiedVideo.id)]]);
    assert.deepEqual(remaining, [], 'Rolling back the copy also rolls back its work');
    const [photos] = await pool.query(
      `SELECT *, DATE_FORMAT(ai_started_at, '%Y-%m-%d %H:%i:%s') AS started,
              DATE_FORMAT(ai_finished_at, '%Y-%m-%d %H:%i:%s') AS finished,
              DATE_FORMAT(capture_time, '%Y-%m-%d') AS captured
       FROM photos WHERE id = ?`, [result.photoIds[0]]);
    assert.equal(Number(photos[0].unit_id), ids.targetUnit);
    assert.equal(photos[0].title, 'Test photo');
    assert.deepEqual(require('../lib/photo_tags').readPhotoTags(photos[0].tags), ['合影', '推荐']);
    assert.ok(copiedKeys.some(item => item.source === `uploads/units/${ids.sourceUnit}/original.jpg`));
    assert.ok(copiedKeys.every(item => !/[?#]/.test(item.source + item.destination)));
    assert.deepEqual([photos[0].description_source, photos[0].tags_source], ['editor','ai']);
    assert.equal(photos[0].started, '2026-09-22 10:30:18');
    assert.equal(photos[0].finished, '2026-09-22 10:30:41');
    assert.equal(photos[0].captured, '2026-09-21');
    const photoOrigin = typeof photos[0].source_attribution === 'string'
      ? JSON.parse(photos[0].source_attribution) : photos[0].source_attribution;
    assert.equal(photoOrigin.sourceOrganizationName, 'Copy test');
    assert.equal(photoOrigin.sourceUnitName, 'source');
    assert.equal(photoOrigin.shareId, ids.share);
    assert.equal(photos[0].copy_origin_id, photoOrigin.sourcePhotoId);
    const [[copiedProject]] = await pool.query(
      `SELECT name, meta, DATE_FORMAT(event_date, '%Y-%m-%d') AS eventDate FROM projects WHERE id = ?`,
      [ids.copiedProject]);
    assert.equal(copiedProject.name, 'Original album（副本）');
    assert.equal(copiedProject.eventDate, '2026-09-27');
    const meta = typeof copiedProject.meta === 'string' ? JSON.parse(copiedProject.meta) : copiedProject.meta;
    assert.equal(meta.customMarker, 'kept');
    assert.equal(meta.shareLineage.length, 2);
    assert.equal(meta.shareLineage[0].organizationName, 'Prior org');
    assert.equal(meta.shareLineage[1].organizationName, 'Copy test');
    assert.equal(meta.shareLineage[1].unitName, 'source');
    assert.equal(meta.shareLineage[1].albumName, 'Original album');
    assert.equal(meta.shareLineage[1].shareId, ids.share);
    assert.notEqual(photos[0].url, `/uploads/units/${ids.sourceUnit}/original.jpg`);
    assert.equal(copiedKeys.length, 7 + variants.length);
    assert.equal(copyAttempts, 8 + variants.length);
    const render = getBakedEdit(photos[0]);
    assert.ok(render);
    assert.equal(photos[0].adjustments.exposure, 12);
    assert.ok(copiedKeys.some(item => item.source === baked.url && item.destination === render.url));
    assert.ok(copiedKeys.some(item => item.source === baked.thumbUrl && item.destination === render.thumbUrl));
    const [embeddings] = await pool.query('SELECT embedding FROM ai_image_embeddings WHERE photo_id=?', [photos[0].id]);
    assert.deepEqual(embeddings, [{ embedding: [1, 2] }]);
    assert(copiedKeys.slice(0, 3).every((entry) => entry.destination.startsWith(`uploads/units/${ids.targetUnit}/copies/`)));
    // Simulate recovery of an earlier release's persisted manifest for a share without file snapshots.
    const [legacyShare] = await pool.query(`INSERT INTO internal_shares
      (organization_id,source_unit_id,target_unit_id,share_type,mode,created_by)
      VALUES (?,?,?,'collection','copy',?)`, [ids.org, ids.sourceUnit, ids.targetUnit, ids.owner]);
    ids.restartShare = legacyShare.insertId;
    await pool.query('INSERT INTO internal_share_items(share_id,photo_id) VALUES (?,?)', [ids.restartShare, portrait.id]);
    const [resume] = await pool.query(`INSERT INTO organization_copy_jobs
      (share_id,organization_id,target_unit_id,requested_by,target_project_id,system_initiated)
      VALUES (?,?,?,?,?,1)`, [ids.restartShare, ids.org, ids.targetUnit, ids.owner, ids.copiedProject]);
    ids.restartJob = resume.insertId;
    const outdatedSource = 'uploads/previous-portrait.png';
    const obsoleteKey = `uploads/units/${ids.targetUnit}/copies/${ids.restartJob}/${portrait.id}/url.png`;
    await pool.query('UPDATE organization_copy_jobs SET manifest_json=? WHERE id=?', [JSON.stringify({
      sourceShareId: ids.restartShare, copies: [{ photoId: portrait.id, field: 'url', sourceKey: outdatedSource,
        destinationKey: obsoleteKey, bytes: 100 }],
    }), ids.restartJob]);
    worker.wake();
    const resumed = await waitForCopy(ids.restartJob);
    assert.equal(resumed.status, 'ready', resumed.error_code);
    const [recoveredId] = resumed.result_json.photoIds;
    const [[recovered]] = await pool.query('SELECT url FROM photos WHERE id=?', [recoveredId]);
    assert.ok(copiedKeys.some(item => item.source === 'uploads/portrait.jpg' && '/' + item.destination === recovered.url),
      'The resumed copy must use the file that belongs to the legacy item metadata');
    assert.deepEqual(removedKeys, [obsoleteKey], 'Only the superseded staging object is discarded');
    const [[reviewed]] = await pool.query('SELECT person_id,sample_kind FROM face_identity_feedback WHERE photo_id=?', [recoveredId]);
    assert.deepEqual(reviewed, { person_id: ids.person, sample_kind: 'inherited' });
    await verifyWorkerHandover(ids, storedKeys);
    console.log('workspace copy integration: passed');
  } finally {
    aiWorker.enqueue = enqueue;
    if (ids.copiedProject) {
      await pool.query('DELETE FROM photos WHERE project_id = ?', [ids.copiedProject]);
      await pool.query('DELETE FROM projects WHERE id = ?', [ids.copiedProject]);
    }
    if (ids.restartJob) await pool.query('DELETE FROM organization_copy_jobs WHERE id=?', [ids.restartJob]);
    if (ids.restartShare) await pool.query('DELETE FROM internal_share_items WHERE share_id=?', [ids.restartShare]);
    if (ids.restartShare) await pool.query('DELETE FROM internal_shares WHERE id=?', [ids.restartShare]);
    if (ids.job) await pool.query('DELETE FROM organization_copy_jobs WHERE id = ?', [ids.job]);
    if (ids.share) await pool.query('DELETE FROM internal_share_items WHERE share_id = ?', [ids.share]);
    if (ids.share) await pool.query('DELETE FROM internal_shares WHERE id = ?', [ids.share]);
    if (ids.sourceProject) await pool.query('DELETE FROM photos WHERE project_id = ?', [ids.sourceProject]);
    if (ids.sourceProject) await pool.query('DELETE FROM projects WHERE id = ?', [ids.sourceProject]);
    if (ids.targetUnit) await pool.query('DELETE FROM organization_unit_memberships WHERE unit_id = ?', [ids.targetUnit]);
    if (ids.sourceUnit) await pool.query('DELETE FROM organization_units WHERE id = ?', [ids.sourceUnit]);
    if (ids.targetUnit) await pool.query('DELETE FROM organization_units WHERE id = ?', [ids.targetUnit]);
    if (ids.owner) await pool.query('DELETE FROM users WHERE id = ?', [ids.owner]);
    if (ids.recipient) await pool.query('DELETE FROM users WHERE id = ?', [ids.recipient]);
    if (ids.event) await pool.query('DELETE FROM face_feedback_events WHERE id=?', [ids.event]);
    if (ids.person) await pool.query('DELETE FROM face_persons WHERE id=?', [ids.person]);
    if (ids.org) await pool.query('DELETE FROM organizations WHERE id = ?', [ids.org]);
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
