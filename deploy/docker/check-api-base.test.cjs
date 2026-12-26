const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { checkHardSubtitles } = require('./check-api-base.cjs');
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
