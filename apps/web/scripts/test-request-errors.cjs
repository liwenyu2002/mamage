const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const vm = require('node:vm');
const { transformFileSync } = require('@babel/core');

const code = transformFileSync(path.join(__dirname, '../src/services/request.js'), {
  configFile: false, babelrc: false,
  plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
}).code;
const sessionCode = transformFileSync(path.join(__dirname, '../src/services/sessionToken.js'), {
  configFile:false, babelrc:false, plugins:[require.resolve('@babel/plugin-transform-modules-commonjs')],
}).code;
const deadlineCode = transformFileSync(path.join(__dirname, '../src/services/requestDeadline.js'), {
  configFile: false, babelrc: false, plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
}).code;
const deadlineModule = { exports: {} };
vm.runInNewContext(deadlineCode, { module: deadlineModule, exports: deadlineModule.exports, AbortController, setTimeout, clearTimeout });
function sessionTokens(localStorage) {
  const module = {exports:{}};
  vm.runInNewContext(sessionCode, {module, exports:module.exports, localStorage});
  return module.exports;
}
const html = '<html><head><title>502 Bad Gateway</title></head><body>nginx/1.28.2</body></html>';
function fixture(handler, browser = { location: { hostname: 'localhost', host: 'localhost' } }, getToken = () => 'fixture-token') {
  const module = { exports: {} }, calls = [];
  const session = sessionTokens({getItem:getToken});
  vm.runInNewContext(code, {
    module, exports: module.exports, AbortController, FormData, URLSearchParams,
    setTimeout, clearTimeout,
    window: browser,
    require(name) { if (name === './httpError.mjs') return require('../src/services/httpError.mjs'); if (name === './requestDeadline') return deadlineModule.exports; assert.equal(name, './sessionToken'); return session; },
    fetch: async (url, options) => { calls.push({ url, options }); return handler(url, options, calls.length); },
  });
  return { api: module.exports, request: module.exports.request, calls, session };
}
const response = (body, status = 200, contentType = 'application/json') =>
  new Response(body, { status, headers: { 'Content-Type': contentType } });

test('GET with an empty filter never sends a request body', async () => {
  const { request, calls } = fixture(() => response('{"items":[]}'));
  await request('/api/operations/library-transfers', { data: {} });
  assert.equal(calls[0].options.body, undefined);
  assert.ok(calls[0].url.endsWith('/api/operations/library-transfers'));
});

test('native ZIP tickets and navigation use the same configured API base', async () => {
  const browser = { location: { hostname:'station', host:'station' }, __MAMAGE_API_BASE__: 'http://intranet.invalid/gallery/' };
  const transport = fixture(() => response(JSON.stringify({ ticket: 'synthetic / ticket' })), browser);
  const code = transformFileSync(path.join(__dirname, '../src/services/zipDownload.js'), {
    configFile:false, babelrc:false, plugins:[require.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
  let clicked;
  const anchor = { click() { clicked = this.href; }, remove() {} };
  const module = {exports:{}};
  vm.runInNewContext(code, {module, exports:module.exports, document:{createElement:()=>anchor,body:{appendChild(){}}},
    require(name) {
      if (name === './request') return transport.api;
      assert.equal(name, './sessionToken');
      return transport.session;
    }});
  await module.exports.startNativeZipDownload({photoIds:[1,2], zipName:'News.zip'});
  assert.equal(transport.calls[0].url,'http://intranet.invalid/gallery/api/photos/zip-ticket');
  assert.equal(clicked,'http://intranet.invalid/gallery/api/photos/zip?ticket=synthetic%20%2F%20ticket');
  assert.equal(anchor.download,'News.zip');
});

test('changing accounts retires a running batch download and clears the visible file list', async () => {
  const tokens = new Map([['mamage_jwt_token','editor-a']]);
  const storage = {getItem:key=>tokens.get(key) || null,setItem:(key,value)=>tokens.set(key,value),removeItem:key=>tokens.delete(key)};
  const storageListeners = new Map();
  const window = {localStorage:storage,addEventListener:(key,fn)=>storageListeners.set(key,fn),removeEventListener:key=>storageListeners.delete(key)};
  const session = {exports:{}};
  vm.runInNewContext(sessionCode,{module:session,exports:session.exports,localStorage:storage,window});
  const source = transformFileSync(path.join(__dirname, '../src/services/batchVideoDownload.js'), {
    configFile:false,babelrc:false,plugins:[require.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
  const module = {exports:{}};
  const queue = require('../src/services/videoDownloadQueue.js');
  let release, activeSignal, handoffs = 0;
  vm.runInNewContext(source,{module,exports:module.exports,window,require(name) {
    if (name === './sessionToken') return session.exports;
    if (name === './videoDownloadQueue') return queue;
    if (name === './transferStore') return { getStationScopeKey: () => 'test-station' };
    if (name === '../utils/workspaceHeaders.mjs') return require('../src/utils/workspaceHeaders.mjs');
    if (name === './zipDownload') return {startNativeZipDownload: () => { handoffs++; }};
    assert.equal(name,'./request');
    return {request:(_path,options)=>{activeSignal = options.signal;return new Promise(resolve=>{release=resolve;});}};
  }});
  for (const nextToken of ['editor-b','editor-c']) {
    const previous = module.exports.getBatchVideoDownload();
    const packing = previous.start([21], { forceZip:true });
    assert.ok(previous.getSnapshot());
    if (nextToken === 'editor-b') session.exports.setToken(nextToken);
    else { storage.setItem('mamage_jwt_token',nextToken); storageListeners.get('storage')({storageArea:storage,key:'mamage_jwt_token'}); }
    assert.ok(activeSignal.aborted);
    const current = module.exports.getBatchVideoDownload();
    assert.notEqual(current,previous);
    assert.equal(current.getSnapshot(),null);
    release({items:[{id:21,name:'first-editor.mp4',size:4}],totalBytes:4});
    await packing;
    assert.equal(current.getSnapshot(),null);
    assert.equal(handoffs,0);
  }
});

test('overlay and tone readers share transport, isolate deadlines, and discard superseded results', async () => {
  const source = transformFileSync(path.join(__dirname, '../src/services/photoFaceRead.js'), {
    configFile:false, babelrc:false, plugins:[require.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
  const module = {exports:{}};
  vm.runInNewContext(source, {module, exports:module.exports, AbortController});
  const jobs = [];
  const store = module.exports.createPhotoFaceRead((id, signal) => new Promise((resolve, reject) => jobs.push({ id, signal, resolve, reject })));
  const tone = new AbortController(), overlay = new AbortController();
  const first = store.read('123', tone.signal);
  const other = store.read('123', overlay.signal);
  assert.equal(jobs.length, 1);
  tone.abort();
  await assert.rejects(first, {name:'AbortError'});
  assert.equal(jobs[0].signal.aborted, false);
  store.invalidate(['123']);
  await assert.rejects(other, {name:'AbortError'});
  assert.equal(jobs[0].signal.aborted, true);

  const embedded = () => ['old name'];
  assert.deepEqual(await store.read('456', undefined, embedded), ['old name']);
  const fresh = store.read('123', undefined, embedded);
  assert.equal(jobs.length, 2);
  jobs[0].resolve(['obsolete late response']);
  const same = store.read('123', undefined, embedded);
  jobs[1].resolve(['corrected name']);
  assert.deepEqual(await Promise.all([fresh, same]), [['corrected name'], ['corrected name']]);
  assert.equal(jobs.length, 2);

  store.invalidate();
  const last = new AbortController();
  const cancelled = store.read('456', last.signal, embedded);
  assert.equal(jobs.length, 3);
  last.abort();
  await assert.rejects(cancelled, {name:'AbortError'});
  assert.equal(jobs[2].signal.aborted, true, 'Last consumer releases transport');
  jobs[2].reject(new Error('late transport failure'));
  const retry = store.read('456', null, embedded);
  jobs[3].reject(new Error('unavailable'));
  await assert.rejects(retry, /unavailable/);
  const recovered = store.read('456',null,embedded);
  jobs[4].resolve([]);
  assert.deepEqual(await recovered, []);
});

test('an upstream HTML error is never shown as the user-facing message', async () => {
  const f = fixture(() => response(html, 502, 'text/html'));
  await assert.rejects(f.request('/api/external-imports/jobs'), error => {
    assert.equal(error.status, 502);
    assert.equal(error.body, html, 'Keep diagnostic and machine-readable body compatibility');
    assert.doesNotMatch(error.message, /<|nginx|Bad Gateway/);
    assert.match(error.message, /服务/);
    return true;
  });
  assert.equal(f.calls.length, 1, 'Retry is opt-in');
});

test('plain-text infrastructure details and JSON-wrapped HTML are also hidden', async () => {
  for (const [body, type] of [['upstream internal-host:8080 refused', 'text/plain'],
    [JSON.stringify({ message: html }), 'application/json']]) {
    const f = fixture(() => response(body, 503, type));
    await assert.rejects(f.request('/api/example'), error => {
      assert.doesNotMatch(error.message, /internal-host|nginx|<|upstream/); return true;
    });
  }
});

test('business JSON errors retain their messages, status and body', async () => {
  const body = JSON.stringify({ error: 'FOLDER_DEPTH_LIMIT', maxDepth: 4 });
  const f = fixture(() => response(body, 409));
  await assert.rejects(f.request('/api/folder'), error => {
    assert.equal(error.message, 'FOLDER_DEPTH_LIMIT');
    assert.equal(error.status, 409); assert.equal(error.body, body); return true;
  });
});

test('opted-in reads recover once from a gateway error without changing auth or URL', async () => {
  const f = fixture((_url, _options, count) => count === 1
    ? response(html, 502, 'text/html') : response('{"jobs":[]}'));
  const data = await f.request('/api/external-imports/jobs', { data: { projectId: 76 }, retryGateway: true, timeoutMs: 2000 });
  assert.equal(data.jobs.length, 0); assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.url === '/api/external-imports/jobs?projectId=76'
    && call.options.headers.Authorization === 'Bearer fixture-token'));
});

test('gateway retry is bounded and never repeats writes, denied reads or stream consumers', async () => {
  for (const [options, status, expected] of [[{ retryGateway: true }, 504, 2],
    [{ retryGateway: true, method: 'POST', data: { action: 'resume' } }, 502, 1],
    [{ retryGateway: true, readResponse: () => assert.fail('No response body on error') }, 502, 1],
    [{ retryGateway: true }, 403, 1], [{ retryGateway: true }, 429, 1]]) {
    const f = fixture(() => response(html, status, 'text/html'));
    await assert.rejects(f.request('/api/example', options), error => error.status === status);
    assert.equal(f.calls.length, expected);
  }
});

test('cancellation or timeout during retry delay does not send a second request', async () => {
  for (const timeout of [false, true]) {
    const controller = new AbortController();
    const f = fixture(() => {
      if (!timeout) setTimeout(() => controller.abort(), 10);
      return response(html, 502, 'text/html');
    });
    await assert.rejects(f.request('/api/example', { retryGateway: true,
      ...(timeout ? { timeoutMs: 10 } : { signal: controller.signal }) }), error => error.status === 408);
    assert.equal(f.calls.length, 1);
  }
});

test('successful streaming response is consumed exactly once and never replayed', async () => {
  const f = fixture(() => response('partial', 200, 'application/x-ndjson'));
  let reads = 0;
  await assert.rejects(f.request('/api/search', { retryGateway: true, readResponse: async () => {
    reads++; throw Error('interrupted stream');
  } }), /interrupted stream/);
  assert.equal(reads, 1); assert.equal(f.calls.length, 1);
});

test('caller cancellation stays effective when a deadline is set, including before fetch and during retry', async () => {
  for (const alreadyAborted of [true, false]) {
    const caller = new AbortController();
    if (alreadyAborted) caller.abort();
    const f = fixture((_url, { signal }) => {
      if (signal.aborted) throw signal.reason;
      setTimeout(() => caller.abort(), 5);
      return response(html, 502, 'text/html');
    });
    await assert.rejects(f.request('/api/example', { signal: caller.signal, timeoutMs: 200, retryGateway: true }),
      error => error.name === 'AbortError' && error.status === 408 && /取消/.test(error.message));
    assert.ok(f.calls.length <= 1);
  }
});

test('a deadline applies to the response body and leaves the caller signal usable', async () => {
  const caller = new AbortController();
  const f = fixture((_url, { signal }) => ({
    ok: true, headers: new Headers({ 'content-type': 'application/json' }),
    json: () => new Promise((resolve, reject) => {
      const fallback = setTimeout(() => resolve({ late: true }), 100);
      signal.addEventListener('abort', () => { clearTimeout(fallback); reject(signal.reason); }, { once: true });
    }),
  }));
  await assert.rejects(f.request('/api/photos/11', { signal: caller.signal, timeoutMs: 15 }),
    error => error.status === 408 && /超时/.test(error.message));
  assert.equal(caller.signal.aborted, false);
});


test('an old account response cannot be delivered or retried as another account', async () => {
  for (const status of [200, 401, 502]) {
    let token = 'first', finish;
    const f = fixture(() => new Promise(resolve => { finish = resolve; }), undefined, () => token);
    const read = f.request('/api/photos/11', { retryGateway: true });
    token = 'second';
    finish(response('{}', status));
    await assert.rejects(read, error => error.code === 'AUTH_SESSION_CHANGED');
    assert.equal(f.calls.length, 1);
  }
});

test('explicit API keys take precedence and opt-in diagnostics only record request timing and route family', async () => {
  const browser = { location: { hostname: 'localhost', host: 'localhost' }, __MAMAGE_LOG_REQUESTS: true };
  const f = fixture(() => response('{}'), browser);
  await f.request('/api/photos/11?private=fixture', { method: 'PATCH',
    headers: { authorization: 'custom-fixture' }, data: { description: 'fixture-caption' } });
  assert.equal(f.calls[0].options.headers.authorization, 'custom-fixture');
  assert.equal(f.calls[0].options.headers.Authorization, undefined);
  assert.deepEqual(Object.keys(browser.__MAMAGE_POST_LOGS[0]).sort(), ['durationMs','method','resource','status','time']);
  assert.equal(browser.__MAMAGE_POST_LOGS[0].resource, 'photos');
  assert.doesNotMatch(JSON.stringify(browser.__MAMAGE_POST_LOGS), /fixture|private|description/);
});

test('late profile responses cannot clear the new login or replace its permissions', async () => {
  const authCode = transformFileSync(path.join(__dirname, '../src/services/authService.js'), {
    configFile: false, babelrc: false, plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
  for (const status of [200,401]) {
    const module = { exports: {} }, tokens = new Map([['mamage_jwt_token', 'first']]), grants = [];
    let finish;
    vm.runInNewContext(authCode, {
      module, exports: module.exports, FormData, console,
      localStorage: { getItem: key => tokens.get(key), removeItem: key => tokens.delete(key) },
      fetch: () => new Promise(resolve => { finish = resolve; }),
      require(name) {
        if (name === './sessionToken') return sessionTokens({getItem:key => tokens.get(key), removeItem:key => tokens.delete(key)});
        return name.endsWith('permissionStore')
        ? { setPermissions: permissions => grants.push(permissions), clearPermissions: () => grants.push([]) } : {}; },
    });
    const old = module.exports.me();
    tokens.set('mamage_jwt_token', 'second');
    finish(response('{"permissions":["previous-role"]}', status));
    await assert.rejects(old, error => error.code === 'AUTH_SESSION_CHANGED');
    assert.equal(tokens.get('mamage_jwt_token'), 'second');
    assert.deepEqual(grants, []);
  }
});

test('a tab workspace follows its login and cleanup cannot discard a later binding', () => {
  let token = 'fixture-a';
  const session = sessionTokens({getItem:() => token});
  const leave = session.bindTabWorkspace({'x-mamage-unit-id':'7'});
  const close = session.bindTabWorkspace({'x-mamage-unit-id':'legacy'});
  leave();
  assert.equal(session.tabWorkspaceHeaders(token)['x-mamage-unit-id'], 'legacy');
  token = 'fixture-b';
  assert.equal(session.tabWorkspaceHeaders(token), undefined);
  close();
  assert.equal(session.tabWorkspaceHeaders('fixture-a'), undefined);
});

test('scoped API, explicit cross-unit operations, public demo and account selection use their intended headers', async () => {
  const {request, calls, session} = fixture(() => response('{}'));
  session.bindTabWorkspace({'x-mamage-unit-id':'3'});
  await request('/api/projects/list');
  await request('/api/photos/search', {headers:{'X-Mamage-Unit-Id':'4'}});
  await request('/api/projects/list', {data:{demo:1}});
  await request('/api/workspaces/active', {method:'POST', accountWorkspace:true, data:{unitId:4}});
  await request('/api/projects/list', {headers:{Authorization:'Bearer separate-fixture'}});
  assert.deepEqual(calls.map(call => Object.entries(call.options.headers)
    .filter(([name]) => name.toLowerCase() === 'x-mamage-unit-id').map(([,value]) => value)), [['3'],['4'],[],[],[]]);
});
