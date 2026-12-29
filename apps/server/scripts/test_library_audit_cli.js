const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildQuery, main } = require('./library_audit');
const { recentDownloads } = require('../lib/queries/library_audit');

const request = '55e95639-d844-4ad0-9c05-fe0bc2f00001';
const now = Date.parse('2026-01-01T00:00:00.123Z');

function auditFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE library_transfer_audit (
    request_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, service_name, client_id, peer_ip,
    operation DEFAULT 'download', organization_id DEFAULT 1, workspace_id, album_id, photo_id DEFAULT 42,
    http_status, outcome, reason, bytes_sent, expected_bytes, sha256
  )`);
  // Adapt MySQL time functions only. Run the actual filters, ordering and limit.
  db.function('UTC_TIMESTAMP', _precision => '2026-01-01 00:00:00.123');
  db.function('DATE_FORMAT', (time, _format) => time?.replace(' ', 'T') ?? null);
  db.function('CONCAT', (time, suffix) => time === null ? null : time + suffix);
  return {
    db,
    query(sql, params) {
      sql = sql.replace('UTC_TIMESTAMP(3) - INTERVAL 90 DAY', "'2025-10-03 00:00:00.123'");
      return [db.prepare(sql).all(...params)];
    },
  };
}

test('recent downloads use the same tie-breaker as the CLI at the 20-row cutoff', async t => {
  const fixture = auditFixture(t);
  const insert = fixture.db.prepare(`INSERT INTO library_transfer_audit (request_id, started_at, outcome)
    VALUES (?, '2026-01-01 00:00:00.122', ?)`);
  for (let i = 1; i <= 21; i++) {
    insert.run(request.slice(0, -2) + String(i).padStart(2, '0'), i === 21 ? 'interrupted' : 'completed');
  }
  const { sql, params } = buildQuery(['--photo', '42', '--limit', '20'], now);
  const [cli] = fixture.query(sql, params);
  const recent = await recentDownloads(fixture, 1, 42);
  assert.equal(recent.length, 20);
  assert.equal(recent[0].outcome, 'interrupted');
  assert.deepEqual(recent.map(row => row.requestId), cli.map(row => row.request_id));
});

test('recent downloads stay within the UTC 90-day window and organization and photo filters', async t => {
  const fixture = auditFixture(t);
  fixture.db.exec(`INSERT INTO library_transfer_audit
    (request_id, started_at, organization_id, photo_id, operation, outcome) VALUES
    ('old',    '2025-10-03 00:00:00.122', 1, 42, 'download', 'completed'),
    ('first',  '2025-10-03 00:00:00.123', 1, 42, 'download', 'failed'),
    ('photo',  '2025-12-31 23:59:59.999', 1, 43, 'download', 'interrupted'),
    ('org',    '2026-01-01 00:00:00.120', 2, 42, 'download', 'completed'),
    ('other',  '2026-01-01 00:00:00.121', 1, 42, 'identity', 'completed'),
    ('last',   '2026-01-01 00:00:00.122', 1, 42, 'download', 'completed'),
    ('end',    '2026-01-01 00:00:00.123', 1, 42, 'download', 'failed'),
    ('future', '2026-01-01 00:00:00.124', 1, 42, 'download', 'interrupted')`);
  const ids = async photo => (await recentDownloads(fixture, 1, photo)).map(row => row.requestId);
  assert.deepEqual(await ids(42), ['last', 'first']);
  assert.deepEqual(await ids(null), ['last', 'photo', 'first']);
});

test('default is a bounded, newest-first SELECT of downloads over the last 24 hours', () => {
  const { sql, params } = buildQuery([], now);
  assert.match(sql, /^SELECT [\w, ]+ FROM library_transfer_audit\s+WHERE/);
  assert.match(sql, /WHERE operation = \? AND started_at >= \? AND started_at < \? ORDER BY/);
  assert.match(sql, /ORDER BY started_at DESC, request_id DESC LIMIT \?$/);
  assert.deepEqual(params, ['download', '2025-12-31 00:00:00.123', '2026-01-01 00:00:00.123', '100']);
});

test('--all removes the operation filter and binds photo, service and UTC bounds', () => {
  const { sql, params } = buildQuery(['--all', '--photo', '42', '--service', 'story-reader_1',
    '--from', '2024-02-29T08:30:00.125+08:00', '--to', '2024-02-29T03:00:00-05:00', '--limit', '500']);
  assert.match(sql, /WHERE photo_id = \? AND service_name = \? AND started_at >= \? AND started_at < \? ORDER BY/);
  assert.doesNotMatch(sql, /42|story-reader|2024|500/);
  assert.deepEqual(params, [42, 'story-reader_1', '2024-02-29 00:30:00.125', '2024-02-29 08:00:00.000', '500']);
});

test('--to alone anchors the default 24h window and --from alone ends at now', () => {
  assert.deepEqual(buildQuery(['--to', '2024-03-01T00:00Z'], now).params.slice(1, 3),
    ['2024-02-29 00:00:00.000', '2024-03-01 00:00:00.000']);
  assert.deepEqual(buildQuery(['--from', '2025-01-01T00:00Z'], now).params.slice(1, 3),
    ['2025-01-01 00:00:00.000', '2026-01-01 00:00:00.123']);
});

test('--request has no implicit operation or date filters and respects explicit filters', () => {
  const { sql, params } = buildQuery(['--request', request.toUpperCase()]);
  assert.match(sql, /WHERE request_id = \? ORDER BY/);
  assert.deepEqual(params, [request, '100']);
  const filtered = buildQuery(['--request', request, '--to', '2025-01-01T00:00:00Z', '--limit', '1']);
  assert.deepEqual(filtered.params, [request, '2025-01-01 00:00:00.000', '1']);
});

test('rejects malformed or ambiguous options and impossible or unzoned times', () => {
  for (const args of [
    ['--unknown'], ['extra'], ['--photo'], ['--photo', '0'], ['--photo', '1.2'], ['--photo', '4294967296'],
    ['--limit', '-1'], ['--limit', '0'], ['--limit', '501'], ['--limit', '1e2'], ['--limit=1', '--limit=2'],
    ['--service', ''], ['--service', "a' OR 1=1"], ['--service', 'a'.repeat(65)], ['--request', request + 'x'],
    ['--from', '2026-01-01T00:00:00'], ['--to', '2026-01-01'], ['--from', '2025-02-29T00:00Z'],
    ['--to', '2026-01-01T24:00:00Z'], ['--to', '2026-01-01T00:00:00+25:00'],
    ['--from', '2026-01-01T00:00Z', '--to', '2026-01-01T07:59+08:00'],
  ]) assert.throws(() => buildQuery(args, now), args.join(' '));
});

async function run(args, execute) {
  let stdout = '', stderr = '', opened = false, closed = false;
  const code = await main(args, () => {
    opened = true;
    return { execute, async end() { closed = true; } };
  }, {
    stdout: { write(line) { stdout += line; } },
    stderr: { write(line) { stderr += line; } },
  });
  return { code, stdout, stderr, opened, closed };
}

test('CLI retains transfer outcomes and byte counts across a filtered, half-open UTC range', async t => {
  const fixture = auditFixture(t);
  fixture.db.exec(`INSERT INTO library_transfer_audit
    (request_id, started_at, service_name, http_status, outcome, reason, bytes_sent, expected_bytes, sha256) VALUES
    ('a', '2025-12-31 23:59:59.998', 'reader', 200, 'completed', NULL, 64, 64, zeroblob(32)),
    ('b', '2025-12-31 23:59:59.999', 'reader', 502, 'failed', 'upstream', 0, NULL, NULL),
    ('c', '2026-01-01 00:00:00.000', 'reader', 200, 'interrupted', 'disconnected', 17, 64, NULL),
    ('d', '2026-01-01 00:00:00.000', 'other', 200, 'completed', NULL, 64, 64, zeroblob(32)),
    ('e', '2026-01-01 00:00:00.001', 'reader', 503, 'failed', 'unavailable', 0, NULL, NULL)`);
  const result = await run(['--service', 'reader', '--from', '2026-01-01T07:59:59.998+08:00',
    '--to', '2026-01-01T00:00:00.001Z'], async ({ sql }, params) => {
    const [rows] = fixture.query(sql, params);
    // mysql2 returns BINARY as Buffer, SQLite returns Uint8Array.
    for (const row of rows) if (row.sha256) row.sha256 = Buffer.from(row.sha256);
    return [rows];
  });
  assert.equal(result.code, 0);
  const rows = result.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => [r.request_id, r.http_status, r.outcome, r.reason, r.bytes_sent, r.expected_bytes, r.sha256]), [
    ['c', 200, 'interrupted', 'disconnected', 17, 64, null],
    ['b', 502, 'failed', 'upstream', 0, null, null],
    ['a', 200, 'completed', null, 64, 64, '00'.repeat(32)],
  ]);
});

test('JSON lines preserve UTC milliseconds, nulls and binary digests and omit unrelated fields', async () => {
  const started_at = new Date(now);
  const result = await run(['--all'], async ({ timezone }) => {
    assert.equal(timezone, 'Z');
    return [[
      { started_at, finished_at: new Date(now + 1), sha256: Buffer.alloc(32, 0xab), url: 'private' },
      { started_at, finished_at: null, operation: 'identity', service_name: null, reason: 'a\nb', sha256: null, token: 'private' },
    ]];
  });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.ok(result.closed);
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(line => JSON.parse(line)), [
    { started_at: started_at.toISOString(), finished_at: '2026-01-01T00:00:00.124Z', sha256: 'ab'.repeat(32) },
    { started_at: started_at.toISOString(), finished_at: null, operation: 'identity', service_name: null, reason: 'a\nb', sha256: null },
  ]);
});

test('bad arguments never open the pool or echo input, and database failures close it without details', async () => {
  const invalid = await run(['--private-input']);
  assert.equal(invalid.code, 2);
  assert.equal(invalid.opened, false);
  assert.doesNotMatch(invalid.stderr, /private-input/);
  const failed = await run([], async () => { throw Error('SQL details and credentials'); });
  assert.deepEqual(failed, { code: 1, stdout: '', stderr: 'Library audit query failed.\n', opened: true, closed: true });
});
