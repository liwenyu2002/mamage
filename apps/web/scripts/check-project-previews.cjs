const assert = require('node:assert/strict');
const babel = require('@babel/core');
const code = babel.transformFileSync(require('node:path').join(__dirname, '../src/services/projectPreviewService.js'), { presets: [require.resolve('@babel/preset-env')] }).code;
let token = 'test-a', active = 0, peak = 0, fail = false, missingEndpoint = false;
const calls = [], mod = { exports: {} };
let scopeChanged, binding;
const deferred = new Map();
function block(path) {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  deferred.set(path, { gate, started });
  return { release, requested };
}
new Function('require', 'module', 'exports', code)(name => name.endsWith('workspaceHeaders.mjs') ? require('../src/utils/workspaceHeaders.mjs') : name === './sessionToken' ? {
  getToken: () => token, tabWorkspaceHeaders: () => binding,
  subscribeSessionChange: listener => { scopeChanged = listener; },
} : {
  request: async (path, options) => {
    calls.push({ path, options }); peak = Math.max(peak, ++active);
    const pending = deferred.get(path);
    try {
      if (pending) {
        deferred.delete(path);
        pending.started(options.signal);
        await new Promise((resolve, reject) => {
          const abort = () => reject(options.signal.reason);
          options.signal.addEventListener('abort', abort, { once: true });
          pending.gate.then(() => { options.signal.removeEventListener('abort', abort); resolve(); });
        });
      } else await new Promise(resolve => setTimeout(resolve, 5));
    } finally { active--; }
    if (fail) throw new Error('test failure');
    if (missingEndpoint && path.endsWith('/previews')) { const error = new Error('not upgraded'); error.status = 404; throw error; }
    return { list: [{ id: calls.length, thumbUrl: '/test.jpg' }] };
  },
}, mod, mod.exports);
const load = mod.exports.fetchProjectPreviews;
(async () => {
  const scope = { organizationId: 2, unitId: 10 };
  const a = load(1, { scope, revision: 'v1' }), b = load(1, { scope, revision: 'v1' });
  assert.equal(a, b); await a; assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['x-mamage-unit-id'], '10');
  await load(1, { scope, revision: 'v1' }); assert.equal(calls.length, 1);
  await load(1, { scope, revision: 'v2' }); assert.equal(calls.length, 2);
  await load(1, { scope: { ...scope, unitId: 11 }, revision: 'v2' }); assert.equal(calls.length, 3);
  await Promise.all(Array.from({ length: 12 }, (_, i) => load(100 + i)));
  assert.equal(peak, 3);
  token = 'test-b'; await load(1, { scope, revision: 'v1' }); assert.equal(calls.length, 16);
  fail = true; await assert.rejects(load(999)); fail = false; await load(999);
  assert.equal(calls.length, 18);
  missingEndpoint = true; await load(1000, { scope });
  assert.equal(calls.at(-1).path, '/api/photos');
  assert.equal(mod.exports.PROJECT_PREVIEW_LIMIT, 20);
  assert.equal(calls.at(-1).options.data.limit, 21);
  assert.equal(calls.at(-1).options.headers['x-mamage-unit-id'], '10');
  const pending = load(1001, { scope });
  await new Promise(resolve => setTimeout(resolve, 1));
  const beforeChange = calls.length;
  token = 'next-fixture-account';
  await assert.rejects(pending, /PREVIEW_SESSION_CHANGED/);
  assert.equal(calls.length, beforeChange, 'An obsolete 404 cannot issue a compatibility request as the new user');
  missingEndpoint = false;

  const shared = block('/api/projects/2001/previews');
  const first = new AbortController(), second = new AbortController();
  const one = load(2001, { signal: first.signal });
  const two = load(2001, { signal: second.signal });
  const upstream = await shared.requested;
  first.abort();
  await assert.rejects(one, { name: 'AbortError' });
  assert.equal(upstream.aborted, false, 'A second subscriber still needs the same request');
  shared.release();
  assert.equal((await two).length, 1);
  assert.equal(calls.filter(call => call.path === '/api/projects/2001/previews').length, 1);

  const last = new AbortController(), keep = new AbortController(), waiting = new AbortController();
  const blocked = [2101, 2102, 2103].map(id => block(`/api/projects/${id}/previews`));
  const abandoned = load(2101, { signal: last.signal });
  const kept = load(2102, { signal: keep.signal });
  const untracked = load(2103);
  const queued = load(2104, { signal: waiting.signal });
  const signals = await Promise.all(blocked.map(item => item.requested));
  waiting.abort();
  last.abort();
  await Promise.all([assert.rejects(queued, { name: 'AbortError' }), assert.rejects(abandoned, { name: 'AbortError' })]);
  assert.equal(signals[0].aborted, true, 'The last subscriber cancels the active fetch');
  assert.equal(calls.some(call => call.path === '/api/projects/2104/previews'), false, 'Abandoned queued work never reaches fetch');
  blocked.forEach(item => item.release());
  await Promise.all([kept, untracked]);
  assert.equal(calls.some(call => call.path === '/api/projects/2104/previews'), false);
  await load(2101);
  assert.equal(calls.filter(call => call.path === '/api/projects/2101/previews').length, 2, 'Cancelled work does not seed the cache');

  const outdated = block('/api/projects/2201/previews');
  const old = assert.rejects(load(2201), /PREVIEW_WORKSPACE_CHANGED/);
  const oldSignal = await outdated.requested;
  binding = { 'x-mamage-unit-id': '18' };
  await load(2202);
  await old;
  assert.equal(oldSignal.aborted, true);
  outdated.release();

  const expired = block('/api/projects/2203/previews');
  const expiredResult = assert.rejects(load(2203), /PREVIEW_SESSION_CHANGED/);
  const expiredSignal = await expired.requested;
  token = 'refreshed-account';
  scopeChanged();
  await expiredResult;
  assert.equal(expiredSignal.aborted, true);
  expired.release();
  console.log('PASS: preview coalescing, subscriber cancellation, auth/workspace isolation, cache, retry and old-backend fallback');
})().catch(error => { console.error(error); process.exitCode = 1; });
