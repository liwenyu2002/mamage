const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { checkRecipes, checkLock, checkHardSubtitles } = require('./check-api-base.cjs');
const { probe, addUncachedDependency, stageUncachedRefresh } = require('./offline-refresh-fixture.cjs');
const { assertCaptionFrames } = require('../../apps/server/scripts/verify_container_runtime.js');

test('offline base subtitle gate invokes the staged probe and cleans up on success or failure', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-base-test-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const smoke = path.join(root, 'smoke.cjs');
  fs.writeFileSync(smoke, `
    const fs = require('node:fs');
    const path = require('node:path');
    let attempts = 0;
    exports.verifyHardSubtitles = dir => {
      fs.appendFileSync(${JSON.stringify(path.join(root, 'paths'))}, dir + '\\n');
      fs.writeFileSync(path.join(dir, 'captions.srt'), 'fixture');
      if (++attempts === 2) throw Error('font or libass missing');
    };
  `);
  assert.doesNotThrow(() => checkHardSubtitles(smoke));
  assert.throws(() => checkHardSubtitles(smoke), /CJK hard subtitle probe failed: font or libass missing/);
  const paths = fs.readFileSync(path.join(root, 'paths'), 'utf8').trim().split('\n');
  assert.equal(paths.length, 2);
  assert.ok(paths.every(dir => !fs.existsSync(dir)));
});

test('the subtitle verifier accepts distinct synthetic strokes and rejects a replacement box', () => {
  const frames = Buffer.alloc(3 * 320 * 240);
  function stroke(index, left, top, width, height) {
    for (let y = top; y < top + height; y++) frames.fill(255,
      index * 320 * 240 + y * 320 + left, index * 320 * 240 + y * 320 + left + width);
  }
  stroke(0, 130, 120, 60, 3);
  stroke(1, 157, 90, 6, 60);
  stroke(1, 130, 118, 60, 4);
  for (const y of [100, 120, 140]) stroke(2, 130, y, 60, 3);
  assert.doesNotThrow(() => assertCaptionFrames(frames));
  stroke(2, 130, 100, 3, 43);
  stroke(2, 187, 100, 3, 43);
  assert.throws(() => assertCaptionFrames(frames), /separate horizontal strokes?/);
});

test('refresh gates the inherited runtime before npm, including in strict offline mode', () => {
  const recipe = fs.readFileSync(path.join(__dirname, 'Dockerfile.api.refresh'), 'utf8');
  assert.match(recipe, /COPY [^\n]*verify_container_runtime\.js/);
  assert.match(recipe, /check-api-base\.cjs before[\s\S]*USER node\nRUN --network=none node [^\n]*check-api-base\.cjs subtitles[\s\S]*USER root[\s\S]*npm install --omit=dev --ignore-scripts[\s\S]*check-api-base\.cjs after/);
  assert.match(recipe, /1\) offline=--offline/);
});

test('the legacy recipe fallback rejects the CJK recipe while the rebuilt compatibility recipe matches', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-base-recipes-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  assert.throws(() => checkRecipes(__dirname,root,true), /Dockerfile\.api changed/);
  for (const recipe of ['Dockerfile.api','Dockerfile.api.compat']) {
    fs.copyFileSync(path.join(__dirname,recipe),path.join(root,recipe));
  }
  assert.doesNotThrow(() => checkRecipes(__dirname,root,true));
});

test('the Docker fixture adds one required JS package without changing any protected runtime locks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-refresh-context-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  stageUncachedRefresh(root);
  const api = path.resolve(__dirname,'../../apps/server');
  const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
  const manifest = read(path.join(root,'apps/server/package.json'));
  const baseManifest = read(path.join(api,'package.json'));
  const base = read(path.join(api,'package-lock.json'));
  const overlay = read(path.join(root,'apps/server/package-lock.json'));
  assert.deepEqual(manifest, {...baseManifest,dependencies:{...baseManifest.dependencies,[probe.name]:probe.version}});
  assert.deepEqual(overlay.packages[''].dependencies,manifest.dependencies);
  assert.deepEqual(overlay.packages['node_modules/'+probe.name], {version:probe.version,resolved:probe.resolved});
  assert.doesNotThrow(() => checkLock(base,overlay));
});

test('npm offline rejects the missing required package from an empty cache', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-refresh-npm-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const identity = {name:'fixture',version:'1.0.0'};
  const manifest = {...identity,dependencies:{}};
  const lock = {...identity,lockfileVersion:3,packages:{'':{...identity,dependencies:{}}}};
  addUncachedDependency(manifest,lock);
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(manifest));
  fs.writeFileSync(path.join(root,'package-lock.json'),JSON.stringify(lock));
  const result = spawnSync('npm',['install','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--offline'],{
    cwd:root,encoding:'utf8',timeout:15000,
    env:{PATH:process.env.PATH,HOME:root,NPM_CONFIG_CACHE:path.join(root,'cache'),
      NPM_CONFIG_USERCONFIG:path.join(root,'user.npmrc'),NPM_CONFIG_GLOBALCONFIG:path.join(root,'global.npmrc')},
  });
  assert.ifError(result.error);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/npm (error|ERR!) code ENOTCACHED/);
  assert.ok(result.stderr.includes(probe.resolved),result.stderr);
  assert.ok(!fs.existsSync(path.join(root,'node_modules',probe.name)));
});
