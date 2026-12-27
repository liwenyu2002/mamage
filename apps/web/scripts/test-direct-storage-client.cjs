const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const {test}=require('node:test');
const {createRequire}=require('node:module'),runtime=createRequire(path.resolve(__dirname,'../package.json'));
const {transformSync,parseSync,traverse,types,transformFromAstSync}=runtime('@babel/core');
function compileService(name) {
  return transformSync(fs.readFileSync(path.resolve(__dirname, '../src/services/' + name + '.js'), 'utf8'), {
    filename: name + '.js', configFile: false, babelrc: false, plugins: [runtime.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
}
const code = compileService('directStorage');
const cacheCode = compileService('directMediaCache');
const requestCode = compileService('request');
const sessionCode = compileService('sessionToken');
const deadlineModule = { exports: {} };
vm.runInNewContext(compileService('requestDeadline'), { module: deadlineModule, exports: deadlineModule.exports, AbortController, setTimeout, clearTimeout });
function fixture(handler){
 let clock=100000,token='actor-a';const calls=[],module={exports:{}};
 const cacheModule = { exports: {} };
 const requestModule={exports:{}},sessionModule={exports:{}};
 vm.runInNewContext(sessionCode,{module:sessionModule,exports:sessionModule.exports,localStorage:{getItem:()=>token}});
 // Match the browser module graph: all consumers share a single tab session.
 const requireSession = name => {
  if (name === './sessionToken') return sessionModule.exports;
  throw Error(name);
 };
 vm.runInNewContext(cacheCode, { module: cacheModule, exports: cacheModule.exports, require: requireSession, Map });
 const sandbox={module,exports:module.exports,window:{location:{protocol:'http:'}},Map,Promise,Number,Math,JSON,encodeURIComponent,AbortController,setTimeout,clearTimeout,
  Date:class extends Date{static now(){return clock;}},
  require(name) {
   if (name === '../utils/photoMedia') return require('../../server/lib/editor_shared/mediaKind.mjs');
   if (name === './directMediaCache') return cacheModule.exports;
   if (name === './request') return requestModule.exports;
   if (name === './authService') return { getToken: sessionModule.exports.getToken };
   if (name === './mediaDownload') return { createMediaDownloader: () => () => {} };
   return requireSession(name);
  },
  fetch:async(url,input)=>{calls.push({url,input});const body=await handler(url,input,{clock:()=>clock,advance:n=>{clock+=n;}});return new Response(JSON.stringify(body),{status:body.status||200,headers:{'Content-Type':'application/json'}});},
 };
 vm.runInNewContext(requestCode,{...sandbox,module:requestModule,exports:requestModule.exports,require:name=>name === './httpError.mjs' ? require('../src/services/httpError.mjs') : name === './requestDeadline' ? deadlineModule.exports : requireSession(name)});
 vm.runInNewContext(code,sandbox,{filename:'directStorage.js'});
 return{api:module.exports,calls,bind:unit=>sessionModule.exports.bindTabWorkspace({'x-mamage-unit-id':unit}),advance:n=>{clock+=n;},setToken:value=>{token=value;}};
}
test('a transient eligibility error does not disable direct downloads until the page reloads',async()=>{
 let attempts=0;const f=fixture(async url=>{if(url.endsWith('direct-status')){if(++attempts===1)throw Error('temporary network');return{eligible:true};}return{url:'http://storage/fresh',expiresIn:60};});
 assert.equal((await f.api.getDirectStorageStatus()).eligible,false);
 assert.equal(await f.api.getDirectMediaUrl(1,'original',{download:true}),'http://storage/fresh');assert.equal(attempts,2);
});
test('signature cache lifetime includes time spent waiting for the signing API',async()=>{
 let signed=0;const f=fixture(async(url,_input,time)=>{if(url.endsWith('direct-status'))return{eligible:true};if(++signed===1)time.advance(45000);return{url:'http://storage/'+signed,expiresIn:60};});
 await f.api.getDirectMediaUrl(1,'original',{download:true});await f.api.getDirectMediaUrl(1,'original',{download:true});assert.equal(signed,2);
});
test('short advertised lifetimes are not silently inflated to a minute',async()=>{
 let signed=0;const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:10});
 await f.api.getDirectMediaUrl(1);f.advance(12000);await f.api.getDirectMediaUrl(1);assert.equal(signed,2);
});
test('a signature whose lifetime ended in flight is never returned or cached', async () => {
  let signs = 0;
  const f = fixture(async (url, _input, time) => {
    if (url.endsWith('direct-status')) return { eligible: true };
    if (++signs === 1) time.advance(1200);
    return { url: 'http://storage/' + signs, expiresIn: 1 };
  });
  assert.equal(await f.api.getDirectMediaUrl(11), null);
  assert.equal(await f.api.getDirectMediaUrl(11), 'http://storage/2');
});
test('forceRefresh bypasses a cached signed link',async()=>{
 let signed=0;const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:900});
 await f.api.getDirectMediaUrl(1);assert.equal(await f.api.getDirectMediaUrl(1,'original',{forceRefresh:true}),'http://storage/2');
});
test('untouched original links never reuse the saved-edit cache entry',async()=>{
 let signed=0;const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:900});
 assert.equal(await f.api.getDirectMediaUrl(1,'original',{download:true}),'http://storage/1');
 assert.equal(await f.api.getDirectMediaUrl(1,'original',{download:true,original:true}),'http://storage/2');
 assert.equal(await f.api.getDirectMediaUrl(1,'original',{download:true}),'http://storage/1');
 assert.equal(await f.api.getDirectMediaUrl(1,'original',{download:true,original:true}),'http://storage/2');
 assert.deepEqual(f.calls.filter(c=>c.url.includes('direct-url')).map(c=>new URL(c.url,'http://local').searchParams.get('original')),['0','1']);
 assert.equal(signed,2);
});
test('cached authorization results do not cross account changes',async()=>{
 let signed=0;const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:900});
 await f.api.getDirectMediaUrl(1);f.setToken('actor-b');assert.equal(await f.api.getDirectMediaUrl(1),'http://storage/2');
 assert.ok(f.calls.filter(c=>c.url.includes('direct-url')).at(-1).input.headers.Authorization.endsWith('actor-b'));
});
test('signing and eligibility requests bypass HTTP caches',async()=>{
 const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/fresh',expiresIn:60});
 await f.api.getDirectMediaUrl(1);assert.ok(f.calls.every(c=>c.input.cache==='no-store'));
});
test('concurrent reads share one signing request instead of creating a burst',async()=>{
 let signed=0;const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:900});
 const urls=await Promise.all(Array.from({length:10},()=>f.api.getDirectMediaUrl(1)));
 assert.equal(signed,1);assert.ok(urls.every(url=>url==='http://storage/1'));
});
test('a late signing response from the previous account cannot repopulate the cache',async()=>{
 let release,signed=0;
 const f=fixture(async url=>{if(url.endsWith('direct-status'))return{eligible:true};if(++signed===1)return new Promise(resolve=>{release=()=>resolve({url:'http://storage/old',expiresIn:900});});return{url:'http://storage/new',expiresIn:900};});
 const old=f.api.getDirectMediaUrl(1);await new Promise(resolve=>setImmediate(resolve));
 f.setToken('actor-b');assert.equal(await f.api.getDirectMediaUrl(1),'http://storage/new');release();assert.equal(await old,null);
 assert.equal(await f.api.getDirectMediaUrl(1),'http://storage/new');assert.equal(signed,2);
});
const workspaceCode = compileService('workspaceService');
function workspaceFixture(handler) {
  let token = 'actor-a', clears = 0;
  const calls = [], session = { exports: {} }, module = { exports: {} };
  vm.runInNewContext(sessionCode, { module: session, exports: session.exports,
    localStorage: { getItem: () => token, setItem: (_, value) => { token = value; } } });
  vm.runInNewContext(workspaceCode, { module, exports: module.exports, AbortController, require(name) {
    if (name === './sessionToken') return session.exports;
    if (name === '../utils/recordId') return require('../src/utils/recordId.js');
    if (name === './request') return { request: async (path, options) => {
      calls.push({ path, ...options });
      return handler(path, options);
    } };
    if (name === './directMediaCache') return { clearDirectMediaUrlCache: () => { clears++; } };
    throw Error(name);
  } });
  return { calls, setActiveWorkspace: module.exports.setActiveWorkspace, setToken: session.exports.setToken,
    get clears() { return clears; } };
}

test('changing the active workspace clears signed links only after the server accepts the switch', async () => {
  let allowed = true;
  const f = workspaceFixture(() => { if (!allowed) throw Error('forbidden'); return { ok: true }; });
  await f.setActiveWorkspace(2);
  assert.equal(f.clears, 1);
  allowed = false;
  await assert.rejects(f.setActiveWorkspace(3), /forbidden/);
  assert.equal(f.clears, 1);
  assert.deepEqual(f.calls.map(call => call.method), ['POST', 'POST']);
});

test('切组回包超时只按账号复查一次，确认数字组或历史相册后清缓存', async () => {
  for (const [target, activeUnitId, expected] of [[22, '22', 22], ['22', 22, 22], [null, null, null], ['legacy', null, null]]) {
    const f = workspaceFixture((path, options) => {
      if (options.method === 'POST') throw Object.assign(Error('timeout'), { status: 408 });
      return { enabled: true, activeUnitId };
    });
    const result = await f.setActiveWorkspace(target);
    assert.equal(result.activeUnitId, expected);
    assert.equal(f.clears, 1);
    assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.path, call.accountWorkspace]),
      [['POST', '/api/workspaces/active', true], ['GET', '/api/workspaces', true]]);
    assert.equal(f.calls[0].data.unitId, expected);
    assert.equal(f.calls[0].timeoutMs, 10000);
    assert.equal(f.calls[1].cache, 'no-store');
    assert.ok(f.calls[1].timeoutMs > 0 && f.calls[1].timeoutMs <= 3000);
  }
});

test('复查失败、组不匹配或未明确启用时保留原始 408 和缓存', async () => {
  for (const [target, reply] of [[22, { enabled: true, activeUnitId: 21 }], [22, { activeUnitId: 22 }],
    [22, { enabled: 'true', activeUnitId: 22 }], [null, { enabled: false, activeUnitId: null }],
    [null, { enabled: true }], [null, { enabled: true, activeUnitId: 0 }], [1, { enabled: true, activeUnitId: true }],
    [22, Object.assign(Error('unavailable'), { status: 503 })], [22, Object.assign(Error('read timeout'), { status: 408 })]]) {
    const timeout = Object.assign(Error('write timeout'), { status: 408 });
    const f = workspaceFixture((path, options) => {
      if (options.method === 'POST') throw timeout;
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await assert.rejects(f.setActiveWorkspace(target), error => error === timeout);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['POST', 'GET']);
    assert.equal(f.clears, 0);
  }
});

test('取消产生的 408 或切号后才收到的 408 不发复查', async () => {
  for (const cause of ['abort', 'account']) {
    const caller = new AbortController();
    const f = workspaceFixture(() => {
      if (cause === 'abort') caller.abort();
      else f.setToken('actor-b');
      throw Object.assign(Error('interrupted'), { status: 408, name: cause === 'abort' ? 'AbortError' : 'Error' });
    });
    await assert.rejects(f.setActiveWorkspace(22, { signal: caller.signal }),
      error => cause === 'abort' ? error.name === 'AbortError' : error.code === 'AUTH_SESSION_CHANGED');
    assert.deepEqual(f.calls.map(call => call.method), ['POST']);
    assert.equal(f.clears, 0);
  }
});

test('取消或切号会中止切组请求，不让迟到的成功回执清缓存', async () => {
  for (const phase of ['POST', 'GET']) for (const cause of ['abort', 'account']) {
    const caller = new AbortController(), pending = Promise.withResolvers(), started = Promise.withResolvers();
    const f = workspaceFixture((path, options) => {
      if ((options.method || 'GET') !== phase) throw Object.assign(Error('timeout'), { status: 408 });
      started.resolve(options.signal);
      return pending.promise;
    });
    const result = f.setActiveWorkspace(22, { signal: caller.signal });
    const signal = await started.promise;
    if (cause === 'abort') caller.abort();
    else f.setToken('actor-b');
    pending.resolve({ enabled: true, activeUnitId: 22 });
    await assert.rejects(result, error => cause === 'abort' ? error.name === 'AbortError' : error.code === 'AUTH_SESSION_CHANGED');
    assert.equal(signal.aborted, true);
    assert.equal(f.calls.length, phase === 'POST' ? 1 : 2);
    assert.equal(f.clears, 0);
  }
});
test('opening or saving a photo edit clears signed links through the page actual imports',async()=>{
 let signed=0;
 const f=fixture(async url=>url.endsWith('direct-status')?{eligible:true}:{url:'http://storage/'+(++signed),expiresIn:900});
 assert.equal(await f.api.getDirectMediaUrl(11),'http://storage/1');
 const ast=parseSync(fs.readFileSync(path.resolve(__dirname,'../src/ProjectDetail.jsx'),'utf8'),{
  filename:'ProjectDetail.jsx',configFile:false,babelrc:false,parserOpts:{plugins:['jsx']},
 });
 let callback;
 traverse(ast,{VariableDeclarator(p){if(p.node.id.name==='patchPhotoAdjustmentState')callback=p.node.init.arguments[0];}});
 assert.ok(callback,'the edit state callback exists');
 const bindings={};
 for(const item of ast.program.body.filter(n=>n.type==='ImportDeclaration'&&n.source.value==='./services/directStorage')){
  for(const spec of item.specifiers)bindings[spec.local.name]=f.api[spec.imported.name];
 }
 const photos=[{id:11,url:'/old.jpg',thumbUrl:'/old-thumb.jpg'},{id:12,url:'/other.jpg'}];
 const state={metas:photos,adjustments:{},remembered:[]};
 let denied=true;
 const sandbox={...bindings,isGalleryDenied:()=>denied,normalizePhotoAdjustments:value=>value,
  rememberPhotoMetadata:rows=>state.remembered.push(...rows),
  reconcileGalleryRows:(ids,update)=>{state.metas=state.metas.map(photo=>ids.includes(photo.id)?update(photo):photo);},
  setPhotoAdjustmentsMap:update=>{state.adjustments=update(state.adjustments);},encodeURIComponent};
 const extracted=transformFromAstSync(types.file(types.program([
  types.variableDeclaration('const',[types.variableDeclarator(types.identifier('patchPhotoAdjustmentState'),callback)]),
 ])),null,{configFile:false,babelrc:false}).code;
 vm.runInNewContext(extracted+'\nglobalThis.patchPhotoAdjustmentState=patchPhotoAdjustmentState;',sandbox);
 sandbox.patchPhotoAdjustmentState(11,{version:2,exposure:1},{url:'/late.jpg',editRevision:'revoked'});
 assert.equal(state.metas,photos,'late response must not reinsert media after access was withdrawn');
 assert.equal(state.remembered.length,0);
 assert.deepEqual(state.adjustments,{});
 assert.equal(await f.api.getDirectMediaUrl(11),'http://storage/1');
 denied=false;
 sandbox.patchPhotoAdjustmentState(11,{version:3,exposure:0.7},{url:'/edited.jpg',thumbUrl:'/edited-thumb.jpg',editRevision:'new-revision'});
 assert.equal(await f.api.getDirectMediaUrl(11),'http://storage/2','the signed URL is regenerated after an edit');
 assert.equal(state.metas[0].thumbSrc,'/edited-thumb.jpg?edit=new-revision');
 assert.equal(state.remembered[0].url,'/edited.jpg?edit=new-revision');
 assert.equal(state.metas[1],photos[1]);
 assert.equal(state.metas[0].adjustments.exposure,0.7);
});

test('viewer signing separates actor, organization and displayed workspace, and sends that workspace explicitly', async () => {
  let signs = 0;
  const f = fixture(async url => url.endsWith('direct-status') ? { eligible: true }
    : { url: 'http://storage/' + ++signs, expiresIn: 60 });
  f.bind('5');
  const first = { userId: 7, organizationId: 3, unit: '5' };
  const scoped = scope => f.api.getDirectMediaLease(11, 'thumb', { scope });
  const initial = await scoped(first);
  assert.equal(await scoped(first), initial);
  assert.notEqual(await scoped({ ...first, userId: 8 }), initial);
  assert.notEqual(await scoped({ ...first, organizationId: 4 }), initial);
  assert.notEqual(await scoped({ ...first, unit: '6' }), initial);
  assert.equal(signs, 4);
  assert.deepEqual(f.calls.filter(call => call.url.includes('direct-url')).map(call => call.input.headers['x-mamage-unit-id']),
    ['5', '5', '5', '6']);
  f.bind('6');
  assert.equal(initial.isCurrent(), false);
  f.setToken('actor-b');
  assert.notEqual(await scoped(first), initial);
  assert.equal(f.calls.at(-1).input.headers.Authorization, 'Bearer actor-b');
});

test('a scoped signer denial invalidates cached viewer leases and late results in the same scope', async () => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const scope = { userId: 7, organizationId: 3, unit: '5' };
  const f = fixture(async url => {
    if (url.endsWith('direct-status')) return { eligible: true };
    if (url.includes('/13/')) return { status: 403, error: 'revoked' };
    if (url.includes('/12/')) { started.resolve(); return held.promise; }
    return { url: 'http://storage/1', expiresIn: 60 };
  });
  const lease = await f.api.getDirectMediaLease(11, 'thumb', { scope });
  const old = f.api.getDirectMediaLease(12, 'thumb', { scope });
  await started.promise;
  try {
    await assert.rejects(f.api.getDirectMediaLease(13, 'thumb', { scope }), error => error.status === 403);
    assert.equal(lease.isCurrent(), false);
  } finally { held.resolve({ url: 'http://storage/late', expiresIn: 60 }); }
  assert.equal(await old, null);
});

test('switching the displayed workspace requests a fresh signed media URL even with the same login and photo ID', async () => {
  const f = fixture(async (url, request) => url.endsWith('direct-status') ? {eligible:true}
    : {url:'http://storage/unit-' + request.headers['x-mamage-unit-id'], expiresIn:900});
  f.bind('8');
  assert.equal(await f.api.getDirectMediaUrl('4'), 'http://storage/unit-8');
  f.bind('legacy');
  assert.equal(await f.api.getDirectMediaUrl('4'), 'http://storage/unit-legacy');
  assert.equal(f.calls.filter(call => call.url.includes('direct-url')).length, 2);
});
