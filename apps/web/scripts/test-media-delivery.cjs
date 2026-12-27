const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const JSZip = require('jszip');
const { downloadMediaDelivery, downloadImagePack } = require('../src/utils/mediaDelivery.js');
const { imageFileFromResponse, readImageFile } = require('../src/utils/imageFile.js');
const { bindTabWorkspace, setToken, TOKEN_KEY } = require('../src/services/sessionToken.js');

const jpeg = id => Uint8Array.from([0xff, 0xd8, 0xff, id]);
const displayProxy = id => '/api/image/uploads/' + id + '.jpg?ma=fixture';
const proxy = id => '/api/image/uploads/' + id + '.jpg?ma=fixture&original=1';
const response = id => new Response(jpeg(id), { headers: { 'Content-Type': 'image/jpeg' } });
const photos = [8, 3, 17].map(id => ({ id, url: 'https://untrusted.test/discard-me' }));
const input = { title: '一张封面/图', body: '正文\n第二段 🌿', photos, platform: 'xiaohongshu', workspaceId: 23 };

function fixture(t, { read = id => response(id), readPlacement, scheduleRelease = task => task(), source = ids => Response.json({
  items: ids.map(id => ({ id, url: proxy(id) })),
}) } = {}) {
  const values = new Map([[TOKEN_KEY, 'fake-session']]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key) };
  const downloads = [], revoked = [], requests = [], blobs = [];
  const events = new EventTarget();
  const globals = {
    localStorage: storage,
    window: { location: new URL('https://gallery.test'), localStorage: storage,
      addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
      setTimeout: scheduleRelease },
    document: { body: { appendChild() {} }, createElement() { return {
      click() { downloads.push(this.download); }, remove() {},
    }; } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  t.mock.method(URL, 'createObjectURL', blob => { blobs.push(blob); return 'blob:fixture'; });
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    requests.push({ path, options });
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    if (readPlacement && options.mode === 'cors') {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers, undefined);
      return readPlacement(path);
    }
    assert.equal(options.mode, 'same-origin');
    if (path === '/api/photos/delivery-sources') {
      assert.equal(options.headers.Authorization, 'Bearer fake-session');
      assert.equal(options.headers['x-mamage-unit-id'], '23');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.method, 'POST');
      return source(JSON.parse(options.body).photoIds, options);
    }
    const match = /^\/api\/image\/uploads\/(\d+)\.jpg\?ma=fixture(?:&original=1)?$/.exec(path);
    assert.ok(match, `unexpected URL ${path}`);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    return read(Number(match[1]), options);
  });
  return { downloads, blobs, requests, revoked, events };
}

test('packages selected photos in selection order, even when reads complete out of order', async t => {
  const pending = new Map();
  let peak = 0, active = 0;
  const f = fixture(t, { read: async id => {
    active++;
    peak = Math.max(peak, active);
    const result = Promise.withResolvers();
    pending.set(id, result.resolve);
    try { return await result.promise; }
    finally { active--; }
  } });
  const progress = [];
  const result = downloadMediaDelivery({ ...input, photos: [...photos, { id: 6 }],
    onProgress: event => progress.push(event) });
  await turn();
  assert.deepEqual([...pending.keys()], [8, 3, 17]);
  pending.get(17)(response(17));
  await turn();
  pending.get(6)(response(6));
  pending.get(3)(response(3));
  pending.get(8)(response(8));
  assert.equal(await result, 4);
  assert.equal(f.requests.filter(({ path }) => path === '/api/photos/delivery-sources').length, 1);
  assert.equal(peak, 3);
  assert.deepEqual(progress, [0, 1, 2, 3, 4].map(done => ({ done, total: 4 })));
  assert.deepEqual(f.downloads, ['一张封面_图-xiaohongshu.zip']);
  assert.deepEqual(f.revoked, ['blob:fixture']);
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  const names = ['图片/01_封面.jpg', '图片/02.jpg', '图片/03.jpg', '图片/04.jpg'];
  assert.deepEqual(Object.keys(zip.files), ['标题.txt', '正文.txt', ...names]);
  assert.equal(await zip.file('标题.txt').async('string'), input.title);
  assert.equal(await zip.file('正文.txt').async('string'), input.body);
  for (const [index, id] of [8, 3, 17, 6].entries()) {
    assert.deepEqual(await zip.file(names[index]).async('uint8array'), jpeg(id));
  }
});

test('duplicate selections reuse one source and one byte request but preserve every ZIP entry', async t => {
  const f = fixture(t);
  const selection = [photos[0], photos[1], photos[0]];
  assert.equal(await downloadMediaDelivery({ ...input, photos: selection }), 3);
  assert.deepEqual(f.requests.map(({ path }) => path), ['/api/photos/delivery-sources', proxy(8), proxy(3)]);
  assert.deepEqual(JSON.parse(f.requests[0].options.body), { photoIds: [8, 3] });
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  assert.deepEqual(await zip.file('图片/01_封面.jpg').async('uint8array'), jpeg(8));
  assert.deepEqual(await zip.file('图片/02.jpg').async('uint8array'), jpeg(3));
  assert.deepEqual(await zip.file('图片/03.jpg').async('uint8array'), jpeg(8));
});

test('小红书和微博只导出明确图题，并保留封面和实际图片序号', async t => {
  const f = fixture(t);
  const selection = [
    { ...photos[0], manuscriptCaption: '  稿件封面图题  ', caption: '旧字段', description: '视觉描述', personLabels: ['人物标签'] },
    { ...photos[1], manuscriptCaption: ' \n ', description: '仅照片描述', altText: '仅替代文本' },
    { ...photos[0], manuscriptCaption: '复用图的稿件图题\n第二行', aiCredit: 'AI 推断署名' },
  ];
  for (const [index, platform] of ['xiaohongshu', 'weibo'].entries()) {
    assert.equal(await downloadMediaDelivery({ ...input, platform, photos: selection }), 3);
    const zip = await JSZip.loadAsync(await f.blobs[index].arrayBuffer(), { checkCRC32: true });
    assert.equal(await zip.file('图题.txt').async('string'),
      '图片/01_封面：稿件封面图题\n\n图片/03：复用图的稿件图题\n第二行');
    assert.deepEqual(await zip.file('图片/01_封面.jpg').async('uint8array'), jpeg(8));
    assert.deepEqual(await zip.file('图片/03.jpg').async('uint8array'), jpeg(8));
  }
});

test('无明确图题及其他平台沿用原有 ZIP 文件内容', async t => {
  const f = fixture(t);
  await downloadMediaDelivery({ ...input, photos: [{ ...photos[0], caption: '未明确的图题', description: '描述', altText: '替代文本' }] });
  await downloadMediaDelivery({ ...input, platform: 'other', photos: [{ ...photos[0], manuscriptCaption: '明确图题' }] });
  for (const blob of f.blobs) {
    const zip = await JSZip.loadAsync(await blob.arrayBuffer(), { checkCRC32: true });
    assert.deepEqual(Object.keys(zip.files), ['标题.txt', '正文.txt', '图片/01_封面.jpg']);
  }
});

test('图题及图片标识计入 UTF-8 文本限额，超限不读取图片', async t => {
  const f = fixture(t);
  const options = { ...input, title: 'T', photos: [{ ...photos[0], manuscriptCaption: '图题🌿' }] };
  const used = Buffer.byteLength('T图片/01_封面：图题🌿');
  const body = 'a'.repeat(512 * 1024 - used);
  await assert.rejects(downloadMediaDelivery({ ...options, body: body + 'a' }), /图题.*512 KiB/);
  assert.deepEqual(f.requests, []);
  await downloadMediaDelivery({ ...options, body });
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  assert.equal(await zip.file('图题.txt').async('string'), '图片/01_封面：图题🌿');
  assert.equal(await zip.file('正文.txt').async('string'), body);
});

test('older AbortSignal implementations support exports and cancellation without a native helper or reason', async t => {
  const f = fixture(t);
  const throwIfAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'throwIfAborted');
  Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', { configurable: true, value: undefined });
  t.after(() => Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', throwIfAborted));
  const reason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason');
  Object.defineProperty(AbortSignal.prototype, 'reason', { configurable: true, get: () => undefined });
  t.after(() => Object.defineProperty(AbortSignal.prototype, 'reason', reason));
  assert.equal(await downloadMediaDelivery(input), 3);
  const controller = new AbortController();
  await assert.rejects(downloadMediaDelivery({ ...input, signal: controller.signal,
    onProgress: ({ done }) => { if (done === 1) controller.abort(); },
  }), { name: 'AbortError' });
  await assert.rejects(downloadMediaDelivery({ ...input, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.downloads.length, 1);
});

test('split image headers and payloads form CRC-checked ZIP entries without reading image Blobs back', async t => {
  const png = Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64'));
  const gif = Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
  const webp = Uint8Array.from(Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADMDOJaQAA3AAAAAA', 'base64'));
  const images = new Map([[8, png], [3, gif], [17, webp]]);
  const f = fixture(t, { read: id => new Response(new ReadableStream({
    start(controller) {
      const bytes = images.get(id);
      for (const [start, end] of [[0, 1], [1, 5], [5, 9], [9, bytes.length]]) {
        controller.enqueue(bytes.subarray(start, end));
      }
      controller.close();
    },
  }), { headers: { 'Content-Type': 'application/octet-stream' } }) });
  const originalRead = Blob.prototype.arrayBuffer;
  const blobRead = t.mock.method(Blob.prototype, 'arrayBuffer', () => assert.fail('unexpected Blob reread'));
  assert.equal(await downloadMediaDelivery(input), 3);
  assert.equal(blobRead.mock.callCount(), 0);
  const zip = await JSZip.loadAsync(await originalRead.call(f.blobs[0]), { checkCRC32: true });
  const names = ['图片/01_封面.png', '图片/02.gif', '图片/03.webp'];
  assert.deepEqual(Object.keys(zip.files), ['标题.txt', '正文.txt', ...names]);
  for (const [index, bytes] of [...images.values()].entries()) {
    assert.deepEqual(await zip.file(names[index]).async('uint8array'), bytes);
  }
});

test('six 16 MiB originals require a single 96 MiB read and no Blob reread', async t => {
  const chunk = new Uint8Array(64 * 1024);
  const selection = [8, 3, 17, 6, 21, 9].map(id => ({ id }));
  let bytesRead = 0;
  const f = fixture(t, { read: id => {
    const first = chunk.slice();
    first.set(jpeg(id));
    let count = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (count === 256) { controller.close(); return; }
        controller.enqueue(count === 0 ? first : chunk);
        count++;
        bytesRead += chunk.byteLength;
      },
    }));
  } });
  const blobRead = t.mock.method(Blob.prototype, 'arrayBuffer', () => assert.fail('unexpected Blob reread'));
  assert.equal(await downloadMediaDelivery({ ...input, photos: selection }), selection.length);
  assert.equal(bytesRead, 96 * 1024 * 1024);
  assert.equal(blobRead.mock.callCount(), 0);
  assert.deepEqual(f.requests.slice(1).map(({ path }) => path), selection.map(photo => proxy(photo.id)));
  assert.ok(f.blobs[0].size > bytesRead, 'ZIP includes the original byte payload and metadata');
});

test('workspace denials and foreign source addresses fail the whole export', async t => {
  const f = fixture(t, { source: ([id]) => id === 3 ? new Response(null, { status: 403 })
    : Response.json({ items: [{ id, url: 'https://untrusted.test/api/image/uploads/8.jpg' }] }) });
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [photos[1]] }), /403/);
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [photos[0]] }), /同源/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.downloads, []);
});

test('an invalid photo or streamed photo over its byte cap cannot produce a partial ZIP', async t => {
  let cancelled = false;
  const block = new Uint8Array(1024 * 1024);
  const f = fixture(t, { read: id => id === 8 ? new Response('not an image') : new Response(new ReadableStream({
    pull(controller) { controller.enqueue(block); },
    cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'image/png' } }) });
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [photos[0]] }), /第 1 张照片.*可识别/);
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [photos[1]] }), /第 1 张照片.*体积上限/);
  assert.equal(cancelled, true);
  assert.equal(f.downloads.length, 0);
});

test('caller cancellation and account changes stop active work and allow a later export', async t => {
  const f = fixture(t, { read: (_id, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  const controller = new AbortController();
  const first = downloadMediaDelivery({ ...input, signal: controller.signal });
  await turn();
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(f.requests.length, 4);
  const second = downloadMediaDelivery(input);
  await turn();
  setToken('different-session');
  await assert.rejects(second, { code: 'AUTH_SESSION_CHANGED' });
  assert.equal(f.blobs.length, 0);
  setToken('fake-session');
  assert.equal(await downloadMediaDelivery({ ...input, platform: 'weibo', photos: [] }), 0);
  assert.deepEqual(f.downloads, ['一张封面_图-weibo.zip']);
});

test('cancellation at final assembly does not publish an already constructed archive', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Blob');
  class AbortingBlob extends Blob {
    constructor(parts, options) {
      super(parts, options);
      if (options?.type === 'application/zip') controller.abort();
    }
  }
  Object.defineProperty(globalThis, 'Blob', { configurable: true, value: AbortingBlob });
  t.after(() => Object.defineProperty(globalThis, 'Blob', original));
  const selection = [{ ...photos[0], manuscriptCaption: '封面图题' }];
  await assert.rejects(downloadMediaDelivery({ ...input, photos: selection, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.downloads, []);
  assert.deepEqual(f.blobs, []);
});

test('missing manifest entries and failures after a completed image never deliver an incomplete ZIP', async t => {
  let manifestAttempts = 0;
  let completedImage;
  const didCompleteImage = new Promise(resolve => { completedImage = resolve; });
  const f = fixture(t, {
    source: ids => Response.json({ items: (++manifestAttempts === 1 ? ids.slice(0, -1) : ids).map(id => ({ id, url: proxy(id) })) }),
    read: async id => {
      if (id === 8) return response(id);
      await didCompleteImage;
      return new Response(null, { status: 404 });
    },
  });
  const selection = { ...input, photos: photos.slice(0, 2) };
  await assert.rejects(downloadMediaDelivery(selection), /完整的照片清单/);
  assert.equal(f.requests.length, 1);
  await assert.rejects(downloadMediaDelivery({ ...selection, onProgress: ({ done }) => { if (done) completedImage(); } }), /第 2 张照片.*无法读取配图/);
  assert.deepEqual(f.downloads, []);
});

test('duplicate entries still count towards the archive size cap', async t => {
  const bytes = new Uint8Array(16 * 1024 * 1024);
  bytes.set(jpeg(8));
  const f = fixture(t, { read: () => new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }) });
  await assert.rejects(downloadMediaDelivery({ ...input, photos: Array(7).fill(photos[0]) }), /合计超过 96 MiB/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.downloads, []);
});

test('parallel streams share the byte budget before any image finishes', async t => {
  const chunk = new Uint8Array(1024 * 1024);
  chunk.set(jpeg(8));
  const cancelled = new Set();
  const f = fixture(t, { read: id => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel() { cancelled.add(id); },
  }), { headers: { 'Content-Type': 'image/jpeg' } }) });
  const progress = [];
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [...photos, ...photos, ...photos],
    onProgress: item => progress.push(item.done),
  }), { code: 'DELIVERY_MEDIA_LIMIT' });
  assert.deepEqual(progress, [0]);
  assert.deepEqual(cancelled, new Set(photos.map(photo => photo.id)));
  assert.deepEqual(f.blobs, []);
});

test('repeated export reports a busy archive until the previous URL is revoked', async t => {
  const timers = [];
  const f = fixture(t, { scheduleRelease(task, delay) { timers.push(task); assert.equal(delay, 5000); } });
  t.after(() => timers.splice(0).forEach(task => task()));
  await downloadMediaDelivery(input);
  const traffic = f.requests.length;
  assert.deepEqual(f.revoked, []);
  await assert.rejects(downloadMediaDelivery(input), { code: 'DELIVERY_DOWNLOAD_PENDING' });
  assert.equal(f.requests.length, traffic);
  timers.shift()();
  assert.deepEqual(f.revoked, ['blob:fixture']);
  await downloadMediaDelivery(input);
  assert.equal(f.downloads.length, 2);
});

test('pagehide cancels open image readers and allows a later export', async t => {
  const cancelled = new Set();
  const f = fixture(t, { read: id => new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { cancelled.add(id); },
  }), { headers: { 'Content-Type': 'image/jpeg' } }) });
  const work = downloadMediaDelivery(input);
  await turn();
  f.events.dispatchEvent(new Event('pagehide'));
  await assert.rejects(work, { name: 'AbortError' });
  assert.deepEqual(cancelled, new Set(photos.map(photo => photo.id)));
  assert.deepEqual(f.downloads, []);
  assert.equal(await downloadMediaDelivery({ ...input, photos: [] }), 0);
});

for (const failure of ['cancel', 'network']) {
  const event = failure === 'cancel' ? 'cancellation' : 'network loss';
  test(`${event} after image bytes arrive discards the partial ZIP and permits retry`, async t => {
    const cancelled = new Set();
    let streamError;
    let hold = true;
    const f = fixture(t, { read: id => {
      if (!hold) return response(id);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(jpeg(id));
          if (id === 8) streamError = () => controller.error(new TypeError('connection dropped'));
        },
        pull() { return new Promise(() => {}); },
        cancel() { cancelled.add(id); },
      }));
    } });
    const controller = new AbortController();
    const progress = [];
    const work = downloadMediaDelivery({ ...input, signal: controller.signal, onProgress: item => progress.push(item.done) });
    await turn();
    assert.equal(typeof streamError, 'function');
    if (failure === 'cancel') controller.abort();
    else streamError();
    await assert.rejects(work, failure === 'cancel' ? { name: 'AbortError' } : /第 1 张照片.*connection dropped/);
    assert.deepEqual(cancelled, new Set(failure === 'cancel' ? [8, 3, 17] : [3, 17]));
    assert.deepEqual(progress, [0]);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.blobs, []);
    hold = false;
    assert.equal(await downloadMediaDelivery(input), 3);
  });
}

test('existing image callers can still read with or without a per-image limit', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.credentials, 'same-origin');
    assert.equal('onBytes' in options, false);
    return response(8);
  });
  const { blob, format } = await readImageFile('/fixture.jpg', { credentials: 'same-origin', maxBytes: 32 * 1024 * 1024 });
  assert.equal(format, 'jpg');
  assert.equal(blob.size, jpeg(8).byteLength);
  assert.equal((await imageFileFromResponse(response(8))).format, 'jpg');
  await assert.rejects(imageFileFromResponse(response(8), 3), /图片超过体积上限/);
});

test('too many photos and unsafe inputs fail before requesting data', async t => {
  const f = fixture(t);
  await assert.rejects(downloadMediaDelivery({ ...input, photos: Array(31).fill(photos[0]) }), /30/);
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [{ id: 8, type: 'video' }] }), /不是图库照片/);
  await assert.rejects(downloadMediaDelivery({ ...input, platform: '../weibo' }), /平台/);
  await assert.rejects(downloadMediaDelivery({ ...input, workspaceId: 'x' }), /工作空间/);
  await assert.rejects(downloadMediaDelivery({ ...input, body: '中'.repeat(200000) }), /512 KiB/);
  setToken(null);
  await assert.rejects(downloadMediaDelivery(input), /先登录/);
  assert.deepEqual(f.requests, []);
});

test('公众号只下载一个按文中位置编号的 ZIP，过期签名按图库 ID 合并刷新', async t => {
  const f = fixture(t);
  const data = [
    { photoId: 8, url: '/api/image/uploads/8.jpg?ma=expired' },
    { url: '/api/image/uploads/3.jpg?ma=expired#mamage-photo=3', kind: 'image' },
    { url: '/api/image/uploads/8.jpg?ma=old#mamage-photo=8', kind: 'bg' },
  ];
  assert.equal(await downloadImagePack({ baseName: 'ICAIS/纪要', photos: data, workspaceId: 23 }), 3);
  assert.deepEqual(f.downloads, ['ICAIS_纪要-图片.zip']);
  assert.deepEqual(f.requests.map(req => req.path), ['/api/photos/delivery-sources', displayProxy(8), displayProxy(3)]);
  assert.deepEqual(JSON.parse(f.requests[0].options.body).photoIds, [8, 3]);
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  assert.deepEqual(Object.keys(zip.files), ['图01.jpg', '图02.jpg', '图03.jpg']);
  for (const [index, id] of [8, 3, 8].entries()) {
    assert.deepEqual(await zip.file('图0' + (index + 1) + '.jpg').async('uint8array'), jpeg(id));
  }
});

test('公众号临时图库图无法复核编号时按原文位置报错，整包不读图', async t => {
  const f = fixture(t, { readPlacement: () => response(3) });
  const first = { photoId: 8, url: displayProxy(8) };
  for (const url of [displayProxy(3), proxy(3) + '#mamage-photo=0',
    'https://gallery.test/uploads/3.jpg?ma=fixture', displayProxy(3) + '#mamage-photo=3&mamage-photo=8']) {
    await assert.rejects(downloadImagePack({
      photos: [first, first, { url }], workspaceId: 23, onLargePack: () => assert.fail('不能转交图库打包'),
    }), /第 3 张配图无法核对图库编号/);
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.downloads, []);
});

test('公众号非图库文章插图和本地裁切按原顺序保留，不凭路径或参数单独判定图库图', async t => {
  const urls = ['https://gallery.test/api/image/guide.png', 'https://gallery.test/uploads/guide.jpg',
    'https://gallery.test/article/guide.jpg?ma=cover', 'https://example.test/api/image/guide.jpg?ma=cover',
    'blob:https://gallery.test/crop'];
  const f = fixture(t, { readPlacement: url => response(urls.indexOf(url) + 1) });
  await downloadImagePack({ photos: urls.map(url => ({ url })), workspaceId: 23 });
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  for (const [i] of urls.entries()) {
    assert.deepEqual(await zip.file('图0' + (i + 1) + '.jpg').async('uint8array'), jpeg(i + 1));
  }
});

test('公众号缺图、撤权或工作空间变化时不生成不完整的 ZIP', async t => {
  const paused = Promise.withResolvers();
  const f = fixture(t, { read: async id => { if (id === 3) await paused.promise; return response(id); } });
  const photos = [{ photoId: 8, url: proxy(8) }, { photoId: 3, url: proxy(3) }];
  const pack = { photos, workspaceId: 23 };
  await assert.rejects(downloadImagePack({ ...pack, photos: [...photos, { url: 'PHOTO:999' }] }), /第 3 张配图/);
  assert.equal(f.requests.length, 0);
  const unbind = bindTabWorkspace({ 'x-mamage-unit-id': '23' });
  const ongoing = downloadImagePack(pack);
  await turn();
  unbind();
  paused.resolve();
  await assert.rejects(ongoing, /工作空间/);
  assert.deepEqual(f.downloads, []);
});

test('公众号一张失败时指出原文序号，重试可一次下载全部图片', async t => {
  let revoked = true;
  const f = fixture(t, { read: id => id === 3 && revoked ? new Response('', { status: 403 }) : response(id) });
  const pack = { photos: [8, 8, 3].map(photoId => ({ url: proxy(photoId), photoId })), workspaceId: 23 };
  await assert.rejects(downloadImagePack(pack), /第 3 张/);
  assert.deepEqual(f.downloads, []);
  revoked = false;
  assert.equal(await downloadImagePack(pack), 3);
  assert.equal(f.downloads.length, 1);
});

test('公众号长文超过一批时，每 30 张复核一次，图片编号保留跨批次的复用位置', async t => {
  const f = fixture(t);
  const photos = Array.from({ length: 63 }, (_, index) => ({ photoId: index + 1, url: proxy(index + 1) }));
  photos.splice(31, 0, photos[3]);
  assert.equal(await downloadImagePack({ photos, workspaceId: 23 }), 64);
  const batches = f.requests.filter(r => r.path === '/api/photos/delivery-sources')
    .map(r => JSON.parse(r.options.body).photoIds);
  assert.deepEqual(batches.map(batch => batch.length), [30, 30, 3]);
  assert.deepEqual(batches.flat(), Array.from({ length: 63 }, (_, i) => i + 1));
  assert.equal(f.requests.length, 3 + 63);
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  assert.equal(Object.keys(zip.files).length, 64);
  for (const index of [0, 29, 30, 31, 32, 63]) {
    const n = String(index + 1).padStart(2, '0');
    assert.deepEqual(await zip.file('图' + n + '.jpg').async('uint8array'), jpeg(photos[index].photoId));
  }
});

test('排版裁切和外部插图保留各自像素，外站拿不到凭证、来源页或工作区', async t => {
  const crop = 'data:image/jpeg;base64,' + Buffer.from(jpeg(9)).toString('base64');
  const illustration = 'https://example.test/guide.jpg#mamage-photo=8';
  const f = fixture(t, { readPlacement(url) {
    if (url === crop) return response(9);
    assert.equal(url, illustration);
    return response(12);
  } });
  const photos = [crop, illustration, proxy(8)].map(url => ({ url, photoId: 8 }));
  await downloadImagePack({ photos, workspaceId: 23 });
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  for (const [i, id] of [9, 12, 8].entries()) {
    assert.deepEqual(await zip.file('图0' + (i + 1) + '.jpg').async('uint8array'), jpeg(id));
  }
  assert.deepEqual(f.requests.map(r => r.path), ['/api/photos/delivery-sources', crop, illustration, proxy(8)]);
});

test('大稿交给图库时保留正文顺序和同张图的调色版与原图，稿件标题不会随公众号图片上传', async t => {
  const f = fixture(t);
  let plan;
  await downloadImagePack({
    baseName: '内部未发稿件', workspaceId: 23, onLargePack: data => { plan = data; },
    photos: [displayProxy(8), proxy(3), proxy(8)].map((url, i) => ({
      url, photoId: [8, 3, 8][i], fileSize: 17 * 1024 * 1024,
    })),
  });
  assert.deepEqual(plan, {
    zipName: '公众号图片.zip', photoIds: [8, 3], articlePack: {
      platform: 'wechat_article', placements: [
        { id: 8, variant: 'display' }, { id: 3, variant: 'original' }, { id: 8, variant: 'original' },
      ],
    },
  });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.downloads, []);
});

test('11 张 9 MiB 预知大小的社交照片跳过本地原图请求，图题与首图编号一致', async t => {
  const f = fixture(t);
  const items = Array.from({ length: 11 }, (_, i) => ({ id: i + 2, url: displayProxy(i + 2),
    fileSize: 9 * 1024 * 1024, manuscriptCaption: i ? '' : ' 首图说明 ' }));
  let plan;
  await downloadMediaDelivery({ ...input, photos: items, onLargePack: data => { plan = data; } });
  assert.deepEqual(plan.photoIds, items.map(photo => photo.id));
  assert.deepEqual(plan.articlePack.placements, items.map(({ id }) => ({ id, variant: 'display' })));
  assert.deepEqual(plan.articlePack.texts, { title: input.title, body: input.body, captions: '图片/01_封面：首图说明' });
  assert.equal(plan.zipName, '一张封面_图-xiaohongshu.zip');
  assert.equal(JSON.stringify(plan).includes('ma=fixture'), false);
  assert.deepEqual(f.requests, []);
});

test('上传时没有大小记录的单张大图可交给图库，裁切图和失败的鉴权不会触发替代下载', async t => {
  const f = fixture(t, {
    read: id => id === 10 ? new Response(null, { status: 403 })
      : new Response(jpeg(id), { headers: { 'content-length': String(17 * 1024 * 1024) } }),
    readPlacement: () => response(1),
  });
  const plans = [];
  const onLargePack = data => { plans.push(data); };
  await downloadMediaDelivery({ ...input, platform: 'weibo', photos: [{ id: 8 }], onLargePack });
  assert.deepEqual(plans[0].articlePack.placements, [{ id: 8, variant: 'original' }]);
  assert.equal(plans[0].articlePack.platform, 'weibo');
  await assert.rejects(downloadImagePack({ workspaceId: 23, onLargePack, photos: [
    { photoId: 8, url: displayProxy(8) }, { photoId: 1, url: 'data:image/jpeg;base64,/9j/' },
  ] }), { code: 'DELIVERY_MEDIA_LIMIT' });
  await assert.rejects(downloadMediaDelivery({ ...input, photos: [{ id: 10 }], onLargePack }), /无法读取配图/);
  assert.equal(plans.length, 1);
  assert.deepEqual(f.downloads, []);
});

test('大稿先核对指定版本的大小，重复位置分别计入，但只向图库查一次', async t => {
  const f = fixture(t, { source: (ids, { body }) => {
    assert.deepEqual(JSON.parse(body), { photoIds: [8], includeSizes: true });
    const MiB = 1024 * 1024;
    return Response.json({ items: [{ id: 8, url: proxy(8), originalBytes: 15 * MiB, displayBytes: 1 * MiB }] });
  } });
  const edited = { photoId: 8, url: displayProxy(8) };
  const original = { photoId: 8, url: proxy(8) };
  let sent;
  const options = { workspaceId: 23, onLargePack: plan => { sent = plan; } };
  await downloadImagePack({ ...options, photos: [...Array(7).fill(original), edited] });
  assert.equal(sent.articlePack.placements.length, 8);
  assert.deepEqual(sent.photoIds, [8]);
  assert.deepEqual(f.requests.map(r => r.path), ['/api/photos/delivery-sources']);
  assert.equal(f.blobs.length, 0);
  sent = undefined;
  assert.equal(await downloadImagePack({ ...options, photos: [...Array(7).fill(edited), original] }), 8);
  assert.equal(sent, undefined);
  assert.equal(f.blobs.length, 1);
  assert.deepEqual(f.requests.slice(1).map(r => r.path), ['/api/photos/delivery-sources', displayProxy(8), proxy(8)]);
});

test('小稿不探测大小，服务端缺失或低估大小时仍受本机流式上限约束', async t => {
  let probes = 0;
  fixture(t, {
    source: (ids, { body }) => {
      if (JSON.parse(body).includeSizes) probes++;
      return Response.json({ items: ids.map(id => ({ id, url: proxy(id), originalBytes: 12 })) });
    },
    read: () => new Response(jpeg(8), { headers: { 'content-length': String(20 * 1024 * 1024) } }),
  });
  const plans = [];
  const onLargePack = data => { plans.push(data); };
  await downloadMediaDelivery({ ...input, onLargePack });
  assert.equal(probes, 0);
  await downloadMediaDelivery({ ...input, onLargePack, photos: Array(11).fill(photos[0]) });
  assert.equal(probes, 1);
  assert.equal(plans.length, 2);
  assert.equal(plans[1].articlePack.placements.length, 11);
});

const card = (id, photoIds = []) => ({ kind: 'card', id, theme: 'paper', title: '活动提示', body: '请带学生证', photoIds });
const original = photoId => ({ kind: 'photo', photoId });
const local = { kind: 'local', id: 'local-1', name: '私人海报.jpg', mime: 'image/jpeg', size: 4 };
const designed = { ...input, userId: 71, photos: [], xhsPages: [card('cover')] };
const png = index => Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, index);

// Keep the actual page validation, fetch, bitmap lifecycle, PNG encoding call,
// ZIP assembly and CRC checks. Replace only browser storage and drawing.
function pageFixture(t, options) {
  const f = fixture(t, options);
  const hooks = require('node:module').registerHooks({
    load(url, context, next) {
      const method = url.endsWith('/utils/xhsCardCanvas.js') ? 'drawXhsCard'
        : url.endsWith('/utils/xhsLocalImages.js') ? 'readXhsLocalImage' : null;
      if (!method) return next(url, context);
      return { shortCircuit: true, format: 'module',
        source: 'export const ' + method + ' = (...args) => document.' + method + '(...args);' };
    },
  });
  t.after(() => hooks.deregister());
  const draws = [], scopes = [], closed = [], canvases = [];
  const create = document.createElement;
  document.createElement = name => {
    if (name !== 'canvas') return create(name);
    const canvas = {
      getContext() { return { canvas }; },
      toBlob(done, type) {
        assert.equal(type, 'image/png');
        done(new Blob([png(this.index)], { type }));
      },
    };
    canvases.push(canvas);
    return canvas;
  };
  document.drawXhsCard = ({ canvas }, page, images, position) => {
    assert.deepEqual([canvas.width, canvas.height], [1080, 1440]);
    draws.push([page.id, images.map(image => image.id), position]);
    canvas.index = position.index;
    return { overflow: false };
  };
  document.readXhsLocalImage = async (page, scope) => {
    scopes.push([page.id, scope]);
    return new Blob([jpeg(91)], { type: page.mime });
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  globalThis.createImageBitmap = async blob => {
    const id = new Uint8Array(await blob.arrayBuffer())[3];
    return { id, close() { closed.push(id); } };
  };
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'createImageBitmap', previous);
    else delete globalThis.createImageBitmap;
  });
  return { ...f, scopes, draws, closed, canvases };
}

test('小红书按终稿混排，图库授权去重，卡片底图和本地文件名不另行导出', async t => {
  const f = pageFixture(t);
  const progress = [];
  const xhsPages = [card('cover', [17, 8]), local, original(8), card('last', [8]), original(3)];
  const count = await downloadMediaDelivery({ ...designed, xhsPages,
    photos: photos.map(photo => ({ ...photo, manuscriptCaption: '图题' + photo.id })),
    onProgress: event => progress.push(event) });
  assert.equal(count, 5);
  assert.deepEqual(progress, Array.from({ length: 6 }, (_, done) => ({ done, total: 5 })));
  assert.deepEqual(f.requests.map(r => r.path), ['/api/photos/delivery-sources', proxy(17), proxy(8), proxy(3)]);
  assert.deepEqual(JSON.parse(f.requests[0].options.body), { photoIds: [17, 8, 3] });
  assert.deepEqual(f.scopes, [[local.id, { userId: 71, workspaceId: 23 }]]);
  assert.deepEqual(f.draws, [['cover', [17, 8], { index: 0, total: 5 }], ['last', [8], { index: 3, total: 5 }]]);
  assert.deepEqual(f.closed, [17, 8, 8]);
  assert.ok(f.canvases.every(canvas => !canvas.width && !canvas.height));
  const zip = await JSZip.loadAsync(await f.blobs[0].arrayBuffer(), { checkCRC32: true });
  const names = ['图片/01_封面.png', '图片/02.jpg', '图片/03.jpg', '图片/04.png', '图片/05.jpg'];
  assert.deepEqual(Object.keys(zip.files), ['标题.txt', '正文.txt', '图题.txt', ...names]);
  assert.equal(await zip.file('图题.txt').async('string'), '图片/03：图题8\n\n图片/05：图题3');
  for (const [i, expected] of [png(0), jpeg(91), jpeg(8), png(3), jpeg(3)].entries()) {
    assert.deepEqual(await zip.file(names[i]).async('uint8array'), expected);
  }
});

test('小红书纯文字卡和本地图均不请求图库，微博忽略设计数据', async t => {
  const f = pageFixture(t);
  assert.equal(await downloadMediaDelivery({ ...designed, title: '', body: '' }), 1);
  assert.equal(await downloadMediaDelivery({ ...designed, workspaceId: null, xhsPages: [local] }), 1);
  assert.equal(await downloadMediaDelivery({ ...designed, xhsPages: [local, card('hidden')], platform: 'weibo' }), 0);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.scopes, [[local.id, { userId: 71, workspaceId: null }]]);
  assert.deepEqual(f.draws, [['cover', [], { index: 0, total: 1 }]]);
  for (const [i, names] of [['图片/01_封面.png'], ['图片/01_封面.jpg'], []].entries()) {
    const zip = await JSZip.loadAsync(await f.blobs[i].arrayBuffer(), { checkCRC32: true });
    assert.deepEqual(Object.keys(zip.files), ['标题.txt', '正文.txt', ...names]);
  }
});

test('小红书设计页无效、缺图、溢出或图片超限均不下载残包，不交给图库', async t => {
  const f = pageFixture(t, { read: () => new Response(jpeg(8), { headers: { 'content-length': String(17 * 1024 * 1024) } }) });
  const plans = [];
  const save = xhsPages => downloadMediaDelivery({ ...designed, photos, xhsPages, onLargePack: plan => plans.push(plan) });
  await assert.rejects(save([card('bad', [0])]), /页面无效/);
  await assert.rejects(save([card('lost', [99])]), /缺少图库/);
  await assert.rejects(save([{ ...local, size: 16 * 1024 * 1024 + 1 }]), /16 MiB/);
  document.drawXhsCard = () => ({ overflow: true });
  await assert.rejects(save([local, card('full')]), /第 2 页.*拆分/);
  document.readXhsLocalImage = async () => { throw new Error('本机找不到'); };
  await assert.rejects(save([local]), /第 1 页.*本机找不到/);
  assert.deepEqual(f.requests, []);
  await assert.rejects(save([card('large', [8])]), /体积上限/);
  assert.deepEqual(f.downloads, []);
  assert.deepEqual(plans, []);
});

test('本机图片必须绑定当前账号和工作空间，切换时不输出 ZIP', async t => {
  const f = pageFixture(t);
  const save = overrides => downloadMediaDelivery({ ...designed, xhsPages: [local], ...overrides });
  await assert.rejects(save({ userId: undefined }), /账号/);
  await assert.rejects(save({ workspaceId: undefined }), /工作空间/);
  const detach = bindTabWorkspace({ 'x-mamage-unit-id': '24' });
  await assert.rejects(save(), /工作空间/);
  detach();
  assert.deepEqual(f.scopes, []);
  document.readXhsLocalImage = async () => {
    setToken('next-session');
    return new Blob([jpeg(91)], { type: local.mime });
  };
  await assert.rejects(save(), /登录账号已切换/);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.downloads, []);
});

test('设计卡解码中取消立即结束，迟到的位图会释放，撤权无法输出残包', async t => {
  let denied = false;
  const f = pageFixture(t, { source: ids => denied ? new Response(null, { status: 403 })
    : Response.json({ items: ids.map(id => ({ id, url: proxy(id) })) }) });
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  globalThis.createImageBitmap = () => { started.resolve(); return pending.promise; };
  const controller = new AbortController();
  const data = { ...designed, photos, xhsPages: [card('cover', [8]), local] };
  const task = downloadMediaDelivery({ ...data, signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
  let closed = false;
  pending.resolve({ close() { closed = true; } });
  await turn();
  assert.ok(closed);
  denied = true;
  await assert.rejects(downloadMediaDelivery(data), /403/);
  assert.deepEqual(f.scopes, []);
  assert.deepEqual(f.downloads, []);
});

test('小红书按成品页数限制拼图，超过 30 张底图分批复核', async t => {
  const f = pageFixture(t);
  const ids = Array.from({ length: 33 }, (_, i) => i + 1);
  const xhsPages = Array.from({ length: 11 }, (_, i) => card('page' + i, ids.slice(i * 3, i * 3 + 3)));
  const data = { ...designed, photos: ids.map(id => ({ id })), xhsPages };
  await assert.rejects(downloadMediaDelivery({ ...data, xhsPages: Array.from({ length: 31 }, (_, i) => card('p' + i)) }), /页面无效/);
  assert.deepEqual(f.requests, []);
  assert.equal(await downloadMediaDelivery(data), 11);
  const batches = f.requests.filter(r => r.path === '/api/photos/delivery-sources');
  assert.deepEqual(batches.map(r => JSON.parse(r.options.body).photoIds), [ids.slice(0, 30), ids.slice(30)]);
  assert.deepEqual(f.closed, ids);
  assert.equal(f.downloads.length, 1);
});

test('混排本地图片、图库底图和设计 PNG 共用本地体积上限，不触发图库代打包', async t => {
  const f = pageFixture(t);
  const locals = Array.from({ length: 6 }, (_, i) => ({ ...local, id: 'large' + i, size: 16 * 1024 * 1024 }));
  const plans = [];
  const save = xhsPages => downloadMediaDelivery({ ...designed, photos, xhsPages, onLargePack: plan => plans.push(plan) });
  await assert.rejects(save([...locals, local]), /96 MiB/);
  await assert.rejects(save([card('text'), ...locals]), /96 MiB/);
  assert.deepEqual(f.requests, []);
  await assert.rejects(save([card('photo', [8]), ...locals]), /96 MiB/);
  assert.deepEqual(f.scopes, []);
  assert.deepEqual(plans, []);
  assert.deepEqual(f.downloads, []);
});
