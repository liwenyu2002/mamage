const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('@babel/core');

function loadClient(relative, imports, globals = {}) {
  const filename = path.resolve(__dirname, '../src', relative);
  const source = readFileSync(filename, 'utf8').replace('import.meta.url', JSON.stringify('file:///fixture'));
  const { code } = transformSync(source, {
    filename, configFile: false, babelrc: false,
    plugins: [require.resolve('@babel/plugin-transform-react-jsx'), require.resolve('@babel/plugin-transform-modules-commonjs')],
  });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, URLSearchParams, ...globals,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Missing fixture import: ${name}`);
      return imports[name];
    },
  }, { filename });
  return module.exports;
}

function toneFixture() {
  const session = loadClient('services/sessionToken.js', {}, {
    localStorage: { getItem: () => 'fixture-session' },
  });
  const calls = [], revoked = [];
  const browser = { __MAMAGE_API_BASE__: 'https://api.fixture.invalid/gallery/' };
  let engine = 'mamage-tone-v3-srgb';
  const transport = loadClient('services/request.js', {
    './httpError.mjs': require('../src/services/httpError.mjs'),
    './requestDeadline': require('../src/services/requestDeadline.js'),
    './sessionToken': session,
  }, {
    window: browser,
    fetch: async (url, options) => {
      calls.push({ url, options });
      const unit = options.headers['x-mamage-unit-id'] ?? '22';
      return new Response(unit, { headers: {
        'X-MaMage-Tone-Engine': engine, 'X-MaMage-Source-Width': '5000', 'X-MaMage-Source-Height': '3300',
      } });
    },
  });
  const tone = loadClient('ProjectTonePreview.jsx', {
    react: {},
    './services/sessionToken': session,
    './services/request': transport,
    './ui/icons': {},
    './ui/useDeferredComponent': {},
    './utils/photoGeometry': {},
    './utils/photoAdjustments': {
      getToneAdjustmentKey: JSON.stringify,
      normalizePhotoAdjustments: value => value,
      loadTonePixels: async (url, { signal }) => {
        assert.equal(url, 'blob:fixture');
        signal.throwIfAborted();
        return { width: 1280, height: 845, naturalWidth: 1280, naturalHeight: 845, data: new Uint8ClampedArray(4) };
      },
    },
  }, {
    URL: {
      createObjectURL(blob) {
        assert.ok(blob instanceof Blob);
        return 'blob:fixture';
      },
      revokeObjectURL: url => revoked.push(url),
    },
  });
  return { tone, session, calls, revoked, useOldEngine: () => { engine = 'legacy'; } };
}

test('interactive tone preview preserves the tab unit, cancellation and original dimensions', async () => {
  const { tone, session, calls, revoked } = toneFixture();
  session.bindTabWorkspace({ 'x-mamage-unit-id': '11' });
  const { signal } = new AbortController();
  const pixels = await tone.requestWorkingTonePixels(123, { maxSize: 1280, signal });
  assert.deepEqual([pixels.width, pixels.height, pixels.naturalWidth, pixels.naturalHeight], [1280, 845, 5000, 3300]);
  assert.deepEqual(revoked, ['blob:fixture']);
  assert.equal(calls[0].url, 'https://api.fixture.invalid/gallery/api/photos/123/pixel-source?variant=working&maxSize=1280');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fixture-session');
  assert.equal(calls[0].options.headers['x-mamage-unit-id'], '11');
  assert.equal(calls[0].options.signal, signal);
});

test('rendered downloads and thumbnail cache use the current workspace', async () => {
  const { tone, session, calls, useOldEngine } = toneFixture();
  const adjustments = { version: 3, exposure: 0.4 };
  session.bindTabWorkspace({ 'x-mamage-unit-id': '11' });
  assert.equal(await (await tone.requestRenderedToneBlob(123, adjustments)).text(), '11');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].url, 'https://api.fixture.invalid/gallery/api/photos/123/rendered');
  assert.equal(JSON.parse(calls[0].options.body).fullResolution, true);

  const thumb = { variant: 'thumb', cache: true };
  const first = await tone.requestRenderedToneBlob(123, adjustments, thumb);
  assert.equal(await tone.requestRenderedToneBlob(123, adjustments, thumb), first);
  session.bindTabWorkspace({ 'x-mamage-unit-id': '22' });
  assert.equal(await (await tone.requestRenderedToneBlob(123, adjustments, thumb)).text(), '22');
  assert.equal(calls.length, 3);
  useOldEngine();
  await assert.rejects(tone.requestRenderedToneBlob(123, adjustments), /尚不支持新版调色/);
});

function photoService(request) {
  return loadClient('services/photoService.js', {
    './httpError.mjs': {},
    './requestDeadline': {},
    './uploadReceipt': {},
    '../../../server/lib/editor_shared/mapConcurrent.mjs': {},
    './sessionToken': {},
    './request': { request },
    './photoQueryService': {},
    '../utils/clientRequestId': require('../src/utils/clientRequestId.js'),
    '../constants/videoUpload': {},
  });
}

test('viewer preview boxes are opt-in and never request a persisted detection', async () => {
  const calls = [];
  const client = photoService(async (url, { method, data }) => {
    calls.push([url, method, { ...data }]);
    return { faces: [] };
  });
  await client.getPhotoFaces(42);
  await client.getPhotoFaces(42, { previewBoxes: true });
  assert.deepEqual(calls, [
    ['/api/photos/42/faces', 'GET', { compact: '1' }],
    ['/api/photos/42/faces', 'GET', { compact: '1', previewBoxes: '1' }],
  ]);
});

test('face and person profile misses preserve the first error and issue a single request', async () => {
  const calls = [];
  const missing = Object.assign(new Error('not found'), { status: 404 });
  const client = photoService(async (url, options) => {
    calls.push({ url, options });
    throw missing;
  });
  const { signal } = new AbortController();
  await assert.rejects(client.getFacePersonInfo({ faceId: 123, personId: 456, reviewCandidates: true, signal }), error => error === missing);
  await assert.rejects(client.getFacePersonInfo({ personId: 456, signal }), error => error === missing);
  assert.deepEqual(calls.map(({ url }) => url), ['/api/faces/123/person', '/api/persons/456']);
  assert.equal(calls[0].options.data.reviewCandidates, '1');
  assert.equal(calls[0].options.data.pageSize, 24);
  assert.equal(calls[1].options.signal, signal);
});

test('cluster threshold client exposes only the mounted read operation', async () => {
  const calls = [];
  const client = photoService(async (url, { method }) => {
    calls.push([method, url]);
    return { matchThreshold: 0.4 };
  });
  assert.equal(typeof client.updateFaceClusterConfig, 'undefined');
  assert.equal((await client.getFaceClusterConfig()).matchThreshold, 0.4);
  assert.deepEqual(calls, [['GET', '/api/faces/cluster/config']]);
});
