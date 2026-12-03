const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ fail = false, removed = false, media = {} } = {}) {
  const handlers = new Map(), queries = [];
  const dependencies = {
    './editor_shared/mediaKind.mjs': require('../lib/editor_shared/mediaKind.mjs'),
    './db_transaction': require('../lib/db_transaction'),
    './photo_editorial_metadata': require('../lib/photo_editorial_metadata'),
    '../db': { buildInternalMediaUrl: value => `http://internal.invalid${value}`, pool: { query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT id,url')) return [removed ? [] : [{ id: 77, url: '/original.jpg', thumb_url: '/thumb.jpg', type:'normal', playback_url:null, ...media }]];
      return [{ affectedRows: 1 }];
    } } },
    '../ai_function/ai_for_tags/ai_for_tags': { analyzeDescriptions: async url => {
      assert.equal(url,'http://internal.invalid/thumb.jpg');
      if (fail) throw Error('review unavailable');
      return { description: '新的短摘要', detailedDescription: '新的详细白描' };
    } },
    './video_analysis': {}, './video_render': {}, './video_semantic_source': {},
    './background_task_failure': require('../lib/background_task_failure'),
    './distributed_runtime': { distributed: () => true, coordinator: { register: (kind, lane, handler) => {
      assert.equal(lane,'vision'); handlers.set(kind,handler);
    } } },
  };
  const filename = path.resolve(__dirname,'../lib/ai_tags_worker.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename,'utf8'), { module, exports: module.exports,
    require: key => { if (!dependencies[key]) throw Error(`Unexpected dependency ${key}`); return dependencies[key]; },
    process: { env: {} }, console, Buffer, setTimeout, clearTimeout, setImmediate,
  });
  return { run: () => handlers.get('photo-description')({ photoId:77 }), queries };
}

test('historical refresh changes only two caption fields and rejects a changed photo source', async () => {
  const f = fixture(); await f.run();
  const write = f.queries.find(query => query.sql.startsWith('UPDATE'));
  assert.match(write.sql,/description = IF\(description_source = 'ai', \?, description\),detailed_description=\?/);
  assert.match(write.sql,/BINARY url <=> BINARY \? AND BINARY thumb_url <=> BINARY \?/);
  assert.deepEqual(Array.from(write.params),['新的短摘要','新的详细白描',77,'/original.jpg','/thumb.jpg','normal',null]);
  assert.doesNotMatch(write.sql,/\b(?:tags|ocr_text|ai_score|ai_quality|person_id|ai_status)\s*=/i);
});

test('review failure and deleted photos preserve existing captions without partial writes', async () => {
  const failed = fixture({ fail:true });
  await assert.rejects(failed.run(),/review unavailable/);
  assert.ok(!failed.queries.some(query => query.sql.startsWith('UPDATE')));
  const removed = fixture({ removed:true }); await removed.run();
  assert.ok(!removed.queries.some(query => query.sql.startsWith('UPDATE')));
});

test('photo-only caption refresh ignores legacy videos while allowing image previews', async () => {
  for (const media of [{url:'/camera.MOV'}, {playback_url:'/uploads/video-proxy'}]) {
    const f = fixture({media}); await f.run();
    assert.ok(!f.queries.some(query => query.sql.startsWith('UPDATE')));
  }
  const still = fixture({media:{playback_url:'/preview.JPG'}});
  await still.run();
  assert.ok(still.queries.some(query => query.sql.includes('AND BINARY playback_url <=> BINARY ?')));
});
