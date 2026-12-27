// node --require ./scripts/run-regression.cjs scripts/test-xhs-preview-browser.cjs
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { createRequire } = require('node:module');
const { transformSync } = require('@babel/core');
const { chromium } = createRequire(join(__dirname, '../../server/package.json'))('playwright');

// Serve source modules entirely in memory. Only the component needs JSX translation.
const read = file => readFileSync(join(__dirname, '../src', file), 'utf8');
function modules() {
  const sources = new Map([
    ['/XhsPagePreview', transformSync(read('XhsPagePreview.jsx'), {
      babelrc: false, configFile: false, presets: [['@babel/preset-react', { runtime: 'classic' }]],
    }).code],
    ['/XhsPagePreview.css', ''],
    ['/useAlbumThumbnailVisibility', read('useAlbumThumbnailVisibility.js')],
    ['/server/lib/editor_shared/mediaKind.mjs', read('../../server/lib/editor_shared/mediaKind.mjs')],
    ['/react', 'export default window.libs.react'],
  ]);
  for (const name of ['xhsPreview', 'xhsLocalImages', 'xhsCardCanvas', 'photoMedia', 'mergePage',
    'newsWriterState', 'recordId', 'projectCalendar']) {
    const source = read('utils/' + name + '.js');
    sources.set('/utils/' + name, source);
    sources.set('/utils/' + name + '.js', source);
  }
  return sources;
}

async function run() {
  const sources = modules();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
    const origin = 'http://127.0.0.1';
    const unexpected = [];
    page.on('pageerror', error => unexpected.push(error.message));
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === 'GET') {
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
          body: '<!doctype html><script type="importmap">{"imports":{"react":"/react"}}</script><div id="app"></div>' });
        if (sources.has(url.pathname)) return route.fulfill({ contentType: 'text/javascript', body: sources.get(url.pathname) });
      }
      unexpected.push([request.method(), url.pathname]);
      return route.abort();
    });
    await page.goto(origin);
    await page.addStyleTag({ content: read('XhsPagePreview.css') + '#app { display:flex; height:120px }' });
    for (const name of ['react', 'scheduler', 'react-dom', 'react-dom-client']) {
      const pkg = name === 'react-dom-client' ? 'react-dom' : name;
      const dir = dirname(require.resolve(pkg + '/package.json'));
      const code = readFileSync(join(dir, 'cjs', name + '.production.js'), 'utf8');
      await page.evaluate(({ name, code }) => {
        window.libs ||= {};
        new Function('exports', 'require', code)(window.libs[name] = {}, dep => window.libs[dep]);
      }, { name, code });
    }

    await page.evaluate(async () => {
      const { default: Preview } = await import('/XhsPagePreview');
      const { saveXhsLocalImages } = await import('/utils/xhsLocalImages');
      const scope = { userId: 7, workspaceId: 11 };
      const root = libs['react-dom-client'].createRoot(document.getElementById('app'));
      const show = (...items) => libs['react-dom'].flushSync(() => root.render(items.map(item =>
        libs.react.createElement(Preview, { ...scope, ...item }))));
      const assert = (ok, message) => { if (!ok) throw new Error(message); };
      async function until(check, label) {
        const deadline = performance.now() + 4000;
        while (!check()) {
          assert(performance.now() < deadline, label);
          await new Promise(requestAnimationFrame);
        }
      }

      // Synthetic, transparent fixture. Never load any external media.
      const sheet = document.createElement('canvas');
      sheet.width = 2048;
      sheet.height = 1024;
      const file = await new Promise(resolve => sheet.toBlob(resolve));
      const [a, b, c] = await saveXhsLocalImages([file, file, file], scope);
      sheet.width = sheet.height = 32;
      const small = await new Promise(resolve => sheet.toBlob(resolve));
      const [tiny] = await saveXhsLocalImages([small], { ...scope, workspaceId: null });
      const gallery = URL.createObjectURL(small);
      const urls = new Set();
      const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
      URL.createObjectURL = blob => {
        const url = create(blob);
        urls.add(url);
        return url;
      };
      URL.revokeObjectURL = url => { urls.delete(url); revoke(url); };
      const reads = [];
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) { reads.push(key); return get.call(this, key); };
      let active = 0, peak = 0, decodes = 0, pause;
      const bitmap = window.createImageBitmap;
      window.createImageBitmap = async (...args) => {
        decodes++;
        peak = Math.max(peak, ++active);
        if (pause) await pause;
        const result = await bitmap(...args);
        const close = result.close.bind(result);
        result.close = () => { active--; close(); };
        return result;
      };
      const loaded = n => document.images.length === n && [...document.images].every(img => img.naturalWidth);
      const main = { key: 'main', page: a };
      const strip = [a, b, c].map(page => ({ key: page.id, page, thumb: true }));
      show(main, ...strip);
      await until(() => loaded(4), 'local previews');
      assert(reads.length === 3 && decodes === 3 && peak === 1 && !active, 'one serial decode per poster');
      assert([...document.images].every((img, i) => img.naturalWidth === (i ? 192 : 960) &&
        img.naturalWidth === img.naturalHeight * 2), 'bounded previews preserve aspect ratio');
      show({ ...main, page: b }, ...strip);
      await until(() => loaded(4) && urls.size === 4, 'switch main');
      assert(reads.length === 3 && decodes === 3, 'promote a thumbnail without reading the original again');

      // Keep the original account mounted in the strip to exercise cache isolation.
      for (const change of [{ workspaceId: 12 }, { userId: 8 }, { workspaceId: undefined }]) {
        show({ ...main, ...change }, ...strip);
        await until(() => document.querySelector('[role=status]'), 'missing access');
        assert(loaded(3) && urls.size === 3, 'old main cleared on access change');
      }
      show();
      assert(urls.size === 0, 'all URLs released');

      // The strip can hold a good thumbnail alongside a broken main preview.
      const encode = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
        if (this.width === 960) return callback(new Blob(['invalid'], { type: 'image/webp' }));
        return encode.call(this, callback, ...args);
      };
      show(strip[0]);
      await until(() => loaded(1), 'thumbnail before promotion');
      HTMLCanvasElement.prototype.toBlob = encode;
      const beforeRetry = reads.length;
      show(main, strip[0]);
      await until(() => document.querySelector('[role=status] button'), 'main preview decode error');
      const retryButton = () => document.querySelector('[role=status] button');
      const decodeOriginal = window.createImageBitmap;
      window.createImageBitmap = async () => { throw new Error('temporary bitmap failure'); };
      retryButton().click();
      await until(() => reads.length === beforeRetry + 1 && retryButton(), 'fresh decode failed during retry');
      window.createImageBitmap = decodeOriginal;
      retryButton().click();
      await until(() => loaded(2), 'retry regenerates the broken main preview with thumbnail still mounted');
      assert(reads.length === beforeRetry + 2 && urls.size === 2, 'one read per retry and no failed URL');
      show({ ...main, userId: null });
      await until(() => document.querySelector('[role=status]'), 'local logout');
      assert(!document.images.length && !urls.size && reads.length === beforeRetry + 2, 'logout releases previews without reading');
      show();
      let resume;
      pause = new Promise(resolve => { resume = resolve; });
      const before = reads.length;
      show(main, { key: 'waiting', page: b });
      await until(() => active === 1, 'delayed decode');
      show({ ...main, userId: 8 });
      resume();
      await until(() => !active && document.querySelector('[role=status]'), 'stale bitmap closed');
      assert(!document.images.length && !urls.size && reads.length === before + 2, 'skip queued work and stale result');
      show({ ...main, page: tiny, workspaceId: null });
      await until(() => loaded(1), 'legacy workspace');
      assert(document.images[0].naturalWidth === 32, 'small originals are not enlarged');
      show({ ...main, page: tiny, workspaceId: undefined });
      await until(() => document.querySelector('[role=status]'), 'unresolved workspace is not legacy');
      assert(!document.images.length && !urls.size, 'legacy preview released');

      const card = { kind: 'card', title: '周末校园', body: '集合时间', theme: 'paper', photoIds: [1] };
      const photo = { id: 1, url: '/original', thumbUrl: gallery };
      let draws = 0, galleryDecodes = 0;
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (...args) { draws++; return draw.apply(this, args); };
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = function () { galleryDecodes++; return decode.call(this); };
      const edit = (revision, props = {}) => show({ key: 'card', page: { ...card, id: String(revision), photoIds: [1] },
        photos: [{ ...photo }], alt: String(revision), ...props });
      edit(0);
      await until(() => draws === 1, 'gallery card');
      for (let i = 1; i <= 20; i++) edit(i);
      assert(draws === 1 && galleryDecodes === 1 && document.querySelector('canvas').ariaLabel === '20',
        'new page objects, IDs and labels do not invalidate identical artwork');
      edit(21, { page: { ...card, body: '集合时间有变' } });
      assert(draws === 2 && galleryDecodes === 1, 'changed text redraws without re-decoding');
      edit(22, { userId: null });
      await until(() => document.querySelector('[role=status]'), 'logout while old photos remain in props');
      assert(!document.querySelector('canvas') && galleryDecodes === 1, 'no decode while signed out');
      edit(23, { photos: [{ ...photo, thumbUrl: photo.url }] });
      await until(() => document.querySelector('[role=status]'), 'original fallback refused');
      assert(!document.querySelector('canvas') && galleryDecodes === 1, 'revoked thumbnail removed');
      const textOnly = { ...card, photoIds: [] };
      edit(24, { page: textOnly });
      assert(document.querySelector('canvas'), 'signed-in text card');
      edit(25, { page: textOnly, userId: null });
      assert(!document.querySelector('canvas'), 'logout clears text-only cards too');
      root.unmount();
      revoke(gallery);
    });
    assert.deepEqual(unexpected, []);
    console.log('Xiaohongshu preview lifecycle passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
