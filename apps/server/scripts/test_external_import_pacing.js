const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(require.resolve('../lib/external_import_worker'), 'utf8');

function fixture(total, { networkIds = [], networkStatus = 404, cancelOnFirstDelay = false, cancelDuringFetch = false } = {}) {
  const events = [];
  let claimed = 0, cancellation = false, finished;
  const pool = { async query(sql, params) {
    if (sql.startsWith('SELECT organization_id, unit_id')) return [[{ organization_id: 2, unit_id: 1 }]];
    if (sql.startsWith('SELECT status, cancel_requested, scan_status')) {
      return [[{ status: finished || 'running', cancel_requested: Number(cancellation), scan_status: 'completed' }]];
    }
    if (sql.startsWith('SELECT * FROM external_import_items')) {
      if (claimed === total) return [[]];
      return [[{ id: claimed + 1, attempt_count: 0, filename: 'fixture.jpg', asset_url: 'https://fixture.invalid/photo.jpg' }]];
    }
    if (sql.includes("SET status = 'running', attempt_count")) { claimed++; return [{ affectedRows: 1 }]; }
    if (sql.startsWith('SELECT SUM(status')) return [[{ pending: 0, running: 0, failed: networkIds.length }]];
    if (sql.includes("SET status = IF(cancel_requested, 'cancelled', 'paused')")) {
      assert.deepEqual(Array.from(params), [60, 'SOURCE_RATE_LIMIT', 21]);
      assert.match(sql, /finished_at = IF\(cancel_requested, NOW\(\), finished_at\)/);
      assert.match(sql, /retry_after = IF\(cancel_requested, NULL, DATE_ADD/);
      finished = cancellation ? 'cancelled' : 'paused';
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("SET status = 'paused'")) { finished = 'paused'; return [{ affectedRows: 1 }]; }
    if (sql.includes("SET status = 'cancelled'")) { finished = 'cancelled'; return [{ affectedRows: 1 }]; }
    if (sql.startsWith('UPDATE external_import_jobs SET status = ?')) { finished = 'completed'; return [{ affectedRows: 1 }]; }
    throw Error(sql);
  } };
  const modules = {
    stream: {}, sharp: () => { throw Error('unexpected image conversion'); }, '../db': { pool }, './cos_storage': { deleteObjects: async () => {} },
    '../routes/upload': { buildObjectKeys: () => ({ originalKey: 'fixture', thumbKey: 'thumb' }) },
    './external_gallery_scan': {}, './external_gallery_alltuu': { parseAlltuuUrl: () => null },
    './external_gallery_templates': {}, './external_import_jobs': {},
    './public_remote_fetch': {
      parsePublicHttpsUrl: value => new URL(value),
      async openPublicHttps() {
        events.push(['network', claimed]);
        if (cancelDuringFetch) cancellation = true;
        return { response: { statusCode: networkStatus, destroy() {} } };
      },
    },
    './db_transaction': { withTransaction: (_db, callback) => callback({}) },
    './queries/external_imports': {
      async prepareImportAttempt(_conn, { item, keys }) {
        return networkIds.includes(item.id) ? keys : { skipped: true };
      },
      recordImportFailure: async () => true,
    },
    './distributed_runtime': {}, './job_lock': {},
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
    module, URL, console: { warn() {} },
    setTimeout(callback, ms) {
      events.push(['delay', ms]);
      if (cancelOnFirstDelay) cancellation = true;
      queueMicrotask(callback);
    },
  });
  const job = { id: 21, project_id: 4, provider: 'generic', organization_id: 2, unit_id: 1, scan_status: 'completed' };
  return { events, run: async () => {
    await module.exports.runJob(job, { assertOwned: async () => {} });
    return { claimed, finished };
  } };
}

test('10k duplicate files yield in bounded local batches with no transfer', async () => {
  const worker = fixture(10000);
  assert.deepEqual(await worker.run(), { claimed: 10000, finished: 'completed' });
  assert.equal(worker.events.length, 400);
  assert.ok(worker.events.every(([type, ms]) => type === 'delay' && ms === 150));
});

test('cancellation during a rate-limited transfer must not leave a paused job excluded from retries', async () => {
  const worker = fixture(2, { networkIds: [1], networkStatus: 429, cancelDuringFetch: true });
  assert.deepEqual(await worker.run(), { claimed: 1, finished: 'cancelled' });
  assert.deepEqual(worker.events, [['network', 1]]);
});

test('each network attempt keeps its pause and cancellation stops the local burst', async () => {
  const worker = fixture(4, { networkIds: [1, 3, 4] });
  await worker.run();
  assert.deepEqual(worker.events, [['network', 1], ['delay', 150], ['network', 3], ['delay', 150],
    ['network', 4], ['delay', 150]]);
  const rateLimited = fixture(10000, { networkIds: [1], networkStatus: 429 });
  assert.deepEqual(await rateLimited.run(), { claimed: 1, finished: 'paused' });
  assert.deepEqual(rateLimited.events, [['network', 1]]);
  const cancelled = fixture(10000, { cancelOnFirstDelay: true });
  assert.deepEqual(await cancelled.run(), { claimed: 25, finished: 'cancelled' });
});
