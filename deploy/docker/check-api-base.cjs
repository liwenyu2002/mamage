const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const packages = ['playwright', 'playwright-core', 'sharp'];
const browserTools = ['chromium', 'chromium-headless-shell', 'ffmpeg'];
// Existing pinned images predate recipe copies. These are the unchanged build
// recipes with only the provenance COPY added. Any further change requires a new base.
const legacyRecipes = {
  'Dockerfile.api': '5e78992442e8014c9f2d95d7453874edd93cfac6d65fa781c7747446a1671a5c',
  'Dockerfile.api.compat': '9c9dc18686371b0824acfcdc854df7232583b4a1789e400991836a500917a8c3',
};

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function checkRecipes(candidate, base, compatible) {
  const compatibilityRecipe = 'Dockerfile.api.compat';
  const names = ['Dockerfile.api'];
  if (compatible || fs.existsSync(path.join(base, compatibilityRecipe))) names.push(compatibilityRecipe);
  for (const name of names) {
    const baseRecipe = path.join(base, name);
    const expected = fs.existsSync(baseRecipe) ? hash(fs.readFileSync(baseRecipe)) : legacyRecipes[name];
    assert.ok(hash(fs.readFileSync(path.join(candidate, name))) === expected, `${name} changed`);
  }
}

function checkRecordedRecipes(candidate, recorded) {
  for (const name of ['Dockerfile.api', 'Dockerfile.api.compat']) {
    assert.ok(/^[a-f0-9]{64}$/.test(recorded?.[name]), 'Base has no verifiable ' + name + ' recipe');
    assert.ok(recorded[name] === hash(candidate(name)), name + ' changed');
  }
}

function checkLock(before, after) {
  const base = before.packages;
  const next = after.packages;
  for (const name of packages) {
    const key = 'node_modules/' + name;
    assert.ok(base[key]?.version && next[key]?.version, `Missing locked ${name}`);
  }
  const protectedPackages = lock => Object.entries(lock).filter(([key, entry]) => !entry.dev && (
    entry.hasInstallScript || /(?:^|\/)node_modules\/(?:sharp|playwright(?:-core)?|@img\/sharp[^/]*|@msgpackr-extract\/[^/]+|onnxruntime-[^/]+)$/.test(key)
  )).map(([key]) => key);
  for (const key of new Set([...protectedPackages(base), ...protectedPackages(next)])) {
    assert.ok(isDeepStrictEqual(next[key], base[key]), `Native dependency lock changed: ${key}`);
  }
}

function runtimeVersions(app, browserRoot) {
  const installed = path.join(app, 'node_modules');
  const locked = readJson(path.join(app, 'package-lock.json')).packages;
  for (const name of packages) {
    const { version } = readJson(path.join(installed, name, 'package.json'));
    assert.equal(version, locked['node_modules/' + name]?.version, `Installed ${name} does not match its lock`);
  }
  const sharp = require(path.join(installed, 'sharp'));
  assert.equal(sharp.versions?.sharp, locked['node_modules/sharp'].version, 'Loaded Sharp version differs from its lock');
  assert.ok(sharp.versions?.vips, 'Sharp did not load libvips');

  // The installed Playwright registry resolves the exact revision for this OS and CPU,
  // including the headless binary, which chromium.executablePath() does not check.
  const { registry } = require(path.join(installed, 'playwright-core/lib/server/registry/index.js'));
  const browsers = Object.fromEntries(browserTools.map(name => {
    const executable = registry.findExecutable(name)?.executablePath();
    assert.ok(executable, `Missing Playwright ${name} executable path`);
    try {
      const real = fs.realpathSync(executable);
      assert.ok(real.startsWith(fs.realpathSync(browserRoot) + path.sep) && fs.statSync(real).isFile());
      fs.accessSync(real, fs.constants.X_OK);
    } catch {
      throw Error(`Playwright ${name} is missing or non-executable under ${browserRoot}: ${executable}`);
    }
    return [name, executable];
  }));
  return { sharp: sharp.versions, browsers };
}

function checkHardSubtitles(smokeFile) {
  const { verifyHardSubtitles } = require(smokeFile);
  assert.equal(typeof verifyHardSubtitles, 'function', 'Missing hard subtitle verifier');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-base-subtitles-'));
  try {
    verifyHardSubtitles(dir);
  } catch (error) {
    throw Error('CJK hard subtitle probe failed: ' + error.message, { cause:error });
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
}

function main(phase) {
  const app = '/app';
  const candidate = '/tmp/mamage-refresh';
  if (phase === 'subtitles') {
    assert.equal(process.getuid(), 1000, 'Subtitle preflight must run as the API user');
    checkHardSubtitles(path.join(candidate, 'verify_container_runtime.js'));
    return;
  }
  assert.ok(['before', 'after'].includes(phase), 'Expected before, subtitles or after');
  const baseRecipes = '/opt/mamage-build';
  const browserRoot = '/opt/playwright';
  assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, browserRoot, 'Unexpected Playwright browser store');
  const current = readJson(path.join(app, 'package-lock.json'));
  const next = readJson(path.join(candidate, 'package-lock.json'));
  const snapshot = path.join(candidate, 'runtime.json');
  if (phase === 'before') {
    checkRecipes(candidate, baseRecipes, process.env.IMAGE_SIMILARITY_CPU_BACKEND === 'generic');
    checkLock(current, next);
    fs.writeFileSync(snapshot, JSON.stringify(runtimeVersions(app, browserRoot)));
  } else {
    checkLock(next, current);
    assert.deepEqual(runtimeVersions(app, browserRoot), readJson(snapshot), 'Reused native runtime changed during npm install');
  }
}

if (require.main === module) {
  try { main(process.argv[2]); }
  catch (error) {
    console.error(`API refresh refused: ${error.message}. Rebuild and verify the full API base (and compatibility image if used).`);
    process.exitCode = 1;
  }
}

module.exports = { checkRecipes, checkRecordedRecipes, checkLock, runtimeVersions, checkHardSubtitles };
