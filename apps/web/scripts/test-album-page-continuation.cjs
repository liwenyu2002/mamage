const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');

const usePagedItems = loadSource('usePagedItems.js', {
  react: React, './utils/mergePage': require('../src/utils/mergePage.js'),
}).default;

function albumPicker(t, delay = 0) {
  const root = hookRoot(t);
  let pages;
  const reads = [];
  function Picker({ album }) {
    const load = React.useCallback((page, signal, cursor) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      reads.push({ album, page, signal, cursor, resolve, reject });
      return promise;
    }, [album]);
    pages = usePagedItems(load, { delay });
    return null;
  }
  return {
    reads, get pages() { return pages; },
    open: album => React.act(async () => root.render(React.createElement(Picker, { album }))),
  };
}

test('延迟首屏前主动刷新只读取一次，不会被原定时器清空结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const picker = albumPicker(t, 250);
  const { reads } = picker;
  await picker.open('A');
  assert.equal(reads.length, 0);
  await React.act(async () => { picker.pages.refresh(); });
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  await React.act(async () => { t.mock.timers.tick(250); });
  assert.equal(reads.length, 1);
  assert.deepEqual(picker.pages.items, [{ id: 8 }]);
  await picker.open('B');
  await React.act(async () => { t.mock.timers.tick(249); });
  assert.equal(reads.length, 1);
  await React.act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(reads.map(r => r.album), ['A', 'B']);
});

test('同一游标只发一次续页请求，合并重叠记录后到末页即停止', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  const next = picker.pages.loadNext;
  await React.act(async () => { next(); next(); });
  assert.deepEqual(reads.map(r => [r.page, r.cursor]), [[1, undefined], [2, '8']]);
  await React.act(async () => {
    picker.pages.updateItems(items => items.filter(item => item.id !== 8));
    picker.pages.loadNext();
  });
  assert.equal(reads[1].signal.aborted, false);
  await React.act(async () => reads[1].resolve({ list: [{ id: 8 }, { id: 7 }], hasMore: false }));
  assert.deepEqual(picker.pages.items, [{ id: 7 }]);
  await React.act(async () => { next(); picker.pages.loadNext(); });
  assert.equal(reads.length, 2);
});

test('主动刷新仍能取消续页，晚到的旧页不能覆盖刷新结果', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true }));
  await React.act(async () => { picker.pages.loadNext(); });
  await React.act(async () => { picker.pages.refresh(); });
  assert.deepEqual(reads.map(r => r.page), [1, 2, 1]);
  assert.equal(reads[1].signal.aborted, true);
  await React.act(async () => reads[2].resolve({ list: [{ id: 9 }] }));
  await React.act(async () => reads[1].resolve({ list: [{ id: 7 }] }));
  assert.deepEqual(picker.pages.items, [{ id: 9 }]);
});

test('切换相册后旧的续页回调不能取消新相册首屏或复用旧游标', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  const stale = picker.pages;
  await picker.open('B');
  await React.act(async () => { stale.loadNext(); stale.refresh(); });
  assert.equal(reads[1].signal.aborted, false);
  assert.equal(reads.length, 2);
  await React.act(async () => reads[1].resolve({ list: [{ id: 5 }] }));
  assert.deepEqual(picker.pages.items, [{ id: 5 }]);
  assert.equal(picker.pages.busy, false);
});

test('首屏与续页失败后均可沿原页码和游标重试', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].reject(new Error('首屏失败')));
  await React.act(async () => { picker.pages.loadNext(); });
  await React.act(async () => reads[1].resolve({ list: [{ id: 2 }], hasMore: true, nextCursor: '2' }));
  await React.act(async () => { picker.pages.loadNext(); });
  await React.act(async () => reads[2].reject(new Error('续页失败')));
  await React.act(async () => { picker.pages.loadNext(); });
  assert.deepEqual(reads.map(r => [r.page, r.cursor]), [[1, undefined], [1, undefined], [2, '2'], [2, '2']]);
  await React.act(async () => reads[3].resolve({ list: [{ id: 1 }] }));
  assert.deepEqual(picker.pages.items, [{ id: 2 }, { id: 1 }]);
  assert.equal(picker.pages.error, '');
});
