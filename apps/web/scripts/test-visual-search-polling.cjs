const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const babel = require('@babel/core');
const filename = path.join(__dirname,'../src/services/visualSearchPolling.js');
const loaded = new Module(filename,module);
loaded.filename = filename;
loaded._compile(babel.transformSync(fs.readFileSync(filename,'utf8'),{filename,
  presets:[['@babel/preset-env',{targets:{node:'current'}}]]}).code,filename);
const {watchVisualSearch} = loaded.exports;
const snapshot = (ids,pending) => ({list:ids.map(id=>({id})),total:ids.length,search:{visual:{pending,retryAfterMs:1000}}});

test('confirmed results refresh without exposing unknowns or clearing the page between batches',async()=>{
  const events=[]; let calls=0;
  const result = await watchVisualSearch(async progress=>{
    calls++;
    const response = calls===1 ? snapshot([1],1) : snapshot([1,2],0);
    progress?.({type:'results',data:response}); return response;
  },{onProgress:event=>events.push(event),wait:async()=>{},maxWaitMs:5000});
  assert.equal(calls,2);
  assert.deepEqual(result.list.map(photo=>photo.id),[1,2]);
  assert.deepEqual(events.filter(event=>event.type==='results').map(event=>event.data.list.length),[1,2]);
});

test('changing search cancels polling and a bounded wait leaves backend work intact',async()=>{
  const controller = new AbortController(); let calls=0;
  await assert.rejects(watchVisualSearch(async()=>{calls++;return snapshot([],1);},
    {signal:controller.signal,onProgress:()=>{},wait:async()=>controller.abort()}),{name:'AbortError'});
  assert.equal(calls,1);
  let clock=0;
  const pending = await watchVisualSearch(async()=>snapshot([],1),{onProgress:()=>{},now:()=>clock,
    wait:async()=>{clock+=1000;},maxWaitMs:1000});
  assert.equal(pending.search.visual.watchPaused,true);
  const complete = await watchVisualSearch(async()=>snapshot([1],0),{onProgress:()=>{}});
  assert.equal(complete.search.visual.watchPaused,undefined);
});

test('verification stops at its deadline without fetching after the final wait', async () => {
  let clock = 0;
  let calls = 0;
  const waits = [];
  const result = await watchVisualSearch(async () => {
    calls++;
    return snapshot([1], 1);
  }, {
    onProgress() {},
    now: () => clock,
    maxWaitMs: 1500,
    wait: async ms => { waits.push(ms); clock += ms; },
  });
  assert.deepEqual(waits, [1000, 500]);
  assert.equal(calls, 2);
  assert.deepEqual(result.list, [{ id: 1 }]);
  assert.equal(result.search.visual.watchPaused, true);
});

test('temporary refresh failures retry, but revoked authorization stops immediately',async()=>{
  let calls=0;
  const result=await watchVisualSearch(async()=>{
    calls++;if(calls===2)throw Error('temporary');return snapshot([1],calls<3?1:0);
  },{onProgress:()=>{},wait:async()=>{}});
  assert.equal(calls,3);assert.equal(result.search.visual.pending,0);
  calls=0;
  await assert.rejects(watchVisualSearch(async()=>{
    if(++calls>1)throw Object.assign(Error('revoked'),{status:403});return snapshot([1],1);
  },{onProgress:()=>{},wait:async()=>{}}),{status:403});
  assert.equal(calls,2);
});

test('a folder disappearing during verification stops polling on the first 404',async()=>{
  let calls=0;
  await assert.rejects(watchVisualSearch(async()=>{
    if (++calls===1) return snapshot([8],1);
    throw Object.assign(Error('folder removed'), {status:404});
  }, {onProgress:()=>{},wait:async()=>{}}), {status:404});
  assert.equal(calls,2);
});

test('verification stops on a changed album scope before republishing prior rows', async () => {
  let calls = 0;
  await assert.rejects(watchVisualSearch(async () => {
    if (++calls === 1) return snapshot([1], 1);
    throw Object.assign(new Error('changed scope'), {code:'SEARCH_SCOPE_CHANGED'});
  }, {page:1, onProgress() {}, wait:async () => {}, visible:() => true}), {code:'SEARCH_SCOPE_CHANGED'});
  assert.equal(calls, 2);
});


test('album verification requests a snapshot and publishes only the full refreshed page', async () => {
  const serviceFile = path.join(__dirname, '../src/services/photoQueryService.js');
  const service = new Module(serviceFile, module);
  service.filename = serviceFile;
  const calls = [], results = [];
  const { signal } = new AbortController();
  const headers = { 'x-mamage-unit-id': '7' };
  const readerFile = path.join(__dirname, '../src/services/photoSearchStream.js');
  const reader = new Module(readerFile, module);
  reader.filename = readerFile;
  reader._compile(babel.transformSync(fs.readFileSync(readerFile, 'utf8'), { filename: readerFile,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code, readerFile);
  const imports = {
    '../utils/photoMedia': {},
    './sessionToken': { getToken: () => 'fixture', assertCurrentSession() {} },
    './photoSearchStream': reader.exports,
    './visualSearchPolling': {
      watchVisualSearch: (execute, options) => watchVisualSearch(execute, { ...options, wait: async () => {} }),
    },
    './request': {
      rewriteMediaUrlsDeep: value => value,
      async request(url, options) {
        calls.push({ url, ...options });
        const initial = calls.length === 1;
        const data = snapshot(initial ? [1] : [1, 2], initial ? 1 : 0);
        data.search.scope = { type: 'album', id: 42 };
        data.search.visual.source = 'local-person-vision';
        data.search.matchedPeople = [{ id: '91', name: '甲老师' }];
        data.list.forEach(photo => { photo.projectId = 42; });
        const { list, ...metadata } = data;
        const frames = list.map(photo => ({ type: 'results', data: { list: [photo], search: data.search } }));
        frames.push({ type: 'complete', data: metadata });
        return options.readResponse(new Response(frames.map(frame => JSON.stringify(frame)).join('\n'), {
          headers: { 'Content-Type': 'application/x-ndjson' },
        }));
      },
    },
  };
  service.require = name => {
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  };
  service._compile(babel.transformSync(fs.readFileSync(serviceFile, 'utf8'), { filename: serviceFile,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code, serviceFile);
  await service.exports.searchPhotos({ q: '甲老师穿红外套', projectId: 42, headers, signal, onProgress(event) {
    if (event.type === 'results') results.push(event.data.list.map(photo => photo.id));
  } });
  assert.deepEqual(calls.map(({ data }) => [data.projectId, data.stream, data.snapshot, data.visualPollPersonId]),
    [[42, 1, undefined, undefined], [42, 1, 1, '91']]);
  assert.ok(calls.every(call => call.signal === signal && call.headers === headers));
  assert.deepEqual(results, [[1], [1, 2]]);
});
