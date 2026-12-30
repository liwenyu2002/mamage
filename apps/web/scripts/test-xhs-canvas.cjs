const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { join } = require('node:path');

const source = readFileSync(join(__dirname, '../src/utils/xhsCardCanvas.js'), 'utf8');
const engineUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source);
const engine = import(engineUrl);

function card(overrides = {}) {
  return Object.freeze({ kind: 'card', id: 'notice', theme: 'paper', title: '校园开放日',
    body: '时间：周六 09:00\n地点：图书馆', photoIds: Object.freeze([]), ...overrides });
}

// Record vector calls and source rectangles only. No browser, fonts or image fixtures.
async function paint(page, sources = [], width = 1080, renderer = engine) {
  const { drawXhsCard } = await renderer;
  const texts = [], tiles = [], fills = [];
  let depth = 0;
  function gradient(...args) {
    return { stops: [args], addColorStop(...stop) { this.stops.push(stop); } };
  }
  const ctx = {
    canvas: { width, height: width * 4 / 3 },
    save() { depth++; }, restore() { depth--; },
    setTransform(...args) { assert.deepEqual(args, [width / 1080, 0, 0, width / 1080, 0, 0]); },
    createLinearGradient: gradient, createRadialGradient: gradient,
    beginPath() {}, arc() {}, ellipse() {}, fill() {}, stroke() {}, translate() {}, rotate() {},
    fillRect(...rect) { fills.push([this.fillStyle.stops || this.fillStyle, ...rect]); },
    measureText(text) { return { width: Array.from(text).length * Number(this.font.match(/(\d+)px/)[1]) }; },
    fillText(value, x, y, limit) {
      assert.ok(x >= 0 && limit > 0 && x + limit <= 1080 && y > 0 && y < 1440);
      texts.push({ value, x, y, limit, font: this.font, color: this.fillStyle });
    },
    drawImage(...args) { tiles.push(args); },
  };
  const { overflow } = drawXhsCard(ctx, page, sources, { index: 1, total: 3 });
  assert.equal(depth, 0);
  return { overflow, texts, tiles, fills };
}

test('三个主题仅呈现原稿，活动字段有强调，等比缩略图与导出排字一致', async () => {
  const colors = new Set(), backgrounds = new Set();
  for (const theme of ['paper', 'blue', 'ink']) {
    const page = card({ theme });
    const full = await paint(page);
    assert.deepEqual(await paint(page, [], 270), full);
    assert.equal(full.overflow, false);
    assert.equal(full.texts.map(t => t.value).join(''), page.title + page.body.replace('\n', ''));
    assert.equal(full.texts[0].value, page.title);
    backgrounds.add(full.fills[0][0]);
    colors.add(full.texts[0].color);
    const label = full.texts.find(t => t.value === '时间：');
    const value = full.texts.find(t => t.value.includes('09:00'));
    assert.equal(label.y, value.y);
    assert.notEqual(label.color, value.color);
  }
  assert.equal(colors.size, 3);
  assert.equal(backgrounds.size, 3);
});

test('大字封面自动平衡标题，正文避开行首闭标点、行尾开标点和 emoji 内部', async () => {
  const cover = await paint(card({ title: '一起去看春天', body: '' }));
  assert.deepEqual(cover.texts.map(t => t.value), ['一起去', '看春天']);
  assert.match(cover.texts[0].font, /1\d\dpx/);
  const family = '👨‍👩‍👧‍👦';
  const body = ('请同学们一起，来《校园》看展！' + family + '🇨🇳👍🏽e\u0301').repeat(4);
  const { texts, overflow } = await paint(card({ title: '', body }));
  assert.equal(overflow, false);
  assert.equal(texts.map(t => t.value).join(''), body);
  for (const { value } of texts) {
    assert.doesNotMatch(value, /^[，》！]|《$/);
    assert.doesNotMatch(value.replaceAll(family, '').replaceAll('🇨🇳', '').replaceAll('👍🏽', '').replaceAll('e\u0301', ''), /[👨👩👧👦🇨🇳👍🏽\u0301]/u);
  }
});

test('窄屏标题平衡时保留中文词语和日期，预览与导出折行一致', async () => {
  for (const [title, token] of [
    ['相约春日市集', '春日'], ['欢迎参加春日游园会', '春日'],
    ['相约10月12日见', '10月12日'], ['相约3月8日', '3月8日'],
    ['相约2026年10月12日', '2026年10月12日'], ['开幕2026-03-08', '2026-03-08'],
    ['周六见09:00', '09:00'], ['相约10/12见', '10/12'],
  ]) {
    const page = card({ title, body: '' });
    const preview = await paint(page, [], 216);
    assert.deepEqual(preview, await paint(page));
    const lines = preview.texts.map(t => t.value);
    assert.equal(preview.overflow, false);
    assert.equal(lines.join(''), title);
    assert.ok(lines.length > 1 && lines.some(line => line.includes(token)), lines.join('|'));
    for (const { value, font, limit } of preview.texts) {
      const ems = Array.from(value).reduce((sum, char) => sum + (char.charCodeAt(0) < 128 ? 0.6 : 1), 0);
      assert.ok(ems * Number(font.match(/(\d+)px/)[1]) <= limit, value);
    }
  }
});

test('短文按词和句读换行，内页预览和导出都保留数量短语、日期和活动时间', async () => {
  const title = '怎样才算\n解决了？';
  for (const [body, phrase] of [
    ['看他们能否独立完成，还在哪一步需要帮忙。下一次迭代，就从这里开始。', '哪一步'],
    ['同学们请在教学楼门口集合，10月12日开放。', '10月12日'],
    ['开放日当天请在报告厅门口09:00签到。', '09:00'],
  ]) {
    const page = card({ title, body });
    const preview = await paint(page, [], 216);
    assert.deepEqual(preview, await paint(page));
    const lines = preview.texts.map(t => t.value);
    assert.equal(preview.overflow, false);
    assert.equal(lines.join(''), title.replace('\n', '') + body);
    assert.ok(lines.some(line => line.includes(phrase)), lines.join('|'));
  }
});

test('标题保留手动换行、标点与字素，过长单词仍能按列宽拆开', async () => {
  const title = '👩🏽‍🎓《春日》\r\n' + 'A'.repeat(35) + '\n报名';
  const { texts, overflow } = await paint(card({ title, body: '' }));
  assert.equal(overflow, false);
  assert.equal(texts[0].value, '👩🏽‍🎓《春日》');
  assert.equal(texts.at(-1).value, '报名');
  assert.equal(texts.map(t => t.value).join(''), title.replace(/[\r\n]/g, ''));
  for (const { value, font, limit } of texts.slice(1, -1)) {
    assert.ok(value.length * 0.6 * Number(font.match(/(\d+)px/)[1]) <= limit);
  }
});

test('分词只处理标题一次，分词器异常时仍可完整排版', async t => {
  const segment = Intl.Segmenter.prototype.segment;
  const calls = [];
  t.mock.method(Intl.Segmenter.prototype, 'segment', function (text) {
    if (this.resolvedOptions().granularity === 'word') {
      calls.push(text);
      throw new RangeError('不支持中文分词');
    }
    return segment.call(this, text);
  });
  const title = '校园春日开放日';
  const body = '欢迎参加\r\n'.repeat(180);
  const { paginateXhsCard } = await engine;
  const pages = paginateXhsCard(card({ title, body }));
  assert.deepEqual(calls, [title]);
  assert.ok(pages.length > 1);
  assert.equal(pages.map(p => p.body).join(''), body);
  const { texts, overflow } = await paint(pages[0]);
  assert.equal(overflow, false);
  assert.equal(texts.map(t => t.value).join(''), title + pages[0].body.replace(/[\r\n]/g, ''));
});

test('分词器初始化失败时仍能保留日期和复合表情', async t => {
  t.mock.method(Intl, 'Segmenter', function () { throw new RangeError('不支持该区域'); });
  const fallback = import(engineUrl + '#fallback');
  const title = '相约10月12日👩🏽‍🎓';
  const page = card({ title, body: '' });
  const { texts, overflow } = await paint(page, [], 216, fallback);
  assert.equal(overflow, false);
  assert.equal(texts.map(t => t.value).join(''), title);
  assert.ok(texts.some(t => t.value.includes('10月12日')));
  assert.ok(texts.some(t => t.value.includes('👩🏽‍🎓')));
});

test('横竖图、两图及三图按顺序等比取景，未载入时保留版位', async () => {
  const wide = { width: 1800, height: 900 }, tall = { width: 800, height: 1200 };
  for (const sources of [[wide], [tall], [wide, wide], [tall, tall], [wide, tall, wide], [tall, wide, tall]]) {
    const page = card({ photoIds: sources.map((_, i) => i + 1) });
    const { tiles, texts, overflow } = await paint(page, sources);
    assert.equal(overflow, false);
    assert.deepEqual((await paint(page)).texts, texts);
    assert.equal(tiles.length, sources.length);
    tiles.forEach(([source, sx, sy, sw, sh, x, y, w, h], i) => {
      assert.equal(source, sources[i]);
      assert.ok(sx >= -1e-6 && sy >= -1e-6 && sx + sw <= source.width + 1e-6 && sy + sh <= source.height + 1e-6);
      assert.ok(w > 0 && h > 0 && x >= 0 && x + w <= 1080 && y >= 0 && y + h < texts[0].y);
      assert.ok(Math.abs(sw / sh - w / h) < 1e-6);
      for (const [, , , , , a, b, c, d] of tiles.slice(0, i)) {
        assert.ok(a + c <= x || b + d <= y || x + w <= a || y + h <= b);
      }
    });
  }
});

test('两图横竖排版与单图留边采用缩略图同一比例，临界点两侧仍能切换', async () => {
  for (const [width, height, thumbWidth, stacked] of [[3134, 4002, 626, false], [3916, 5000, 627, true]]) {
    const page = card({ title: '', body: '', photoIds: [1, 2] });
    const originals = [{ width, height }, { width, height }];
    const thumbs = originals.map(() => ({ naturalWidth: thumbWidth, naturalHeight: 800 }));
    const boxes = async images => (await paint(page, images)).tiles.map(tile => tile.slice(5));
    const preview = await boxes(thumbs);
    assert.equal(preview[0][0] === preview[1][0], stacked);
    assert.deepEqual(await boxes(originals), preview);
  }
  const single = card({ title: '', body: '', photoIds: [1] });
  const full = await paint(single, [{ width: 4002, height: 3134 }]);
  const preview = await paint(single, [{ width: 800, height: 626 }], 144);
  assert.deepEqual(full.tiles[0].slice(5), preview.tiles[0].slice(5));
});

test('长稿完整切分且不改原件，续页只含正文，每页都可直接绘制', async () => {
  const { paginateXhsCard } = await engine;
  const body = '  开放时间：09:00—17:00\r\n欢迎《摄影》社团👩🏽‍🎓一起体验！\n\n'.repeat(86);
  const original = card({ body, photoIds: Object.freeze([51, 15, 23]), theme: 'ink' });
  assert.equal((await paint(original)).overflow, true);
  const pages = paginateXhsCard(original);
  assert.ok(pages.length > 1 && pages.length <= 30);
  assert.equal(new Set(pages.map(p => p.id)).size, pages.length);
  assert.equal(pages[0].id, original.id);
  assert.equal(Object.hasOwn(pages[0], 'continuationOf'), false);
  assert.deepEqual(pages.slice(1).map(page => page.continuationOf), pages.slice(0, -1).map(page => page.id));
  assert.equal(pages.map(p => p.title).join(''), original.title);
  assert.deepEqual(pages.flatMap(p => p.photoIds), original.photoIds);
  assert.equal(pages.map(p => p.body).join(''), body);
  for (const page of pages) {
    assert.equal(page.theme, original.theme);
    const { overflow, texts } = await paint(page);
    assert.equal(overflow, false);
    assert.equal(texts.map(t => t.value).join(''), page.title + page.body.replace(/[\r\n]/g, ''));
    assert.deepEqual(paginateXhsCard(page), [page]);
  }
});

test('混排长稿自动分页后可原样回填，重编辑续页加入标题或照片即独立成卡', async () => {
  const { paginateXhsCard } = await engine;
  const { normalizeXhsPages } = await import('../src/utils/xhsPages.mjs');
  const { xhsNoteText, xhsCardText } = await import('../src/utils/xhsCardText.mjs');
  const body = '欢迎参加 Campus Open Day 👩🏽‍🎓 '.repeat(90) + '\r\n\r\n  第二站';
  const pages = JSON.parse(JSON.stringify(paginateXhsCard(card({ body, photoIds: [17] }))));
  assert.ok(pages.length > 2);
  assert.equal(normalizeXhsPages(pages), pages);
  assert.deepEqual(xhsNoteText(pages), { title: pages[0].title, text: body });
  assert.equal(xhsCardText(pages), pages[0].title + '\n' + body.replace(' \r\n\r\n', '\n\n'));
  for (const change of [{ title: '独立场次' }, { photoIds: [12] }]) {
    const [edited] = paginateXhsCard({ ...pages[1], ...change });
    assert.equal(Object.hasOwn(edited, 'continuationOf'), false);
    assert.equal(pages[1].continuationOf, pages[0].id);
  }
});

test('无照片长图卡转稿时，笔记已有上午场仍保留续页下午场的相同地点', async () => {
  const { paginateXhsCard } = await engine;
  const { xhsManuscriptText } = await import('../src/utils/xhsCardText.mjs');
  const morning = ['上午场', '地点：报告厅', ...Array.from({ length: 20 }, (_, i) => '第' + (i + 1) + '组签到')].join('\n');
  const body = morning + '\n\n下午场\n地点：报告厅';
  const pages = paginateXhsCard(card({ body }));
  assert.ok(pages.length > 1);
  assert.equal(xhsManuscriptText(pages, pages[0].title, morning).body, body);
  assert.equal(xhsManuscriptText(pages, pages[0].title, body).body, body);
});

test('三张独立文字卡共用地点，笔记已写前两场时只补第三场', async () => {
  const { xhsManuscriptText } = await import('../src/utils/xhsCardText.mjs');
  const pages = ['上午场', '下午场', '晚场'].map((title, i) => card({ id: 'session-' + i, title, body: '地点：报告厅' }));
  const note = '上午场\n地点：报告厅\n\n下午场\n地点：报告厅';
  assert.equal(xhsManuscriptText(pages, '开放日', note).body, note + '\n\n晚场\n地点：报告厅');
});

test('长图卡中只摘中间一场，跨页拼回后按连续文字去重，前后场次不串行', async () => {
  const { paginateXhsCard } = await engine;
  const { xhsManuscriptText } = await import('../src/utils/xhsCardText.mjs');
  const morning = '上午场\n地点：报告厅\n' + '请按组签到。'.repeat(100);
  const afternoon = '下午场\n地点：报告厅';
  const evening = '晚场\n地点：操场';
  const pages = paginateXhsCard(card({ body: [morning, afternoon, evening].join('\r\n\r\n') }));
  assert.ok(pages.length > 1);
  assert.equal(xhsManuscriptText(pages, pages[0].title, afternoon).body, [afternoon, morning, evening].join('\n\n'));
  const selected = [morning, evening].join('\n\n');
  assert.equal(xhsManuscriptText(pages, pages[0].title, selected).body, selected + '\n\n' + afternoon);
});

test('只摘场次名称或只摘地点时，不拆散独立场次的标题和地点', async () => {
  const { xhsManuscriptText } = await import('../src/utils/xhsCardText.mjs');
  const pages = ['上午场', '晚场'].map((title, i) => card({ id: 's' + i, title, body: '地点：报告厅' }));
  const schedule = '上午场\n地点：报告厅\n\n晚场\n地点：报告厅';
  for (const note of ['晚场', '地点：报告厅']) {
    assert.equal(xhsManuscriptText(pages, '开放日', note).body, note + '\n\n' + schedule);
  }
  assert.equal(xhsManuscriptText(pages, '晚场', '').body, schedule);
  assert.equal(xhsManuscriptText(pages, '晚场', '地点：报告厅').body, '地点：报告厅\n\n上午场\n地点：报告厅');
});

test('笔记只摘晚场时，文章、社交稿和视频转稿都保留上午场与下午场各自的地点', async t => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(context.parentURL?.includes('/src/') && /^\.\.?\/[\w/]+$/.test(name) ? name + '.js' : name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { prepareTransfer } = require('../src/utils/manuscriptHandoff.js');
  const { socialNote } = require('../src/utils/socialNote.js');
  const source = 'xiaohongshu';
  const xhsPages = ['上午场', '下午场', '晚场'].map((title, i) => card({
    id: 'session-' + i, title, body: i === 1 ? '地点：操场' : '地点：报告厅',
  }));
  const content = { title: '开放日', markdownText: '晚场\n地点：报告厅', extra: { plainBody: true, xhsPages } };
  const note = socialNote(content, source, []);
  const result = prepareTransfer({ source, content, note, photos: [], open: true });
  const expected = '晚场\n地点：报告厅\n\n上午场\n地点：报告厅\n\n下午场\n地点：操场';
  for (const target of ['article', 'social', 'video']) {
    await t.test(target, () => {
      assert.equal(result[target].draft.text, expected);
      if (target !== 'video') assert.equal(result[target].draft.markdown, expected);
    });
  }
});

test('标题、正文和页数上限明确报错，不裁切文稿', async () => {
  const { paginateXhsCard } = await engine;
  assert.throws(() => paginateXhsCard(card({ title: '字'.repeat(81) })), /80/);
  assert.throws(() => paginateXhsCard(card({ body: '字'.repeat(20001) })), /20000/);
  assert.throws(() => paginateXhsCard(card({ body: '字'.repeat(20000) })), /本稿最多排30张图/);
  assert.throws(() => paginateXhsCard(card({ title: '行\n'.repeat(35) })), /换行/);
  const page = card({ title: '字'.repeat(80), photoIds: [42] });
  assert.equal((await paint(page)).overflow, false);
  assert.deepEqual(paginateXhsCard(page), [page]);
});

test('窄行内时间与日期整体换行', async () => {
  for (const token of ['09:00', '10-12', '10/12']) {
    const { texts } = await paint(card({ title: '', body: '签到时间为' + token + '开始' }));
    assert.ok(texts.some(({ value }) => value.includes(token)));
  }
});

test('满 30 页仍保留尾部换行，多一字才报页数超限', async () => {
  const { paginateXhsCard } = await engine;
  const full = paginateXhsCard(card({ title: '', body: '稿'.repeat(1500) }))[0];
  const body = full.body.repeat(30);
  const pages = paginateXhsCard(card({ title: '', body: body + '\r\n\n' }));
  assert.equal(pages.length, 30);
  assert.equal(pages.map(page => page.body).join(''), body + '\r\n\n');
  assert.throws(() => paginateXhsCard(card({ title: '', body: body + '稿' })), /30/);
});

test('长稿预览复用字宽，只测量当前页用到的不同字符', async t => {
  const seen = new Set();
  let calls = 0;
  const ruler = { measureText(char) { calls++; seen.add(char); return { width: 60 }; } };
  const page = card({ title: '', body: 'ABC'.repeat(6500) + 'Z' });
  const previous = global.document;
  global.document = { createElement: () => ({ getContext: () => ruler }) };
  t.after(() => {
    if (previous === undefined) delete global.document;
    else global.document = previous;
  });
  assert.equal((await paint(page)).overflow, true);
  assert.deepEqual([...seen], ['A', 'B', 'C']);
  assert.equal(calls, 3);
});
