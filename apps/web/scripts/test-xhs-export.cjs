const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { drawXhsCard } = require('../src/utils/xhsCardCanvas.js');
const { renderXhsPage } = require('../src/utils/xhsExport.js');

// Run the actual card layout. Only record drawing calls and allocated pixels.
function context(canvas, drawImage) {
  return {
    canvas, drawImage, save() {}, restore() {}, setTransform() {}, fillRect() {},
    beginPath() {}, arc() {}, fill() {}, stroke() {}, fillText() {},
    measureText() { return { width: 100 }; },
  };
}

function fixture(t, sizes, { failCopy = false } = {}) {
  const sources = sizes.map(([width, height]) => Object.freeze({ width, height }));
  const photos = new Map(sources.map((blob, id) => [id, { blob }]));
  const card = { title: '', body: '', theme: 'paper', photoIds: [...photos.keys()] };
  const controller = new AbortController();
  const { signal } = controller;
  const canvases = [], tiles = [], copies = [], live = new Set();
  const png = new Blob(['encoded'], { type: 'image/png' });
  function install(key, value) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  function bitmap(source) {
    assert.equal(live.size, 0, 'previous camera original still decoded');
    live.add(source);
    return { ...source, close() { assert.ok(live.delete(source), 'double close'); } };
  }
  function released(from = 0) {
    assert.equal(live.size, 0);
    for (const canvas of canvases.slice(from)) assert.deepEqual([canvas.width, canvas.height], [0, 0]);
  }
  install('createImageBitmap', async (blob, options) => {
    assert.equal(options.imageOrientation, 'from-image');
    assert.ok(sources.includes(blob));
    return bitmap(blob);
  });
  install('document', { createElement(name) {
    assert.equal(name, 'canvas');
    const page = !canvases.length;
    const canvas = {
      width: 0, height: 0,
      getContext() {
        return context(canvas, function (source, ...args) {
          if (page) tiles.push(args);
          else {
            if (failCopy) throw new Error('缩图失败');
            assert.equal(this.imageSmoothingQuality, 'high');
            copies.push([canvas.width, canvas.height]);
          }
        });
      },
      toBlob(done, type) {
        assert.deepEqual([this.width, this.height, type], [1080, 1440, 'image/png']);
        released(1);
        done(png);
      },
    };
    canvases.push(canvas);
    return canvas;
  } });
  const render = () => renderXhsPage(card, photos, 1, 3, signal, () => signal.throwIfAborted());
  return { render, released, bitmap, card, sources, tiles, copies, png, controller, install };
}

test('三张大图逐张释放，保留裁切分辨率，临界比例与预览同版，编码前回收副本', async t => {
  const f = fixture(t, [[3916, 5000], [7680, 4320], [4320, 7680]]);
  const preview = [];
  drawXhsCard(context({ width: 720, height: 960 }, (_, ...args) => preview.push(args)), f.card, f.sources);
  assert.equal(await f.render(), f.png);
  assert.equal(f.tiles.length, 3);
  assert.equal(f.copies.length, 3);
  f.tiles.forEach((args, i) => {
    const [w, h] = f.copies[i];
    assert.ok(w * h <= 2160 * 1200 && Math.max(w, h) <= 2160);
    assert.ok(args[2] >= args[6] && args[3] >= args[7], 'crop must cover the output tile');
    assert.deepEqual(args.slice(4), preview[i].slice(4));
  });
  f.released();
});

test('三图首张临界比例经图库缩略取整后，导出仍与预览同列，裁切按实际像素计算', async t => {
  const f = fixture(t, [[3134, 4002], [6000, 4000], [4000, 6000]]);
  const thumbnails = [[626, 800], [800, 533], [533, 800]]
    .map(([naturalWidth, naturalHeight]) => ({ naturalWidth, naturalHeight }));
  const preview = [];
  drawXhsCard(context({ width: 720, height: 960 }, (_, ...args) => preview.push(args)), f.card, thumbnails);
  await f.render();
  assert.equal(preview[0][7], 1180);
  assert.deepEqual(f.tiles.map(args => args.slice(4)), preview.map(args => args.slice(4)));
  const [sx, sy, sw, sh, , , w, h] = f.tiles[0];
  assert.ok(Math.abs((2 * sx + sw) / (2 * sy + sh) - 3134 / 4002) < 1e-9);
  assert.ok(Math.abs(sw / sh - w / h) < 1e-9);
  f.released();
});

test('单图原宽折合缩略图 455.5 像素时，导出中间画布不改变留边', async t => {
  const f = fixture(t, [[1822, 3200]]);
  const preview = [];
  drawXhsCard(context({ width: 144, height: 192 }, (_, ...args) => preview.push(args)), f.card,
    [{ naturalWidth: 456, naturalHeight: 800 }]);
  await f.render();
  assert.deepEqual(f.tiles[0].slice(4), preview[0].slice(4));
  f.released();
});

test('小图不额外放大复制，文字溢出时释放所有素材', async t => {
  const f = fixture(t, [[6000, 4000], [480, 320]]);
  f.card.body = '长稿'.repeat(500);
  await assert.rejects(f.render(), /文字放不下/);
  assert.equal(f.copies.length, 1);
  f.released();
});

test('第二张解码中取消立即退出，迟到位图也关闭，不再绘制', async t => {
  const f = fixture(t, [[6000, 4000], [4000, 6000], [3000, 4000]]);
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const decode = globalThis.createImageBitmap;
  globalThis.createImageBitmap = (source, options) => {
    if (source !== f.sources[1]) return decode(source, options);
    started.resolve();
    return late.promise;
  };
  const task = f.render();
  await started.promise;
  f.controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
  f.released();
  late.resolve(f.bitmap(f.sources[1]));
  await turn();
  f.released();
  assert.equal(f.copies.length, 1);
  assert.equal(f.tiles.length, 0);
});

test('缩图绘制异常时也释放原片、临时画布与导出画布', async t => {
  const f = fixture(t, [[6000, 4000]], { failCopy: true });
  await assert.rejects(f.render(), /缩图失败/);
  f.released();
});

function fallback(t, f, decode) {
  const revoke = t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(URL, 'createObjectURL', blob => { assert.equal(blob, f.sources[0]); return 'blob:local'; });
  let removed = false;
  f.install('Image', class {
    async decode() {
      assert.equal(this.src, 'blob:local');
      this.naturalWidth = 4000;
      this.naturalHeight = 6000;
      await decode?.();
    }
    removeAttribute(key) { removed = key === 'src'; }
  });
  return () => {
    assert.ok(removed);
    assert.deepEqual(revoke.mock.calls.map(call => call.arguments), [['blob:local']]);
    f.released();
  };
}

test('不支持位图方向选项时用本地图片的旋转后尺寸，回收对象地址', async t => {
  const f = fixture(t, [[6000, 4000]]);
  globalThis.createImageBitmap = async () => { throw new TypeError('unsupported'); };
  const released = fallback(t, f);
  assert.equal(await f.render(), f.png);
  assert.deepEqual(f.copies, [[1200, 1800]]);
  released();
});

test('没有位图 API，解码中取消也立即撤销本地地址', async t => {
  const f = fixture(t, [[6000, 4000]]);
  delete globalThis.createImageBitmap;
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const released = fallback(t, f, () => { started.resolve(); return late.promise; });
  const task = f.render();
  await started.promise;
  f.controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
  released();
  late.resolve();
  await turn();
  assert.equal(f.copies.length, 0);
});
