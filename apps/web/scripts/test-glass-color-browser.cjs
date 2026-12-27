// Exercise the real engine and browser colour parser without a server or a build.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { transformFileSync } = require('@babel/core');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const { code } = transformFileSync(path.resolve(__dirname, '../src/components/liquid-glass/engine.ts'), {
  configFile: false, babelrc: false, presets: [require.resolve('@babel/preset-typescript')],
});

async function testColors(browser, unavailable) {
  const page = await browser.newPage({ offline: true });
  try {
    const result = await page.evaluate(async ({ code, unavailable }) => {
      if (unavailable) {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (kind, options) {
          if (kind === '2d' && options?.willReadFrequently) {
            if (unavailable === 'throw') throw new Error('Canvas blocked');
            return null;
          }
          return get.call(this, kind, options);
        };
      }
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const { getGlassEngine } = await import(url);
      URL.revokeObjectURL(url);
      const engine = getGlassEngine();
      if (!engine) throw new Error('WebGL2 unavailable');
      const read = css => engine.resolveColor(css).map(x => Math.round(x * 255));
      if (unavailable) return read('#123456');

      const changes = new MutationObserver(() => {});
      changes.observe(document.body, { childList: true });
      const colors = ['#123456', 'rgb(24 42 60)', 'rgba(255,0,0,.5)', 'transparent'].map(read);
      const mutations = changes.takeRecords().length;
      changes.disconnect();
      const dynamic = ['#112233', '#405060'].map(color => {
        document.body.style.color = color;
        document.body.style.setProperty('--tint', color);
        return [read('currentColor'), read('var(--tint)')];
      });

      const proto = CanvasRenderingContext2D.prototype;
      const fill = Object.getOwnPropertyDescriptor(proto, 'fillStyle');
      Object.defineProperty(proto, 'fillStyle', { ...fill, set(value) {
        if (value !== '#abcdef') fill.set.call(this, value);
      } });
      const rejected = read('#abcdef');
      Object.defineProperty(proto, 'fillStyle', fill);
      const pixels = proto.getImageData;
      proto.getImageData = () => { throw new Error('Readback blocked'); };
      let blocked;
      try { blocked = read('#008040'); } catch { blocked = null; }
      proto.getImageData = pixels;
      return { colors, mutations, dynamic, rejected, blocked, retry: read('#008040') };
    }, { code, unavailable });
    if (unavailable) return assert.deepEqual(result, [255, 255, 255, 255]);
    assert.equal(result.mutations, 0, 'Fixed colours forced a DOM probe');
    assert.deepEqual(result.colors, [[18, 52, 86, 255], [24, 42, 60, 255], [255, 0, 0, 128], [0, 0, 0, 0]]);
    assert.deepEqual(result.dynamic, [[[17, 34, 51, 255], [17, 34, 51, 255]], [[64, 80, 96, 255], [64, 80, 96, 255]]]);
    assert.deepEqual(result.rejected, [171, 205, 239, 255]);
    assert.deepEqual(result.blocked, [255, 255, 255, 255]);
    assert.deepEqual(result.retry, [0, 128, 64, 255]);
  } finally { await page.close(); }
}

async function main() {
  // Headless Chromium may disable WebGL by default. Exercise the engine here,
  // not the CSS fallback covered separately in the appearance suite.
  const browser = await chromium.launch({ args: [
    '--enable-gpu', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  try {
    for (const mode of [null, 'null', 'throw']) await testColors(browser, mode);
    console.log('Glass colour resolution passed');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
