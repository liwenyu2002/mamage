const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { mapConcurrent } = require('../lib/editor_shared/mapConcurrent.mjs');
const { trackClips } = require('../lib/editor_shared/videoTimeline.mjs');
const { normalizeProjectClips, probeVideo } = require('../lib/video_render');

const source = fs.readFileSync(require.resolve('../routes/video_projects'), 'utf8');

test('gallery export probes the trusted original and only falls back when it is missing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-gallery-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [filename, size] of [['original.mp4', '3840x2160'], ['proxy.mp4', '1280x720']]) {
    execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=blue:s=${size}:r=1:d=1`,
      '-c:v', 'libx264', '-preset', 'ultrafast', path.join(dir, filename)], { timeout: 10000 });
  }
  const paths = [];
  let photo = { id: 21, url: 'album/original.mp4', playback_url: 'album/proxy.mp4' };
  let originalError;
  const context = {
    process: { env: {} }, pool: {}, mapConcurrent, trackClips, normalizeProjectClips,
    normalizeVideoMime: () => 'video/mp4',
    videoDao: { findProductionVideoSources: async (_db, query) => {
      assert.deepEqual(Array.from(query.params), [21, 12]);
      return [photo];
    } },
    videoStorage: { materializeAsset: async asset => {
      paths.push(asset.storage_path);
      if (asset.storage_path === photo.url && originalError) throw originalError;
      return path.join(dir, path.basename(asset.storage_path));
    } },
    probeVideo,
  };
  vm.runInNewContext(source.slice(source.indexOf('function referencedSourceIds('), source.indexOf('async function runRender(')), context);
  const project = {
    clips: [{ sourceId: 'album', inPoint: 0, outPoint: 3 }],
    sources: [{ id: 'album', productionPhotoId: 21, url: 'untrusted.mp4' }],
  };
  const render = async () => {
    const assets = await context.loadProductionRenderAssets(project, { org_id: 12 }, 7);
    return (await context.materializeRenderAssets(assets, '/unused', 7, {}))[0];
  };
  const original = await render();
  assert.equal(original.width, 3840);
  assert.equal(original.height, 2160);
  assert.equal(original.usesPlaybackProxy, false);
  assert.deepEqual(paths.splice(0), ['album/original.mp4']);

  originalError = Object.assign(new Error('missing original'), { name: 'NoSuchKey' });
  const proxy = await render();
  assert.equal(proxy.width, 1280);
  assert.equal(proxy.usesPlaybackProxy, true);
  assert.deepEqual(paths.splice(0), ['album/original.mp4', 'album/proxy.mp4']);

  originalError = new Error('temporary storage error');
  await assert.rejects(render, originalError);
  assert.deepEqual(paths.splice(0), ['album/original.mp4']);

  photo = { ...photo, url: null };
  assert.equal((await render()).usesPlaybackProxy, true);
  assert.deepEqual(paths, ['album/proxy.mp4']);
});

test('audio verification probes only a scoped asset and distinguishes unknown from silent', async () => {
  let handler;
  let allowed = false;
  let outcome = false;
  let probeCount = 0;
  const scope = {};
  const context = {
    router: { get(route, permission, callback) {
      assert.equal(route, '/assets');
      assert.equal(permission, 'ai.generate');
      handler = callback;
    } },
    requirePermission: name => name, pool: {},
    resolveWorkspace: async () => ({ unitId: 9 }),
    workspaceUnitScope: workspace => { assert.equal(workspace.unitId, 9); return scope; },
    videoDao: { findAsset: async (_db, query) => {
      assert.equal(query.scope, scope);
      assert.equal(query.userId, 7);
      assert.equal(query.id, '8');
      return allowed ? { storage_path: 'owned.webm' } : null;
    } },
    videoStorage: { analysisInput: async asset => asset.storage_path },
    probeVideo: async input => {
      probeCount++;
      assert.equal(input, 'owned.webm');
      if (outcome === null) throw new Error('timed out');
      return { width: 640, height: 480, hasAudio: outcome };
    },
  };
  vm.runInNewContext(source.slice(source.indexOf("router.get('/assets'"), source.indexOf("router.post('/assets'")), context);
  const verify = async (id = '8') => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler({ user: { id: 7 }, query: { probeAudioFor: id } }, res);
    return res;
  };
  assert.equal((await verify(['8'])).code, 400);
  assert.equal((await verify()).code, 404);
  assert.equal(probeCount, 0);
  allowed = true;
  assert.equal((await verify()).body.hasAudio, false);
  outcome = true;
  assert.equal((await verify()).body.hasAudio, true);
  outcome = null;
  const unknown = await verify();
  assert.equal(unknown.code, 422);
  assert.equal(unknown.body.hasAudio, undefined);
});
