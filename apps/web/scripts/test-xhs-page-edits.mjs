import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { photoPage, pickXhsPhotos, repairXhsPages } from '../src/utils/xhsPageEdits.mjs';
import { placeXhsCards, xhsCardRun } from '../src/utils/xhsCardPlacement.mjs';
import { normalizeXhsPages, xhsPhotoIds } from '../src/utils/xhsPages.mjs';

const poster = { kind: 'local', name: '日程.png', size: 33, mime: 'image/png', id: 'flyer' };
const title = { kind: 'card', title: '新生杯赛程', body: '比赛安排', photoIds: [], id: 'header', theme: 'blue' };
const collage = { ...title, id: 'match', photoIds: [9, 8] };
const [a, b, c] = [8, 9, 10].map(photoPage);

test('长图卡撤销后原样保存仍可重做，扩页和缩页复用已有图位及续页关系', async t => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (!name.startsWith('.')) return next(name, context);
      return { ...next(name.endsWith('.js') ? name : name + '.js', context), format: 'module' };
    },
  });
  t.after(() => hooks.deregister());
  const { recordNewsEdit, stepNewsEdit } = await import('../src/utils/newsWriterState.js');
  const { paginateXhsCard } = await import('../src/utils/xhsCardCanvas.js');
  const body = '上午九点在图书馆东门集合。'.repeat(100);
  const original = paginateXhsCard({ ...title, body });
  assert.ok(original.length >= 3);
  const base = { manual: true, extra: { xhsPages: original } };
  const save = (draft, text) => {
    const pages = draft.extra.xhsPages;
    const { start, end } = xhsCardRun(pages, pages[1]);
    const split = Object.freeze(paginateXhsCard({ ...pages[start], body: text }, pages.slice(start, end)));
    const arranged = placeXhsCards(pages, pages[1], split);
    assert.equal(arranged.indexOf(split[1]), 1);
    assert.equal(normalizeXhsPages(arranged), arranged);
    return recordNewsEdit(draft, { ...draft, extra: { xhsPages: arranged } });
  };
  const longer = save(base, body + body);
  const expanded = longer.extra.xhsPages;
  assert.ok(expanded.length > original.length);
  assert.deepEqual(expanded.slice(0, original.length).map(p => p.id), original.map(p => p.id));
  assert.equal(xhsCardRun(expanded, expanded[1]).end, expanded.length);
  const undone = stepNewsEdit(longer, 'undo');
  const unchanged = save(undone, body);
  assert.equal(unchanged.history.length, undone.history.length);
  assert.deepEqual(stepNewsEdit(unchanged, 'redo').extra.xhsPages, expanded);
  assert.deepEqual(save(longer, body).extra.xhsPages, original);
});

test('从续页修改时只重排连续的同组图卡，不改动海报、独立照片和手动改色的页面', () => {
  const second = { ...title, title: '', body: '上午场', continuationOf: title.id, id: 'p2' };
  const third = { ...second, body: '下午场', continuationOf: second.id, id: 'p3' };
  const mixed = [a, title, second, third, poster, b];
  assert.deepEqual(xhsCardRun(mixed, second), { start: 1, end: 4, position: 1 });
  assert.deepEqual(placeXhsCards(mixed, third, [collage]), [a, collage, poster, b]);
  assert.deepEqual(placeXhsCards([title, second, poster, third], second, [collage]), [collage, poster, third]);
  const changed = { ...third, theme: 'ink' };
  assert.deepEqual(placeXhsCards([title, second, changed], second, [collage]), [collage, changed]);
  assert.deepEqual(placeXhsCards([second, title, third], title, [collage]), [second, collage, third]);
});

test('零照片可做封面、追加内页，编辑时只替换当前页', () => {
  const first = placeXhsCards([], null, [title]);
  const mixed = placeXhsCards(first, null, [poster]);
  assert.deepEqual(normalizeXhsPages(mixed), [title, poster]);
  assert.deepEqual(xhsPhotoIds(mixed), []);
  const next = { ...title, body: '下午赛程' };
  assert.deepEqual(placeXhsCards(mixed, title, [next]), [next, poster]);
  assert.deepEqual(mixed, [title, poster]);
});

test('两张图拼成一页后不重复交付，图库添加或移除只影响独立照片', () => {
  const merged = placeXhsCards([a, poster, b, c], b, [collage]);
  assert.deepEqual(merged, [poster, collage, c]);
  assert.deepEqual(xhsPhotoIds(merged), [9, 8, 10]);
  assert.deepEqual(pickXhsPhotos(merged, [8]), [poster, collage, a]);
  assert.deepEqual(pickXhsPhotos(merged, []), [poster, collage]);
  assert.deepEqual(placeXhsCards([collage, a], collage, [title]), [title, a]);
  assert.deepEqual(placeXhsCards([a, b], a, [title]), [title, a, b]);
});

test('重选后保留已有图卡和海报在独立图片之间的位置', () => {
  assert.deepEqual(pickXhsPhotos([a, poster, b, title, c], [10, 9, 8]), [c, poster, b, title, a]);
  assert.deepEqual(pickXhsPhotos([a, poster, b, title, c], [9, 10]), [poster, b, title, c]);
  assert.deepEqual(pickXhsPhotos([a, poster, title], [8, 9]), [a, poster, title, b]);
});

test('图库缺图恢复保留图上文字和本机图片，不留空白页', () => {
  const empty = { ...collage, title: '', body: '  ', id: 'duo' };
  const draft = [a, poster, title, collage, empty, c];
  const repaired = repairXhsPages(draft, ['8', 9]);
  assert.deepEqual(normalizeXhsPages(repaired), [poster, title, { ...collage, photoIds: [] }, c]);
  assert.deepEqual(xhsPhotoIds(repaired), [10]);
  assert.deepEqual(xhsPhotoIds(repairXhsPages(draft, [8])), [9, 10]);
});
