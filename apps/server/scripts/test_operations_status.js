const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createOperationsStatus, alertsFor, startOperationsMonitor, diskStatus } = require('../lib/operations_status');

test('status reports bounded aggregates, caches concurrent reads and never returns stored raw errors', async () => {
  let now = 2000000000000, calls = 0;
  const backup = { verified: true, createdAt: new Date(now).toISOString(), bytes: 1024 };
  const pool = { query: async ({ sql, timeout }) => {
    calls++; assert.ok(timeout <= 3000);
    if (sql.includes('GROUP BY ai_status')) return [[{ status: 'done', count: 9 }, { status: 'failed', count: 1 }]];
    if (sql.includes('FROM runtime_tasks')) return [[{ kind: 'face', status: 'queued', count: 1, oldestAgeSeconds: 4000 }]];
    if (sql.includes('original_filename')) return [[{ id: 1, projectId: 2, ai_error: "model secret-token not found" }]];
    if (sql.includes('runtime_task_failures')) return [[]];
    if (sql.includes('FROM photo_search_events')) return [[{ durationMs: 100, resultCount: 0 }, { durationMs: 300, resultCount: 1 }]];
    if (sql.includes('FROM runtime_state')) return [[{ stateKey: 'backup:latest', payload: JSON.stringify(backup) }]];
    throw new Error('Unexpected SQL');
  } };
  const status = createOperationsStatus({ pool, now: () => now,
    system: async () => ({ disk: { availableBytes: 5 * 1024 ** 3 } }), environment: {} });
  const [a, b] = await Promise.all([status.collect(), status.collect()]);
  assert.deepEqual(a, b); assert.equal(calls, 6);
  assert.equal(a.analysis.failed, 1); assert.equal(a.search.p95Ms, 300);
  assert.equal(a.failures[0].errorCode, 'LEGACY_MODEL_NOT_FOUND');
  assert.ok(!JSON.stringify(a).includes('secret-token'));
  assert.deepEqual(a.alerts.map(alert => alert.code), ['DISK_LOW', 'ANALYSIS_FAILED', 'QUEUE_STALLED']);
  await status.collect(); assert.equal(calls, 6);
  now += 11000; await status.collect(); assert.equal(calls, 12);
});

test('the dashboard uses the same transcription configuration as the worker without revealing service credentials', async () => {
  const pool = { query: async () => [[]] };
  const service = { VIDEO_TRANSCRIPT_SERVICE_URL: 'http://asr.invalid', VIDEO_TRANSCRIPT_SERVICE_TOKEN: 'test'.repeat(12) };
  for (const [environment, expected] of [[service, 'configured'], [{ ...service, VIDEO_TRANSCRIPT_ENABLED: '0' }, 'disabled'],
    [{ ...service, VIDEO_TRANSCRIPT_SERVICE_TOKEN: '' }, 'unavailable'],
    [{ VIDEO_TRANSCRIPT_ENABLED: '1', VIDEO_TRANSCRIPT_WHISPER_CLI: '/missing-transcript-test' }, 'unavailable']]) {
    const status = await createOperationsStatus({ pool, system: async () => ({ disk: null }), environment }).collect();
    assert.equal(status.integrations.transcriptionStatus, expected);
    assert.equal(status.integrations.transcription, expected === 'configured');
    assert.ok(!JSON.stringify(status).includes(service.VIDEO_TRANSCRIPT_SERVICE_TOKEN));
  }
});

test('overdue backups alert without treating empty-result queries as search failures', () => {
  const status = { system: { disk: null }, analysis: { failed: 0 }, tasks: [], backup: null };
  assert.deepEqual(alertsFor(status).map(alert => alert.code), ['DISK_UNAVAILABLE', 'BACKUP_OVERDUE']);
  status.backup = { verified: true, createdAt: new Date().toISOString() };
  assert.deepEqual(alertsFor(status).map(alert => alert.code), ['DISK_UNAVAILABLE']);
});

test('event loop stalls surface as a warning alert and expire after 15 minutes', () => {
  const now = Date.parse('2026-11-06T00:00:00Z');
  const base = { system: { disk: { availableBytes: 100 * 1024 ** 3 }, eventLoop: { lastStall: { at: new Date(now - 60000).toISOString(), maxDelayMs: 4200 } } },
    analysis: { failed: 0 }, tasks: [], backup: { verified: true, createdAt: new Date(now - 3600000).toISOString() } };
  assert.deepEqual(alertsFor(base, now).map(alert => alert.code), ['EVENT_LOOP_STALL']);
  assert.match(alertsFor(base, now)[0].title, /4200ms/);
  base.system.eventLoop.lastStall.at = new Date(now - 16 * 60000).toISOString();
  assert.deepEqual(alertsFor(base, now).map(alert => alert.code), []);
  base.system.eventLoop.lastStall = { at: new Date(now - 60000).toISOString(), maxDelayMs: 1200 };
  assert.deepEqual(alertsFor(base, now).map(alert => alert.code), [], '小卡顿不告警');
});

test('missing upload subdirectories fall back to the actual data volume without creating files', async () => {
  const calls = [];
  const result = await diskStatus('/data/uploads', async name => {
    calls.push(name);
    if (name === '/data/uploads') throw Object.assign(Error('missing'), { code: 'ENOENT' });
    return { bavail: 100, bsize: 4096, blocks: 200 };
  });
  assert.deepEqual(calls, ['/data/uploads', '/data']);
  assert.deepEqual(result, { availableBytes: 409600, totalBytes: 819200 });
  let attempts = 0;
  assert.equal(await diskStatus('/data', async () => { attempts++; throw Error('unavailable'); }), null);
  assert.equal(attempts, 1);
});

test('monitor runs only on the coordinator and stop waits for the last bounded write', async () => {
  let leader = false, writes = 0, samples = 0;
  const monitor = startOperationsMonitor({ pool: { query: async () => { writes++; } },
    status: { collect: async () => { samples++; return { alerts: [], checkedAt: 'synthetic' }; } },
    isLeader: () => leader, intervalMs: 60000, logger: { warn() {} } });
  monitor.tick(); assert.equal(samples, 0);
  leader = true; monitor.tick(); monitor.tick(); await monitor.stop();
  assert.equal(samples, 1); assert.equal(writes, 1);
  monitor.tick(); assert.equal(samples, 1);
});
