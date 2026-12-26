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
const audioHelpers = source.slice(source.indexOf('function galleryVideoPaths('), source.indexOf("router.get('/assets'"));
const assetsRoute = source.slice(source.indexOf("router.get('/assets'"), source.indexOf("router.post('/assets'"));

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
}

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
      assert.deepEqual(Array.from(query.photoIds), [21]);
      assert.equal(query.orgId, 12);
      return [photo];
    } },
    videoStorage: { materializeAsset: async asset => {
      paths.push(asset.storage_path);
      if (asset.storage_path === photo.url && originalError) throw originalError;
      return path.join(dir, path.basename(asset.storage_path));
    } },
    probeVideo,
  };
  vm.runInNewContext(audioHelpers + source.slice(source.indexOf('function referencedSourceIds('), source.indexOf('async function runRender(')), context);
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
  vm.runInNewContext(audioHelpers + assetsRoute, context);
  const verify = async (id = '8') => {
    const res = response();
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

test('gallery audio is scoped and probed only on demand against the export source', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-gallery-audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const silent = path.join(dir, 'silent.mp4');
  const audible = path.join(dir, 'audible.mp4');
  for (const [file, audio] of [[silent, []], [audible, ['-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'aac']]]) {
    execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=128x72:d=1',
      ...audio, '-c:v', 'libx264', '-preset', 'ultrafast', file], { timeout: 10000 });
  }
  const calls = [];
  let handler;
  let allowed = true;
  let photo = { id: 21, url: silent, playback_url: audible };
  let originalMissing;
  const workspace = { unitId: 9, orgId: 12 };
  const context = {
    router: { get(_route, _permission, callback) { handler = callback; } },
    pool: {}, fs, path, AbortSignal,
    requirePermission: name => name,
    resolveWorkspace: async () => workspace, workspaceUnitScope: value => value,
    sendWorkspaceError: (res, error) => {
      assert.equal(error.code, 'PHOTO_NOT_FOUND');
      res.status(404).json({ error: error.code });
      return true;
    },
    requirePhotosAccess: async (req, ids, action) => {
      calls.push('authorize');
      assert.equal(req.user.id, 7);
      assert.equal(req.unitId, workspace.unitId);
      assert.deepEqual(Array.from(ids), [21]);
      assert.equal(action, 'read');
      if (!allowed) throw Object.assign(new Error('missing'), { code: 'PHOTO_NOT_FOUND' });
    },
    videoDao: {
      listAssets: async () => { calls.push('list'); return []; },
      findProductionVideoSources: async (_db, query) => {
        calls.push('gallery');
        assert.equal(query.orgId, workspace.orgId);
        return [photo];
      },
    },
    assetDto: row => row,
    videoStorage: { analysisInput: async asset => { calls.push(asset.storage_path); return asset.storage_path; } },
    cosStorage: { headObject: async () => {
      calls.push('head');
      if (originalMissing) throw Object.assign(new Error('missing'), { name: 'NotFound' });
    } },
    probeVideo: (input, options) => input === 'album/unreadable.mp4'
      ? Promise.reject(new Error('probe failed')) : probeVideo(input, options),
  };
  vm.runInNewContext(audioHelpers + assetsRoute, context);
  const verify = async (query = { probeGalleryAudioFor: '21' }) => {
    const res = response();
    await handler({ user: { id: 7 }, unitId: 9, query }, res);
    return res;
  };

  assert.equal((await verify({})).body.assets.length, 0);
  assert.deepEqual(calls.splice(0), ['list']);
  assert.equal((await verify({ probeGalleryAudioFor: '21', probeAudioFor: '8' })).code, 400);
  allowed = false;
  assert.equal((await verify()).code, 404);
  assert.deepEqual(calls.splice(0), ['authorize']);

  allowed = true;
  assert.equal((await verify()).body.hasAudio, false, 'the silent original wins over an audible proxy');
  assert.deepEqual(calls.splice(0), ['authorize', 'gallery', silent]);
  photo = { ...photo, url: audible };
  assert.equal((await verify()).body.hasAudio, true);
  assert.deepEqual(calls.splice(0), ['authorize', 'gallery', audible]);

  photo = { ...photo, url: 'album/unreadable.mp4' };
  assert.equal((await verify()).code, 422, 'an unverified original is not classified from the proxy');
  assert.deepEqual(calls.splice(0), ['authorize', 'gallery', photo.url, 'head']);
  originalMissing = true;
  assert.equal((await verify()).body.hasAudio, true);
  assert.deepEqual(calls.splice(0), ['authorize', 'gallery', photo.url, 'head', audible]);
});
