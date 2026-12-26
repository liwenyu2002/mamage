const fs = require('node:fs');
const path = require('node:path');
const { home, init, selected, serverRequire, socket } = require('./paths.cjs');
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
  if (profile.id === 'empty' || !Array.isArray(input?.batches) || !input.batches.length) throw Error('INVALID_IMPORT');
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
  const db = await connect({ socketPath: socket, user: 'root', database: profile.database });
  try {
    const [[vars]] = await db.query('SELECT @@datadir AS dir, @@skip_networking AS offline, DATABASE() AS db');
    if (path.resolve(vars.dir) !== path.join(home, 'mysql') || Number(vars.offline) !== 1 || vars.db !== profile.database) {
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

async function main() {
  init();
  if (process.argv.length !== 3) throw Error('INVALID_ARGUMENTS');
  const profile = selected();
  const { accepted, skipped } = await importIntel(profile, JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
  console.log('开发副本', profile.id, '通过', accepted, '条，跳过', skipped, '条。');
}

// Parser and database errors can contain fragments of the original input.
if (require.main === module) main().catch(() => {
  console.error('离线导入失败，请检查本地 JSON、公众号订阅和当前开发副本的 MySQL。');
  process.exitCode = 1;
});
module.exports = { importIntel, localFeeds };
