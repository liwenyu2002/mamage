const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.resolve(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');
const origin = 'https://word-photo-match.fixture';
const imagePath = name => '/api/image/uploads/' + name + '?ma=fixture&e=1&s=fixture-signature';
const photo = (id, name, extra = {}) => ({ id, thumbUrl: imagePath(name), url: imagePath('original-' + name), ...extra });
let browser, script, pictures;

async function buildFixture() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/utils/word-photo-match-fixture.js');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'word-photo-match-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id === input) return `
          import { suggestWordPhotoMatches } from './wordPhotoMatches';
          import { normalizeNewsPhoto } from './newsPhotoSelection';
          import { setToken } from '../services/sessionToken';
          window.fixture = {
            setToken,
            async suggest(images, photos, options) {
              const records = photos.map(photo => normalizeNewsPhoto(photo)).filter(Boolean);
              const inputs = images.map(({ number, bytes, type }) => ({
                number, blob: new Blob([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))], { type }),
              }));
              const result = await suggestWordPhotoMatches(inputs, records, options);
              return [...result].map(([number, photo]) => [number, photo.id, records.includes(photo)]);
            },
          };
        `;
      },
    }],
    build: { write: false, rolldownOptions: { input } },
  });
  return output.find(asset => asset.isEntry).code;
}

function scene(seed) {
  const width = 240, height = 180, channels = 3;
  const pixels = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = x + (seed === 1 ? y : -y);
      const tile = ((Math.floor(px / 28) + Math.floor(y / 26)) & 1) === 0;
      const color = seed === 1 ? (tile ? [240, 218, 180] : [38, 70, 95])
        : (tile ? [114, 23, 58] : [129, 210, 115]);
      pixels.set(color, (x + y * width) * channels);
    }
  }
  return sharp(pixels, { raw: { width, height, channels } });
}

before(async () => {
  const [a, b, smallA, smallB, almostA, blank, blurred] = await Promise.all([
    scene(1).png().toBuffer(), scene(2).jpeg({ quality: 90 }).toBuffer(),
    scene(1).resize(92).jpeg({ quality: 65 }).toBuffer(), scene(2).resize(92).webp().toBuffer(),
    scene(1).resize(100).jpeg({ quality: 80 }).toBuffer(),
    sharp({ create: { width: 80, height: 60, channels: 3, background: '#7a8389' } }).png().toBuffer(),
    scene(1).blur(22).png().toBuffer(),
  ]);
  pictures = { a, b, smallA, smallB, almostA, blank, blurred };
  script = await buildFixture();
  browser = await chromium.launch();
});

after(() => browser?.close());

function wordImage(number, bytes) {
  return { number, bytes: bytes.toString('base64'), type: bytes[0] === 0xff ? 'image/jpeg' : 'image/png' };
}

function media(route, body, contentType = 'image/png') {
  return route.fulfill({ contentType, body });
}

function waitForStart(started) {
  return Promise.race([started, new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Expected library request did not start')), 3000).unref();
  })]);
}

async function withPage(run, reply) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addCookies([{ name: 'auth-fixture', value: 'keep-local', url: origin }]);
  const requests = [], unexpected = [];
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.href === origin + '/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/fixture.js"></script>' });
    }
    if (url.href === origin + '/fixture.js') return route.fulfill({ contentType: 'application/javascript', body: script });
    if (url.origin === origin && url.pathname.startsWith('/api/image/')) {
      requests.push({ path: url.pathname, search: url.search, method: req.method(), body: req.postData(), headers: req.headers() });
      return reply(route, url.pathname.split('/').at(-1));
    }
    unexpected.push(url.href);
    return route.abort();
  });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => window.fixture);
    await run(page, requests);
    assert.deepEqual(unexpected, []);
    for (const request of requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.body, null);
      assert.equal(request.headers.cookie, undefined);
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers.referer, undefined);
      assert.equal(request.search, '?ma=fixture&e=1&s=fixture-signature');
    }
  } finally { await context.close(); }
}

function suggest(page, images, photos) {
  return page.evaluate(({ images, photos }) => window.fixture.suggest(images, photos), { images, photos });
}

test('matches resized JPEG and WebP thumbnails in document order without reading originals', async () => {
  await withPage(async (page, requests) => {
    const result = await suggest(page, [wordImage(8, pictures.b), wordImage(3, pictures.a), wordImage(11, pictures.a)],
      [photo(45, 'a'), photo(19, 'b')]);
    assert.deepEqual(result, [[8, 19, true], [3, 45, true], [11, 45, true]]);
    assert.deepEqual(requests.map(request => request.path).sort(), ['/api/image/uploads/a', '/api/image/uploads/b']);
  }, (route, name) => name === 'a' ? media(route, pictures.smallA, 'image/jpeg') : media(route, pictures.smallB, 'image/webp'));
});

test('finds center, off-center and portrait crops without committing ambiguous matches', async () => {
  const original = await scene(1).composite([
    { input: { create: { width: 44, height: 57, channels: 3, background: '#d44740' } }, left: 80, top: 62 },
    { input: { create: { width: 37, height: 18, channels: 3, background: '#266049' } }, left: 142, top: 124 },
  ]).png().toBuffer();
  const crops = [
    { left: 12, top: 9, width: 216, height: 162 },
    { left: 7, top: 19, width: 211, height: 153 },
    { left: 60, top: 0, width: 120, height: 180 },
  ];
  await withPage(async page => {
    const candidates = [photo(41, 'b'), photo(42, 'a')];
    const inputs = [];
    for (const rect of crops) {
      const jpeg = await sharp(original).extract(rect).resize(144).jpeg({ quality: 65 }).toBuffer();
      const image = wordImage(inputs.length + 1, jpeg);
      inputs.push(image);
      assert.deepEqual(await suggest(page, [image], candidates), [[image.number, 42, true]]);
      assert.deepEqual(await suggest(page, [image], candidates.slice(0, 1)), []);
      assert.deepEqual(await suggest(page, [image], [...candidates, photo(43, 'a')]), []);
    }
    // Distinct pictures pointing to the same candidate can be adjacent frames.
    assert.deepEqual(await suggest(page, inputs, candidates), []);
  }, (route, name) => name === 'a' ? media(route, original) : media(route, pictures.b, 'image/jpeg'));
});

test('rejects ties, near ties, unrelated photos and low-detail originals', async () => {
  await withPage(async (page, requests) => {
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.a)], [photo(2, 'a'), photo(3, 'a')]), []);
    assert.equal(requests.length, 1, 'same signed bytes fetched once while both photo IDs compete');
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.a)], [photo(2, 'a'), photo(3, 'another-a')]), []);
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.b)], [photo(2, 'a')]), []);
    const before = requests.length;
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.blank), wordImage(2, pictures.blurred)], [photo(2, 'a')]), []);
    assert.equal(requests.length, before, 'low-detail Word images need no library reads');
  }, (route, name) => media(route, name === 'a' ? pictures.smallA : pictures.almostA, 'image/jpeg'));
});

test('blocks untrusted URLs and redirects, skips bad or oversized previews, and uses an eligible original only as a fallback', async () => {
  await withPage(async (page, requests) => {
    const wrongUrl = 'https://outside.invalid/api/image/remote?ma=fixture';
    const result = await suggest(page, [wordImage(1, pictures.b), wordImage(2, pictures.a.subarray(0, 8))], [
      photo(1, 'unused', { thumbUrl: wrongUrl, url: wrongUrl }),
      photo(2, 'unused', { thumbUrl: '/api/image/uploads/unsigned', url: '/api/image/uploads/unsigned' }),
      photo(3, 'unused', { thumbUrl: '/api/other?ma=fixture', url: '/api/other?ma=fixture' }),
      photo(4, 'broken'), photo(5, 'oversize'), photo(6, 'redirect'),
      photo(7, 'unused', { thumbUrl: wrongUrl, url: origin + imagePath('safe-original') + '#presentation' }),
      photo(8, 'unused', { thumbUrl: 'https://user:pass@word-photo-match.fixture/api/image/private?ma=fixture', url: wrongUrl }),
    ]);
    assert.deepEqual(result, [[1, 7, true]]);
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)).sort(), ['broken', 'oversize', 'redirect', 'safe-original']);
  }, (route, name) => {
    if (name === 'broken') return media(route, Buffer.from('wrong data'));
    if (name === 'oversize') return media(route, Buffer.alloc(2 * 1024 * 1024 + 1));
    if (name === 'redirect') return route.fulfill({ status: 302, headers: { Location: 'https://outside.invalid/image' } });
    return media(route, pictures.smallB, 'image/webp');
  });
});

test('rejects embedded controls and spaces before URL parsing, while accepting a trimmed Chinese path', async () => {
  await withPage(async (page, requests) => {
    const blocked = ['\0', '\t', '\n', '\u001f', ' ', '\u007f'].map((character, index) => {
      const url = imagePath('A' + character + '中');
      return photo(index + 1, 'unused', { thumbUrl: url, url });
    });
    const eligible = photo(20, 'unused', { thumbUrl: ' \n' + imagePath('中文') + '\t ' });
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.b)], [...blocked, eligible]), [[1, 20, true]]);
    assert.deepEqual(requests.map(request => decodeURIComponent(request.path.split('/').at(-1))), ['中文']);
  }, route => media(route, pictures.smallB, 'image/webp'));
});

test('limits concurrent library reads and the photo set', async () => {
  let inFlight = 0, peak = 0;
  await withPage(async (page, requests) => {
    const photos = Array.from({ length: 33 }, (_, i) => photo(i + 1, 'item-' + (i + 1)));
    assert.deepEqual(await suggest(page, [wordImage(1, pictures.a)], photos), []);
    assert.equal(requests.length, 30);
    assert.equal(peak, 3);
    assert.ok(requests.every(({ path }) => Number(path.split('-').at(-1)) <= 30));
  }, async route => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 30));
    try { await media(route, pictures.smallA, 'image/jpeg'); }
    finally { inFlight--; }
  });
});

test('propagates pre-abort and cancels in-flight requests without starting the rest', async () => {
  let reachedLimit;
  const started = new Promise(resolve => { reachedLimit = resolve; });
  let unblock;
  const hold = new Promise(resolve => { unblock = resolve; });
  let count = 0;
  await withPage(async (page, requests) => {
    const images = [wordImage(1, pictures.a)];
    const photos = Array.from({ length: 7 }, (_, i) => photo(i + 1, 'hold-' + i));
    const error = await page.evaluate(async ({ images, photos }) => {
      const controller = new AbortController();
      controller.abort();
      try { await window.fixture.suggest(images, photos, { signal: controller.signal }); }
      catch (error) { return error.name; }
    }, { images, photos });
    assert.equal(error, 'AbortError');
    assert.equal(requests.length, 0);
    await page.evaluate(({ images, photos }) => {
      window.matchAbort = new AbortController();
      window.pendingMatch = window.fixture.suggest(images, photos, { signal: window.matchAbort.signal })
        .then(() => 'resolved', error => error.name);
    }, { images, photos });
    try {
      await waitForStart(started);
      assert.equal(await page.evaluate(() => { window.matchAbort.abort(); return window.pendingMatch; }), 'AbortError');
      assert.equal(requests.length, 3);
    } finally { unblock(); }
  }, async route => {
    if (++count === 3) reachedLimit();
    await hold;
    await route.abort().catch(() => {});
  });
});

test('returns promptly when aborted during native decoding and closes a late bitmap', async () => {
  await withPage(async (page, requests) => {
    await page.evaluate(({ images, photos }) => {
      window.lateClosed = false;
      window.createImageBitmap = () => new Promise(resolve => {
        window.finishDecode = () => resolve({ close: () => { window.lateClosed = true; } });
      });
      window.matchAbort = new AbortController();
      window.pendingMatch = window.fixture.suggest(images, photos, { signal: window.matchAbort.signal })
        .then(() => 'resolved', error => error.name);
    }, { images: [wordImage(1, pictures.a)], photos: [photo(1, 'a')] });
    await page.waitForFunction(() => typeof window.finishDecode === 'function');
    assert.equal(await page.evaluate(() => { window.matchAbort.abort(); return window.pendingMatch; }), 'AbortError');
    await page.evaluate(() => window.finishDecode());
    await page.waitForFunction(() => window.lateClosed);
    assert.equal(requests.length, 0);
  }, route => route.abort());
});

test('cancels the run if the account changes before a signed read completes', async () => {
  let onRequest;
  const started = new Promise(resolve => { onRequest = resolve; });
  let unblock;
  const hold = new Promise(resolve => { unblock = resolve; });
  await withPage(async (page, requests) => {
    await page.evaluate(({ images, photos }) => {
      window.fixture.setToken('fixture-user');
      window.pendingMatch = window.fixture.suggest(images, photos).then(() => 'resolved', error => error.code);
    }, { images: [wordImage(1, pictures.a)], photos: [photo(1, 'a')] });
    try {
      await waitForStart(started);
      const status = await page.evaluate(() => { window.fixture.setToken('different-fixture-user'); return window.pendingMatch; });
      assert.equal(status, 'AUTH_SESSION_CHANGED');
      assert.equal(requests.length, 1);
    } finally { unblock(); }
  }, async route => {
    onRequest();
    await hold;
    await route.abort().catch(() => {});
  });
});
