const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const tone = require('../../server/lib/photo_tone/engine.mjs');
const { createTonePreview } = require('./serve-photo-tone.cjs');
const { fixtureDist, fixtureArtifacts } = require('./fixtures/offline-web.cjs');

(async () => {
  const sourcePath = process.argv[2];
  const sourceBuffer = sourcePath ? undefined : await sharp({
    create: { width: 6000, height: 4000, channels: 3, background: '#528eb4' },
  }).jpeg().toBuffer();
  const faces = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : [];
  const fixture = await createTonePreview({ sourcePath, sourceBuffer, faces, distDirectory: fixtureDist('MAMAGE_TONE_QA_DIST') });
  const output = fixtureArtifacts('photo-original');
  await new Promise(resolve => fixture.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${fixture.server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ args: [
      '--disable-background-networking', '--proxy-server=http://127.0.0.1:9',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await page.goto(base + '/?projectId=9001&photoId=11');
    const panel = page.getByRole('region', { name: '照片调色', exact: true });
    const canvas = page.locator('.viewer-slide.is-active .viewer-adjusted-canvas');
    await page.getByRole('button', { name: '调色', exact: true }).click();
    const toneKey = values => tone.getToneAdjustmentKey({ ...tone.DEFAULT_PHOTO_ADJUSTMENTS, ...values });
    await canvas.and(page.locator(`[data-tone-key="${toneKey({})}"]`)).waitFor();
    const previewSize = await canvas.evaluate(el => [el.width, el.height]);
    assert.ok(Math.max(...previewSize) <= 1280);
    if (!sourcePath) assert.deepEqual(previewSize, [1280, 853]);

    const exposure = panel.getByRole('spinbutton', { name: '曝光数值' });
    await exposure.fill('0.4');
    await exposure.blur();
    await canvas.and(page.locator(`[data-tone-key="${toneKey({ exposure: 0.4 })}"]`)).waitFor();
    await panel.getByRole('button', { name: '保存', exact: true }).click();
    await panel.getByText('已保存', { exact: true }).waitFor();
    const saved = fixture.photos[0].adjustments;
    assert.equal(saved.exposure, 0.4);
    const meta = await sharp(fixture.objects.get(saved.baked.url)).metadata();
    const sourceSize = [fixture.working.width, fixture.working.height];
    assert.deepEqual([meta.width, meta.height], sourceSize);
    assert.ok(meta.icc?.length, 'The saved full-resolution JPEG has an ICC profile');
    assert.equal(fixture.stats.sourceRequests, 1);
    assert.equal(fixture.stats.saves, 1);
    assert.deepEqual(errors, []);

    const result = { sourceSize, previewSize, savedSize: [meta.width, meta.height], iccBytes: meta.icc.length,
      sourceRequests: fixture.stats.sourceRequests };
    if (output) fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  } finally {
    await browser?.close();
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
