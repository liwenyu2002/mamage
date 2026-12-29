const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { transformSync } = require('@babel/core');

const entry = path.resolve(__dirname, '../src/services/transferStore.js');
const compiled = new Map();
const account = 'photo-transfer-selection:7';
const groupA = account + ':4:21';
const groupB = account + ':4:22';
const scopeA = { organizationId: 4, unitId: 21 };
const scopeB = { organizationId: 4, unitId: 22 };
const ids = store => store.getAll().map(row => row.id);
const stored = (storage, key) => JSON.parse(storage.getItem(key))?.map(row => row.id);

function memoryStorage() {
  const rows = new Map([['mamage_jwt_token', 'fixture-session']]);
  return {
    get length() { return rows.size; },
    key(index) { return [...rows.keys()][index] ?? null; },
    getItem(key) { return rows.get(key) ?? null; },
    setItem(key, value) { rows.set(key, value); },
    removeItem(key) { rows.delete(key); },
  };
}

function tab(localStorage, { locks, indexedDB } = {}) {
  const modules = new Map();
  const events = new Map();
  const window = { navigator: { locks }, indexedDB, addEventListener: (name, fn) => events.set(name, fn) };
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    if (!compiled.has(filename)) {
      const { code } = transformSync(readFileSync(filename, 'utf8'), {
        filename, configFile: false, babelrc: false,
        plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
      });
      compiled.set(filename, compileFunction(code, ['module', 'exports', 'require', 'window', 'localStorage'], { filename }));
    }
    const module = { exports: {} };
    modules.set(filename, module);
    const requireLocal = name => load(path.resolve(path.dirname(filename), path.extname(name) ? name : name + '.js'));
    compiled.get(filename)(module, module.exports, requireLocal, window, localStorage);
    return module.exports;
  }
  return { store: load(entry), storageEvent: key => events.get('storage')({ key, storageArea: localStorage }) };
}

test('switches subscriptions between isolated groups without deleting the old account bucket', async () => {
  const storage = memoryStorage();
  const old = [{ id: '90', url: '/old' }, { id: 90 }, null, { id: -1 }, { id: '1e2' },
    { url: '/url-only' }, { id: '9007199254740992' }, { photo_id: '91' }];
  storage.setItem(account, JSON.stringify(old));
  storage.setItem(groupA, '[{"id":11}]');
  storage.setItem(groupB, '[{"id":12}]');
  const { store } = tab(storage);
  const seen = [];
  store.subscribe(rows => seen.push(rows.map(row => row.id)));

  store.setStationUser(7, { organizationId: 4, unitId: undefined });
  assert.equal(store.getStationScopeKey(), null);
  assert.deepEqual(store.getPreviousSelectionIds(), []);
  assert.equal(await store.addMany([{ id: 93 }]), null);
  assert.equal(await store.clear([11]), null);
  store.setStationUser(7, scopeA);
  assert.equal(store.getStationScopeKey(), groupA);
  assert.deepEqual(ids(store), [11]);
  assert.deepEqual(store.getPreviousSelectionIds(), [90, 91]);
  store.setStationUser(7, scopeB);
  assert.equal(store.getStationScopeKey(), groupB);
  assert.deepEqual(ids(store), [12]);
  store.setStationUser(7, scopeA);
  assert.deepEqual(ids(store), [11]);
  assert.deepEqual(seen, [[], [], [11], [12], [11]]);
  assert.deepEqual(JSON.parse(storage.getItem(account)), old);
});

test('the legacy entrance and the explicit legacy workspace keep separate keys', async () => {
  const storage = memoryStorage();
  const { store } = tab(storage);
  store.setStationUser(7);
  assert.equal(store.getStationScopeKey(), account);
  await store.addMany([{ id: 10 }]);
  store.setStationUser(7, { organizationId: 4, unitId: null });
  assert.equal(store.getStationScopeKey(), account + ':4:legacy');
  assert.deepEqual(ids(store), []);
  store.setStationUser(7, { organizationId: null, unitId: null });
  assert.equal(store.getStationScopeKey(), account + ':unknown:legacy');
  await store.addMany([{ id: 20 }]);
  store.setStationUser(7, { unitId: null });
  assert.deepEqual(ids(store), [20]);
  store.setStationUser(7, { unitId: 21 });
  assert.equal(store.getStationScopeKey(), account + ':unknown:21');
  store.setStationUser(7, { organizationId: 5, unitId: 21 });
  assert.equal(store.getStationScopeKey(), account + ':5:21');
  store.setStationUser(7);
  assert.deepEqual(ids(store), [10]);
  assert.deepEqual(store.getPreviousSelectionIds(), [10]);
});

test('queued add and clear abort after scope changes, including a return to the same group', async () => {
  const storage = memoryStorage();
  storage.setItem(groupA, '[{"id":11}]');
  storage.setItem(groupB, '[{"id":11},{"id":22}]');
  const pending = [];
  const locks = {
    request: (key, work) => new Promise(resolve => pending.push({ key, release: () => resolve(work()) })),
  };
  const { store } = tab(storage, { locks });
  store.setStationUser(7, scopeA);
  const add = store.addMany([{ id: 99 }]);
  const clear = store.clear([11]);
  assert.deepEqual(pending.map(op => op.key), [groupA, groupA]);
  store.setStationUser(7, scopeB);
  pending.shift().release();
  assert.equal(await add, null);
  store.setStationUser(7, scopeA);
  pending.shift().release();
  assert.equal(await clear, null);
  assert.deepEqual(stored(storage, groupA), [11]);
  assert.deepEqual(stored(storage, groupB), [11, 22]);

  const current = store.addMany([{ id: 33 }]);
  storage.setItem('mamage_jwt_token', 'new-session');
  pending.shift().release();
  assert.equal(await current, null);
  assert.deepEqual(stored(storage, groupA), [11]);
});

test('tabs reconcile the active bucket under its lock and ignore events for another bucket', async () => {
  const storage = memoryStorage();
  const lockNames = [];
  const locks = { request: async (key, work) => { lockNames.push(key); return work(); } };
  const first = tab(storage, { locks });
  const second = tab(storage, { locks });
  first.store.setStationUser(7, scopeA);
  second.store.setStationUser(7, scopeA);
  const seen = [];
  first.store.subscribe(rows => seen.push(rows.map(row => row.id)));
  await first.store.addMany([{ id: 11 }]);
  // The second tab's storage event has not arrived yet.
  await second.store.addMany([{ id: 12 }]);
  first.storageEvent(groupA);
  second.store.setStationUser(7, scopeB);
  await second.store.addMany([{ id: 13 }]);
  first.storageEvent(groupB);
  assert.deepEqual(lockNames, [groupA, groupA, groupB]);
  assert.deepEqual(seen, [[], [11], [11, 12]]);
  assert.deepEqual(stored(storage, groupB), [13]);
});

test('the IndexedDB fallback locks the initiating bucket on plain HTTP', async () => {
  const storage = memoryStorage();
  const locks = [];
  const indexedDB = { open() {
    const request = { result: {
      transaction(_store, mode) {
        assert.equal(mode, 'readwrite');
        return { objectStore: () => ({ get: key => {
          const pending = {};
          locks.push({ key, release: () => pending.onsuccess() });
          return pending;
        } }) };
      },
      close() {},
    } };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  const { store } = tab(storage, { indexedDB });
  store.setStationUser(7, scopeA);
  const old = store.addMany([{ id: 11 }]);
  store.setStationUser(7, scopeB);
  const current = store.addMany([{ id: 22 }]);
  await Promise.resolve();
  assert.deepEqual(locks.map(lock => lock.key), [groupA, groupB]);
  locks.forEach(lock => lock.release());
  assert.equal(await old, null);
  assert.equal((await current).added, 1);
  assert.equal(storage.getItem(groupA), null);
  assert.deepEqual(stored(storage, groupB), [22]);
});

test('memory-only edits retain their bucket and still report storage failures', async () => {
  const storage = memoryStorage();
  storage.setItem(groupA, '[{"id":11}]');
  const { store } = tab(storage);
  store.setStationUser(7, scopeA);
  const write = storage.setItem;
  storage.setItem = () => { throw new Error('quota'); };
  assert.equal((await store.addMany([{ id: 12 }])).memoryOnly, true);
  assert.equal(await store.removeById(11), false);
  assert.deepEqual(ids(store), [12]);
  assert.deepEqual(stored(storage, groupA), [11]);
  store.setStationUser(7, scopeB);
  assert.deepEqual(ids(store), []);
  store.setStationUser(7, scopeA);
  assert.deepEqual(ids(store), [12]);
  storage.setItem = write;
  await store.addMany([{ id: 13 }]);
  assert.deepEqual(stored(storage, groupA), [12, 13]);
});

test('a recovered tab does not replay edits already saved and later reversed in another tab', async () => {
  const storage = memoryStorage();
  storage.setItem(groupA, '[{"id":11},{"id":20}]');
  const first = tab(storage);
  const second = tab(storage);
  first.store.setStationUser(7, scopeA);
  second.store.setStationUser(7, scopeA);
  const write = storage.setItem;
  storage.setItem = () => { throw new Error('quota'); };
  assert.equal((await first.store.addMany([{ id: 12 }, { id: 13 }])).memoryOnly, true);
  assert.equal(await first.store.removeById(11), false);
  storage.setItem = write;

  await second.store.addMany([{ id: 12 }]);
  await second.store.removeById(11);
  first.storageEvent(groupA);
  assert.deepEqual(ids(first.store), [20, 12, 13]);
  await second.store.removeById(12);
  await second.store.addMany([{ id: 11 }]);
  first.storageEvent(groupA);
  assert.deepEqual(ids(first.store), [20, 11, 13]);
  assert.deepEqual(await first.store.addMany([{ id: 13 }]), { added: 0, duplicates: 1, full: 0, invalid: 0 });
  assert.deepEqual(stored(storage, groupA), [20, 11, 13]);
});

test('a failed bucket read keeps edits in memory until a retry can merge concurrent additions', async () => {
  const storage = memoryStorage();
  storage.setItem(groupA, '[{"id":11}]');
  const { store } = tab(storage);
  store.setStationUser(7, scopeA);
  storage.setItem(groupA, '[{"id":11},{"id":12}]');
  const read = storage.getItem;
  storage.getItem = key => {
    if (key === groupA) throw new Error('storage unavailable');
    return read(key);
  };
  const saved = await store.removeById(11);
  storage.getItem = read;
  assert.deepEqual(stored(storage, groupA), [11, 12]);
  assert.equal(saved, false);
  assert.deepEqual(ids(store), []);
  assert.equal(await store.removeById(11), true);
  assert.deepEqual(stored(storage, groupA), [12]);
});

test('sign out clears all buckets for the current account even while the workspace is pending', () => {
  const storage = memoryStorage();
  const buckets = [account, groupA, groupB, account + ':unknown:legacy', account + ':8:21'];
  buckets.forEach(key => storage.setItem(key, '[{"id":11}]'));
  storage.setItem('photo-transfer-selection:70:4:21', '[{"id":70}]');
  const { store } = tab(storage);
  store.setStationUser(7, scopeA);
  store.setStationUser(7, { organizationId: 4 });
  store.signOutStation();
  assert.equal(store.getStationScopeKey(), null);
  assert.deepEqual(ids(store), []);
  assert.deepEqual(store.getPreviousSelectionIds(), []);
  assert.ok(buckets.every(key => storage.getItem(key) === null));
  assert.deepEqual(stored(storage, 'photo-transfer-selection:70:4:21'), [70]);
});
