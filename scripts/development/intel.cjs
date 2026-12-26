const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { init, runningSnapshot, serverRequire } = require('./paths.cjs');
const { project } = serverRequire('./lib/activity_intel_client');
const { subscriptions } = serverRequire('./lib/activity_intel_config');

const scope = '1:1';
const indexFile = profile => path.join(profile.overlay, 'intel-feeds.json');

// Use the server's validation and exact subscription keys without enabling sync.
function sources(feeds) {
  const config = subscriptions({
    ACTIVITY_INTEL_ENABLED: '1', ACTIVITY_INTEL_FEEDS: JSON.stringify({ [scope]: feeds }),
  });
  for (const feed of config.get(scope).values()) {
    if (feed.kind !== 'wechat' || sensitive(feed)) throw Error('INVALID_LOCAL_FEED');
  }
  return config;
}

function sensitive(record) {
  return Object.values(record).some(value =>
    /\bBearer\s+|\b(?:authorization|cookie|password|secret|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key|pass_ticket|appmsg_token)["']?\s*[:=]/i.test(value));
}

function localFeeds(profile) {
  const file = indexFile(profile);
  if (!fs.existsSync(file)) return new Map();
  return sources(JSON.parse(fs.readFileSync(file, 'utf8')));
}

async function importIntel(profile, input, connect = serverRequire('mysql2/promise').createConnection) {
  if (profile.id === 'empty' || !Number.isSafeInteger(profile.mysqlPid) || profile.mysqlPid <= 0 ||
      !Array.isArray(input?.batches) || !input.batches.length) throw Error('INVALID_IMPORT');
  const feeds = localFeeds(profile).get(scope) || new Map();
  const batches = [];
  let accepted = 0, total = 0;
  for (const { feed, items } of input.batches) {
    if (!Array.isArray(items)) throw Error('INVALID_ITEMS');
    const [[key, source]] = sources([feed]).get(scope);
    const articles = [];
    total += items.length;
    for (const row of items) {
      try {
        const article = project(row, source, '1000-01-01', '9999-12-31');
        if (article && !sensitive(article)) articles.push(article);
      } catch (error) {
        if (error.status !== 400) throw error;
      }
    }
    if (!articles.length) continue;
    accepted += articles.length;
    feeds.set(key, source);
    batches.push({ key, articles });
  }
  if (!accepted) return { accepted, skipped: total };

  const { saveArticles } = serverRequire('./lib/activity_intel_worker');
  const file = indexFile(profile);
  let stage;
  const db = await connect({ socketPath: path.join(profile.base, 'db.sock'), user: 'root', database: profile.database });
  try {
    const [[vars]] = await db.query('SELECT @@datadir AS dir, @@skip_networking AS offline, DATABASE() AS db, @@pid_file AS pid');
    const pidFile = path.join(profile.base, 'mysql.pid');
    // A restart can reuse the socket and the database while changing the MySQL process.
    if (path.resolve(vars.dir) !== path.join(profile.base, 'mysql') || Number(vars.offline) !== 1 ||
        vars.db !== profile.database || vars.pid !== pidFile ||
        fs.readFileSync(pidFile, 'utf8').trim() !== String(profile.mysqlPid)) {
      throw Error('UNEXPECTED_MYSQL');
    }
    fs.mkdirSync(profile.overlay, { recursive: true, mode: 0o700 });
    stage = fs.mkdtempSync(path.join(profile.overlay, '.intel-'));
    fs.writeFileSync(path.join(stage, 'feeds.json'), JSON.stringify([...feeds.values()]), { mode: 0o600 });
    try {
      await db.beginTransaction();
      for (const { key, articles } of batches) await saveArticles(db, scope, key, articles);
      await db.commit();
    } catch (error) {
      await db.rollback();
      throw error;
    }
    // Publish only after commit. Re-running the import is idempotent.
    fs.renameSync(path.join(stage, 'feeds.json'), file);
  } finally {
    await db.end();
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
  return { accepted, skipped: total - accepted };
}

async function runImport(args, { base, connect } = {}) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { snapshot: { type: 'string', multiple: true } },
  });
  if (positionals.length !== 1 || values.snapshot?.length > 1) throw Error('INVALID_ARGUMENTS');
  const profile = await runningSnapshot(values.snapshot?.[0], base);
  const result = await importIntel(profile, JSON.parse(fs.readFileSync(positionals[0], 'utf8')), connect);
  return { id: profile.id, ...result };
}

async function main() {
  init();
  const { id, accepted, skipped } = await runImport(process.argv.slice(2));
  console.log('开发副本', id, '通过', accepted, '条，跳过', skipped, '条。');
}

// Parser and database errors can contain fragments of the original input.
if (require.main === module) main().catch(error => {
  const messages = new Map([
    ['DEV_SNAPSHOT_UNAVAILABLE', '无法识别运行中的开发副本，请先启动本地开发服务。'],
    ['DEV_SNAPSHOT_LEGACY', '旧版开发服务不报告运行中的副本。请确认原快照编号，用当前工作树脚本重启后再导入。'],
    ['DEV_CONTROL_OTHER_WORKTREE', '本地服务属于另一工作树，请从其工作树运行导入。'],
    ['DEV_CONTROL_OWNER_UNVERIFIED', '无法核验旧版开发服务的工作树，请从原终端确认并重启后再导入。'],
    ['DEV_SNAPSHOT_MISMATCH', '指定的快照与运行中的开发副本不一致。'],
  ]);
  console.error(messages.get(error.message) || '离线导入失败，请检查本地 JSON、公众号订阅和当前开发副本的 MySQL。');
  process.exitCode = 1;
});
module.exports = { importIntel, localFeeds, runImport };
