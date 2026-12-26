const fs = require('node:fs/promises');
const { isAbsolute } = require('node:path');
const { hash } = require('./wechat_monitor_content');
const { validateFeed } = require('./activity_intel_client');

// No account, keyword or workspace defaults. A subscription change creates a
// separate checkpoint and removes the old feed from the candidate allowlist.
function subscriptions(env = process.env) {
  const sources = new Map();
  if (env.ACTIVITY_INTEL_ENABLED !== '1') return sources;
  const config = JSON.parse(env.ACTIVITY_INTEL_FEEDS || '{}');
  if (!config || Array.isArray(config) || typeof config !== 'object') throw Error('INVALID_FEEDS');
  for (const [scope, feeds] of Object.entries(config)) {
    if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) || !Array.isArray(feeds) || !feeds.length) throw Error('INVALID_FEEDS');
    const feedMap = new Map();
    for (const source of feeds) {
      const feed = validateFeed(source);
      // 查询参数变化时不能沿用按 account_name 分页的旧游标。
      const key = feed.kind === 'wechat' && feed.account && feed.sourceId ? hash(['local-source-v1', feed]) : hash(feed);
      feedMap.set(key, feed);
    }
    sources.set(scope, feedMap);
  }
  if (!sources.size) throw Error('MISSING_FEEDS');
  return sources;
}

function configuredFeeds(env = process.env) {
  try { return subscriptions(env); } catch {
    // Invalid configuration must not break normal album activity workflows.
    console.error('[activity-intel] invalid ACTIVITY_INTEL_FEEDS, disabled');
    return new Map();
  }
}

async function readServiceToken(path = process.env.ACTIVITY_INTEL_TOKEN_FILE) {
  if (!path || !isAbsolute(path)) throw Error('MISSING_SERVICE_TOKEN');
  const file = await fs.open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 8194 || (stat.mode & 0o007)) throw Error('INVALID_SERVICE_TOKEN_FILE');
    return (await file.readFile('utf8')).trim();
  } finally { await file.close(); }
}

module.exports = { subscriptions, configuredFeeds, readServiceToken };
