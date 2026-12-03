const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function runAnalysis(result, { missingColumn = false, media = {}, expectEmpty = false, failWrite, staleMedia = false, job = {} } = {}) {
  const queries = [];
  let handler;
  const dependencies = {
    '../db': { buildInternalMediaUrl: value => `http://fixture.invalid${value}`, pool: { query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT id,url')) return [[{ id:77, playback_url:null, url: '/original', thumb_url: '/thumb.jpg', type: 'normal', ...media }]];
      if (staleMedia && sql.includes('AND BINARY url') && !sql.includes("SET ai_status = 'running'")) return [{affectedRows:0}];
      if (failWrite && sql.includes(failWrite)) throw Object.assign(Error('timed out saving analysis'), {code:'ER_LOCK_WAIT_TIMEOUT'});
      if (missingColumn && sql.includes('detailed_description')) {
        throw Object.assign(new Error("Unknown column 'detailed_description' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
      }
      return [{ affectedRows: 1 }];
    } } },
    '../ai_function/ai_for_tags/ai_for_tags': {
      getVisionProvider: () => result?.provider || 'zgcai',
      headRequest: async () => {
        assert.notEqual(result?.provider, 'off', 'disabled analysis should not download or inspect the source');
        return { statusCode:200, headers:{'content-type':'image/jpeg'} };
      },
      analyzePhoto: async () => result,
    },
    './video_analysis': {analyzeVideo:async()=>result}, './video_render': {probeVideo:async()=>({duration:10})},
    './video_semantic_source': {resolveVideoAnalysisInput:async()=>'/original'},
    './background_task_failure': require('../lib/background_task_failure'),
    './photo_editorial_metadata': require('../lib/photo_editorial_metadata'),
    './editor_shared/mediaKind.mjs': require('../lib/editor_shared/mediaKind.mjs'),
    './db_transaction': require('../lib/db_transaction'),
    './distributed_runtime': { distributed: () => true, coordinator: { register: (kind, _lane, value) => { if (kind === 'semantic') handler = value; } } },
  };
  const pool = dependencies['../db'].pool;
  pool.getConnection = async () => ({query:pool.query, beginTransaction:async()=>queries.push({sql:'BEGIN'}),
    commit:async()=>queries.push({sql:'COMMIT'}), rollback:async()=>queries.push({sql:'ROLLBACK'}), release() {}});
  const module = { exports: {} };
  const filename = path.resolve(__dirname, '../lib/ai_tags_worker.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    require: key => { if (dependencies[key]) return dependencies[key]; throw new Error(`Unexpected dependency: ${key}`); },
    process: { env: {} }, console: { log() {}, warn() {}, error() {} },
    Buffer, setTimeout, clearTimeout, setImmediate,
  }, { filename });
  if (staleMedia) {
    await assert.rejects(handler({id:77, force:true}, {attempt:1}), error => error.code === 'AI_SOURCE_CHANGED');
  } else if (expectEmpty) {
    await assert.rejects(handler({id:77, force:true}, {attempt:1}), error => error.code === 'AI_GENERATION_EMPTY');
  } else if (missingColumn || result?.descriptionReviewError || failWrite) {
    await assert.rejects(handler({ id: 77, force: true }, { attempt: 1 }), error => Boolean(error.code));
  } else await handler({ id: 77, force: true, ...job }, { attempt: 1 });
  return queries;
}

test('worker saves the new field separately without changing short description, score or photo ownership', async () => {
  const result = { description: '短摘要。', detailedDescription: '单独的详细白描。', tags: ['无人'], score: 61,
    quality: { reason: '普通记录。' }, ocrText: '清晰文字' };
  const queries = await runAnalysis(result);
  const saved = queries.find(q => q.sql.includes('detailed_description'));
  assert.ok(saved);
  assert.deepEqual(Array.from(saved.params), ['短摘要。', '单独的详细白描。', '["无人"]', 61, '{"reason":"普通记录。"}', '清晰文字', 77, '/original', '/thumb.jpg', 'normal', null]);
  assert.equal((saved.sql.match(/\?/g) || []).length, saved.params.length);
  assert.match(saved.sql, /tags = IF\(tags_source = 'ai', JSON_MERGE_PRESERVE\(CAST\(\? AS JSON\)/);
  assert.match(saved.sql, /JSON_ARRAY\('禁止外发'\)/);
  assert.match(saved.sql, /JSON_ARRAY\('已脱敏'\)/);
  assert.match(saved.sql, /WHERE id = \?/);
  assert.doesNotMatch(saved.sql, /SET.*(?:project_id|organization_id|unit_id)\s*=/s);
});

test('legacy or failed review saves null rather than recycling an old detailed caption', async () => {
  const saved = (await runAnalysis({ description: '旧摘要。', tags: ['无人'] })).find(q => q.sql.includes('detailed_description'));
  assert.equal(saved.params[1], null);
  assert.match(saved.sql, /detailed_description = \?/);
});

test('a completed OCR pass can clear a stale transcription while an omitted or invalid result preserves it', async () => {
  for (const ocrText of ['', '会议', undefined, null, {}]) {
    const saved = (await runAnalysis({ description: '记录', tags: ['室内'], ocrText }))
      .find(q => q.sql.includes('detailed_description'));
    if (typeof ocrText === 'string') {
      assert.match(saved.sql, /ocr_text = \?,/);
      assert.equal(saved.params.at(-6), ocrText || null);
    } else assert.doesNotMatch(saved.sql, /ocr_text/);
    assert.equal((saved.sql.match(/\?/g) || []).length, saved.params.length);
  }
});

test('missing migration reports failure instead of silently declaring a detailed caption saved', async () => {
  const queries = await runAnalysis({ description: '摘要。', detailedDescription: '详细描述。' }, {missingColumn:true});
  assert.ok(queries.some(q => q.sql.includes("SET ai_status = 'failed'")));
  const metadataWrites = queries.filter(q => q.sql.includes('description_source'));
  assert.equal(metadataWrites.length, 1, 'must not attempt a partial legacy write');
  assert.match(metadataWrites[0].sql, /detailed_description = \?/);
  assert.ok(!queries.some(q => q.sql.includes("SET ai_status = 'done'")));
});

test('durable semantic review failures propagate for retry instead of falsely marking the task done', async () => {
  const error = require('../lib/background_task_failure').taskError('DESCRIPTION_REVIEW_UNAVAILABLE', {
    stage: 'review', cause: { code: 'HUB_TIMEOUT' },
  });
  const queries = await runAnalysis({ description: '短摘要', descriptionReviewError: error });
  assert.ok(queries.some(q => q.sql.includes("SET ai_status = 'pending'")));
  assert.ok(!queries.some(q => q.sql.includes('SET description =')));
  assert.ok(!queries.some(q => q.sql.includes("SET ai_status = 'done'")));
});

test('disabled analysis skips the photo without overwriting any existing text or quality data', async () => {
  const queries = await runAnalysis({provider:'off', description:null, tags:[]});
  assert.ok(queries.some(q => q.sql.includes("SET ai_status = 'skipped'")));
  assert.ok(queries.every(q => !q.sql.includes('detailed_description')));
});

test('an empty model response leaves the original analysis intact and reports a retryable job', async () => {
  for (const empty of [null, {}, {description:' ', tags:[], ocrText:''}]) {
    const queries = await runAnalysis(empty, {expectEmpty:true});
    assert.ok(queries.some(q => q.sql.includes("SET ai_status = 'pending'")));
    assert.ok(queries.every(q => !q.sql.includes('detailed_description')));
  }
});

test('migration is additive, nullable and does not backfill or mutate existing photos', () => {
  const sql = fs.readFileSync(path.join(__dirname, 'migrations/20261015_001_photo_detailed_description.sql'), 'utf8');
  assert.match(sql, /ADD COLUMN detailed_description TEXT NULL/);
  assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE|DROP|TRUNCATE)\b/i);
});

test('video AI retagging preserves editorial restriction and anonymization markers like photo AI', async () => {
  const rows = await runAnalysis({global:{description:'比赛现场',tags:['运动会']}}, {media:{type:'video'}});
  const save = rows.find(q => q.sql.includes('tags = '));
  assert.match(save.sql,/禁止外发/);
  assert.match(save.sql,/已脱敏/);
  assert.equal(save.params[1],'["运动会"]');
  assert.equal((save.sql.match(/\?/g)||[]).length,save.params.length);
});

test('legacy movies use the video timeline and never analyze their poster as the photo', async () => {
  for (const media of [{url:'/uploads/film.MOV'}, {url:'/uploads/poster.jpg',playback_url:'/uploads/proxy.mp4'}]) {
    const writes = await runAnalysis({global:{description:'视频简介',tags:['活动']}}, {media});
    assert.ok(writes.some(({sql}) => sql.includes('INSERT INTO photo_video_semantics')));
    assert.ok(writes.some(({sql}) => sql === 'COMMIT'));
    assert.ok(writes.every(({sql}) => !sql.includes('detailed_description')));
  }
});

test('timeline and video caption commit together, and a failed durable write remains retryable', async () => {
  for (const failWrite of ['INSERT INTO photo_video_semantics', 'tags = IF']) {
    const queries = await runAnalysis({global:{description:'简介',tags:['活动']}}, {media:{type:'video'}, failWrite});
    assert.ok(queries.some(({sql}) => sql === 'ROLLBACK'));
    assert.ok(queries.every(({sql}) => sql !== 'COMMIT'));
    assert.ok(queries.some(({sql}) => sql.includes("SET ai_status = 'pending'")));
  }
});

test('video analysis keeps the original or resolves the gallery playback object behind a still poster', async () => {
  const { resolveVideoAnalysisInput } = require('../lib/video_semantic_source');
  const { buildInternalMediaUrl } = require('../db');
  const storage = require('../lib/cos_storage');
  const configured = storage.isConfigured;
  const signedGet = storage.signedGetUrl;
  try {
    storage.isConfigured = () => false;
    assert.equal(await resolveVideoAnalysisInput({url:'/uploads/original.MOV', playback_url:'/uploads/derived.mp4'}),
      buildInternalMediaUrl('/uploads/original.MOV'));
    assert.equal(await resolveVideoAnalysisInput({url:'https://media.example.org/recording.mp4'}), 'https://media.example.org/recording.mp4');
    for (const playback of ['/uploads/derived.mp4?old=1', 'https://old.example.org/api/image/uploads/derived.mp4?old=1']) {
      assert.equal(await resolveVideoAnalysisInput({url:'/uploads/poster.JPG', playback_url:playback}), buildInternalMediaUrl('/uploads/derived.mp4'));
    }
    await assert.rejects(resolveVideoAnalysisInput({url:'/uploads/poster.JPG', playback_url:'/uploads/poster.webp'}), /video source missing/);
    await assert.rejects(resolveVideoAnalysisInput({playback_url:'https://external.example.org/movie.mp4'}), /video source missing/);
    storage.isConfigured = () => true;
    storage.signedGetUrl = async key => ({signedUrl:'signed/' + key});
    assert.equal(await resolveVideoAnalysisInput({playback_url:'/uploads/film.mp4'}), 'signed/uploads/film.mp4');
  } finally {
    storage.isConfigured = configured;
    storage.signedGetUrl = signedGet;
  }
});

test('replacing an image or a video during analysis discards its old result', async () => {
  for (const type of ['normal', 'video']) {
    const queries = await runAnalysis({description:'照片说明', global:{description:'视频说明'}}, {media:{type}, staleMedia:true});
    assert.ok(queries.some(({sql}) => sql.includes("SET ai_status = 'pending'")));
    assert.ok(queries.every(({sql}) => !sql.includes('INSERT INTO photo_video_semantics')));
    if (type === 'video') assert.ok(queries.some(({sql}) => sql === 'ROLLBACK'));
  }
});

test('a queued video hint cannot select a poster over a newer ordinary image', async () => {
  const queries = await runAnalysis({description:'新照片', tags:['活动']},
    {media:{type:'normal', url:'/uploads/new.jpg'}, job:{isVideo:true, originalRel:'/uploads/old.mp4'}});
  assert.ok(queries.some(({sql, params}) => sql.includes('detailed_description') && params.includes('/uploads/new.jpg')));
  assert.ok(queries.every(({sql}) => !sql.includes('INSERT INTO photo_video_semantics')));
});
