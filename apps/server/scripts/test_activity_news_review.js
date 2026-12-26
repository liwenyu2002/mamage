const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

// Complete jobs in an isolated database. No generation or background workers.
test('a batch and an edited draft use the same authorized evidence, including title, without persisting archives', activityDbTest, () => sandbox(async db => {
  stub('../db', { pool: db });
  stub('../lib/ai_job_worker', { getOrgIdForUser: async () => null });
  const router = require('../routes/ai_news');
  const workspace = { enabled: true, userId: 7, orgId: 10, unitId: 20, role: 'manager' };
  const url = 'https://example.test/congress';
  const ref = { eventId: 1, assetId: 1, url };
  const form = { sourceMaterial: '会议材料\n' + url, activitySources: [ref] };
  const title = '共青团春山学院第二次代表大会胜利召开';
  const markdown = '7月15日，团代会召开。党委书记王芳出席会议。';
  const text = '7月14日，共青团春山学院第一次代表大会在报告厅召开。党委副书记王芳出席会议。未引用的存档详情。';
  await addPhotoFields(db);
  await db.query(`ALTER TABLE photos ADD COLUMN photographer_id INT DEFAULT 7;
    INSERT INTO photos(id,project_id,timeline_section_id) VALUES(30,1,11);
    INSERT INTO activity_events(id,scope_key,name,event_date,created_by) VALUES(1,'10:20','团代会','2026-07-14',7);
    INSERT INTO activity_albums(event_id,project_id,section_id) VALUES(1,1,11);
    INSERT INTO activity_assets(id,event_id,channel,title,source_url,url_hash,state)
      VALUES(1,1,'公众号','共青团春山学院第一次代表大会胜利召开',?,'1','linked');
    INSERT INTO activity_article_archives(asset_id,blocks,plain_text) VALUES (1,'[]',?);
    CREATE TABLE ai_job_batches(id INT,user_id INT,unit_id INT,organization_id INT,project_id INT,
      status TEXT,form_snapshot JSON,selected_photo_ids JSON,created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO ai_job_batches(id,user_id,unit_id,organization_id,status,form_snapshot,selected_photo_ids)
      VALUES(1,7,20,10,'succeeded',?,'[]');
    CREATE TABLE ai_jobs(id INT,batch_id INT,user_id INT,unit_id INT,organization_id INT,project_id INT,
      channel_key TEXT,status TEXT,options JSON,prompt_text TEXT,created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at DATETIME,finished_at DATETIME,error TEXT,failure_code VARCHAR(64),retry_count INT NOT NULL DEFAULT 0);
    INSERT INTO ai_jobs(id,batch_id,user_id,unit_id,organization_id,channel_key,status,options)
      VALUES(1,1,7,20,10,'press_release','succeeded',NULL),
            (2,1,7,20,10,'wechat_article','succeeded','{"reviewCredits":false}');
    CREATE TABLE IF NOT EXISTS org_presets(org_id INT,is_default INT,forbidden_words JSON);
    CREATE TABLE ai_results(id INT,job_id INT,title TEXT,markdown TEXT,subtitle TEXT,placeholders JSON,extra JSON);
    INSERT INTO ai_results (id,job_id,title,markdown) VALUES(1,1,?,?),(2,2,?,?)`,
  [url, text, JSON.stringify(form), title, markdown, title, markdown]);

  async function invoke(path, body, space = workspace, query = {}) {
    const handler = router.stack.find(layer => layer.route?.path === path).route.stack.at(-1).handle;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; },
      set(name, value) { this[name] = value; return this; } };
    await handler({ user: { id: 7 }, workspace: space, body, params: { batchId: '1' }, query }, res);
    assert.equal(res['Cache-Control'], 'private, no-store');
    return res;
  }
  const poll = async () => {
    const response = await invoke('/batches/:batchId', {});
    assert.equal(response.statusCode, 200, JSON.stringify(response.data));
    return response.data.jobs;
  };
  const jobs = await poll();
  assert.equal(jobs.length, 2);
  for (const { result } of jobs) {
    assert.equal(result.factCheck.activity.mode, 'selected');
    assert.equal(result.factCheck.activity.sources[0].url, url);
    assert.deepEqual(result.factCheck.issues.map(i => i.type).sort(), ['activity_date','activity_edition','activity_role']);
    assert.ok(result.factCheck.issues.every(issue => issue.assetId === 1 && issue.evidence));
    assert.doesNotMatch(JSON.stringify(result), /未引用的存档详情/);
  }
  const summary = await invoke('/batches/:batchId', {}, workspace, { recover: '1', summary: '1' });
  assert.equal(summary.statusCode, 200, JSON.stringify(summary.data));
  assert.deepEqual(summary.data.jobs, jobs.map(job => ({ ...job, result: null })));
  assert.deepEqual(summary.data.recovery.form, { ...form, reviewCredits: false });

  const edited = (await invoke('/check', { title, markdown, photoIds: [30], form: { activity: { reports: [{ text: '伪造证据' }] } } })).data;
  assert.equal(edited.activity.mode, 'photos');
  assert.deepEqual(edited.issues, jobs[0].result.factCheck.issues);
  assert.equal((await invoke('/check', { photoIds: [0] })).statusCode, 400);
  const hidden = await invoke('/batches/:batchId', {}, { ...workspace, unitId: 30 });
  assert.equal(hidden.statusCode, 404);
  assert.ok(!JSON.stringify(hidden).includes(url));
  await db.query("UPDATE activity_assets SET state='excluded' WHERE id=1");
  const withdrawn = await poll();
  assert.equal(withdrawn[0].result, null);
  assert.equal(withdrawn[0].errorCode, 'ACTIVITY_SOURCE_UNAVAILABLE');
  assert.ok(!JSON.stringify(withdrawn).includes(url));
}));
