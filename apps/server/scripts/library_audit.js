const { parseArgs } = require('node:util');

const USAGE = `node scripts/library_audit.js [--all] [--photo ID] [--service NAME] [--request UUID]
     [--from ISO] [--to ISO] [--limit 1-500]
Downloads in the last 24h, newest first (default 100). --all includes every operation.
Use ISO times with Z or an offset. --from is inclusive, --to exclusive.
With only --to, the 24h window ends at that time.
--request searches all operations and dates unless explicitly filtered.
`;
const COLUMNS = [
  'request_id', 'started_at', 'finished_at', 'service_name', 'client_id', 'peer_ip',
  'operation', 'workspace_id', 'album_id', 'photo_id', 'http_status', 'outcome',
  'reason', 'bytes_sent', 'expected_bytes', 'sha256',
];
const string = { type: 'string' };
const options = { all: { type: 'boolean' }, photo: string, service: string, request: string,
  from: string, to: string, limit: string };

function timestamp(value) {
  if (value === undefined) return undefined;
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:?\d\d)$/.exec(value);
  const ms = Date.parse(value);
  // Date.parse normalizes impossible dates such as February 30.
  if (!match || !Number.isFinite(ms) || !new Date(match[1]).toISOString().startsWith(match[1])) {
    throw Error('Invalid ISO time');
  }
  return ms;
}

function mysqlTime(ms) {
  const iso = new Date(ms).toISOString();
  if (!/^[1-9]\d{3}-/.test(iso)) throw Error('Time outside DATETIME range');
  return iso.slice(0, 23).replace('T', ' ');
}

function buildQuery(args, now = Date.now()) {
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) throw Error('Repeated option');
  const { all, photo, service, request, from, to, limit = '100' } = values;
  if (!/^[1-9]\d*$/.test(limit) || Number(limit) > 500) throw Error('Invalid limit');
  if (photo !== undefined && (!/^[1-9]\d*$/.test(photo) || Number(photo) > 0xffffffff)) throw Error('Invalid photo');
  if (service !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(service)) throw Error('Invalid service');
  if (request !== undefined && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(request)) throw Error('Invalid UUID');

  let start = timestamp(from);
  let end = timestamp(to);
  if (!request) {
    end ??= now;
    start ??= end - 86_400_000;
  }
  if (start !== undefined && end !== undefined && start >= end) throw Error('Invalid time range');

  const where = [], params = [];
  function add(condition, value) {
    where.push(condition);
    params.push(value);
  }
  if (request) add('request_id = ?', request.toLowerCase());
  else if (!all) add('operation = ?', 'download');
  if (photo) add('photo_id = ?', Number(photo));
  if (service) add('service_name = ?', service);
  if (start !== undefined) add('started_at >= ?', mysqlTime(start));
  if (end !== undefined) add('started_at < ?', mysqlTime(end));
  // mysql2 sends JS numbers as DOUBLE. Bind LIMIT as validated decimal digits.
  params.push(limit);
  return {
    sql: `SELECT ${COLUMNS.join(', ')} FROM library_transfer_audit
          WHERE ${where.join(' AND ')} ORDER BY started_at DESC, request_id DESC LIMIT ?`,
    params,
  };
}

async function readRows(pool, { sql, params }) {
  try {
    const [rows] = await pool.execute({ sql, timezone: 'Z', supportBigNumbers: true, timeout: 10000 }, params);
    return rows;
  } finally {
    await pool.end();
  }
}

async function main(args, openPool, io = process) {
  if (args.length === 1 && args[0] === '--help') {
    io.stdout.write(USAGE);
    return 0;
  }
  let query;
  try {
    query = buildQuery(args);
  } catch {
    io.stderr.write('Invalid arguments.\n' + USAGE);
    return 2;
  }
  try {
    const rows = await readRows(openPool(), query);
    for (const row of rows) {
      const sha256 = row.sha256?.toString('hex') ?? null;
      io.stdout.write(JSON.stringify({ ...row, sha256 }, COLUMNS) + '\n');
    }
    return 0;
  } catch {
    io.stderr.write('Library audit query failed.\n');
    return 1;
  }
}

if (require.main === module) {
  // db.js logs connection details at startup. Only the CLI should write to either stream.
  console.log = console.info = console.warn = console.error = () => {};
  main(process.argv.slice(2), () => require('../db').pool).then(code => { process.exitCode = code; });
}

module.exports = { buildQuery, main };
