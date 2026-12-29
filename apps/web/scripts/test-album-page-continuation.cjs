const assert = require('node:assert/strict');
const { test } = require('node:test');
const React = require('react');
const { hookRoot, loadSource } = require('./fixtures/hook.cjs');

const usePagedItems = loadSource('usePagedItems.js', {
  react: React, './utils/mergePage': require('../src/utils/mergePage.js'),
  './services/searchFailure': require('../src/services/searchFailure.js'),
}).default;

function albumPicker(t, delay = 0) {
  const root = hookRoot(t);
  let pages;
  const reads = [];
  function Picker({ album, enabled }) {
    const load = React.useCallback((page, signal, cursor) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      reads.push({ album, page, signal, cursor, resolve, reject });
      return promise;
    }, [album]);
    pages = usePagedItems(load, { delay, enabled });
    return null;
  }
  return {
    reads, get pages() { return pages; },
    open: (album, enabled = true) => React.act(async () => root.render(React.createElement(Picker, { album, enabled }))),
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

test('跨页刷新失败保留已读内容，重试从首屏替换，收缩至一页后停止', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  await React.act(async () => { picker.pages.loadNext(); });
  await React.act(async () => reads[1].resolve({ list: [{ id: 7 }], total: 3, hasMore: true, nextCursor: '7' }));
  const stale = picker.pages.loadNext;
  await React.act(async () => { picker.pages.refresh(); });
  await React.act(async () => reads[2].reject(new Error('刷新失败')));
  assert.equal(picker.pages.error, '刷新失败');
  assert.deepEqual(picker.pages.items, [{ id: 8 }, { id: 7 }]);
  assert.equal(picker.pages.page, 2);
  assert.equal(picker.pages.total, 3);
  const retry = picker.pages.loadNext;
  await React.act(async () => { stale(); retry(); retry(); });
  assert.deepEqual(reads.map(r => [r.page, r.cursor]), [[1, undefined], [2, '8'], [1, undefined], [1, undefined]]);
  await React.act(async () => reads[3].resolve({ list: [{ id: 7 }], total: 1, hasMore: false }));
  await React.act(async () => { retry(); picker.pages.loadNext(); });
  assert.equal(reads.length, 4);
  assert.deepEqual(picker.pages.items, [{ id: 7 }]);
  assert.equal(picker.pages.total, 1);
  assert.equal(picker.pages.page, 1);
  assert.equal(picker.pages.error, '');
});

test('撤权或切换账号后清空旧内容，重试不沿用旧范围的续页游标', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  for (const reason of [{ status: 403 }, { code: 'AUTH_SESSION_CHANGED' }, { status: 404 }]) {
    await picker.open(reason);
    await React.act(async () => reads.at(-1).resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
    await React.act(async () => {
      if (reason.status === 403) picker.pages.refresh();
      else picker.pages.loadNext();
    });
    await React.act(async () => reads.at(-1).reject(Object.assign(new Error('范围已变化'), reason)));
    assert.deepEqual(picker.pages.items, []);
    assert.equal(picker.pages.total, 0);
    assert.equal(picker.pages.hasMore, false);
    assert.equal(picker.pages.error, '范围已变化');
    await React.act(async () => { picker.pages.loadNext(); });
    assert.equal(reads.at(-1).page, 1);
    assert.equal(reads.at(-1).cursor, undefined);
  }
});

test('快速切回原相册后，旧刷新失败和中间相册的晚到响应均失效', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  await React.act(async () => { picker.pages.refresh(); });
  await picker.open('B');
  assert.deepEqual(picker.pages.items, []);
  await picker.open('A');
  await React.act(async () => reads[3].resolve({ list: [], total: 0, hasMore: false }));
  await React.act(async () => {
    reads[1].reject(new Error('旧刷新失败'));
    reads[2].resolve({ list: [{ id: 5 }], hasMore: true });
  });
  await React.act(async () => { picker.pages.loadNext(); });
  assert.equal(reads.length, 4);
  assert.deepEqual(picker.pages.items, []);
  assert.equal(picker.pages.error, '');
  assert.equal(picker.pages.busy, false);
});

test('关闭并重新打开同一相册后，旧回调不能取消新首屏或改写内容', async t => {
  const picker = albumPicker(t);
  const { reads } = picker;
  await picker.open('A');
  await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
  const stale = picker.pages;
  await picker.open('A', false);
  await picker.open('A');
  await React.act(async () => { stale.refresh(); stale.loadNext(); stale.updateItems(() => [{ id: 8 }]); });
  assert.equal(reads[1].signal.aborted, false);
  assert.equal(reads.length, 2);
  await React.act(async () => reads[1].resolve({ list: [{ id: 9 }] }));
  assert.deepEqual(picker.pages.items, [{ id: 9 }]);
});

for (const nextCursor of ['7', '8', null]) {
  test(`续页游标重复或丢失时停止，防止回到游标 ${nextCursor}`, async t => {
    const picker = albumPicker(t);
    const { reads } = picker;
    await picker.open('A');
    await React.act(async () => reads[0].resolve({ list: [{ id: 8 }], hasMore: true, nextCursor: '8' }));
    await React.act(async () => { picker.pages.loadNext(); });
    await React.act(async () => reads[1].resolve({ list: [], hasMore: true, nextCursor: '7' }));
    await React.act(async () => { picker.pages.loadNext(); });
    await React.act(async () => reads[2].resolve({ list: [{ id: 6 }], hasMore: true, nextCursor }));
    await React.act(async () => { picker.pages.loadNext(); });
    assert.deepEqual(reads.map(r => r.cursor), [undefined, '8', '7']);
    assert.equal(picker.pages.hasMore, false);
    assert.deepEqual(picker.pages.items, [{ id: 8 }, { id: 6 }]);
  });
}
