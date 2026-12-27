const fs = require('node:fs');
const http = require('node:http');
const { serverRequire, init, socket, version, catalog } = require('./paths.cjs');
const { localStorage } = require('./storage.cjs');
const { indexFile } = require('./reports.cjs');
const { installArticleSources, localWebReview } = require('./article-sources.cjs');

init();
const profile = version(process.env.MAMAGE_DEV_PROFILE);
if (process.env.NODE_ENV !== 'development' || process.env.MAMAGE_DEV_SOCKET !== socket ||
    process.env.DB_NAME !== profile.database || process.env.DB_PORT !== '1' || !process.send) {
  throw Error('Start the isolated API with npm run dev');
}

// In this child only, allow the private database and loopback HTTP services.
// Direct web imports, remote workers and integrations have no role in local development.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const params = Array.isArray(args[0]) ? args[0][0] : args[0];
  const allowed = params?.path ? params.path === socket :
    ['127.0.0.1', '::1', 'localhost'].includes(params?.host || args[1]);
  if (!allowed) throw Object.assign(Error('Development network isolation'), { code: 'ENETUNREACH' });
  return connect.apply(this, args);
};

// The router captures configuredFeeds on load. Keep the collector disabled
// even if startup is called in a future version of the development server.
process.env.ACTIVITY_INTEL_ENABLED = '0';
const intel = serverRequire('./lib/activity_intel_config');
const { localFeeds } = require('./intel.cjs');
let feeds = new Map();
try { feeds = localFeeds(profile); } catch {
  console.error('[activity-intel] 本地订阅文件无效，已停用候选读取');
}
intel.configuredFeeds = () => feeds;

const storage = serverRequire('./lib/cos_storage');
Object.assign(storage, localStorage(profile, storage));
process.env.ACTIVITY_REPORTS_FILE = fs.existsSync(indexFile(profile)) ? indexFile(profile) : '';
process.env.ACTIVITY_WEB_ENABLED = '0';
let review;
try { review = localWebReview(profile); } catch {
  console.error('[activity-web] 本地报道快照无效，已停用网页候选读取');
}
if (review) serverRequire('./lib/activity_web_config').configuredReviewScopes = () => review.scopes;
installArticleSources(profile, catalog(profile).article, serverRequire, review?.pages);

const { app, runtime } = serverRequire('./app');
const server = http.createServer((req, res) => {
  if (req.headers.host !== '127.0.0.1:8000' ||
      (req.headers.origin && req.headers.origin !== process.env.CORS_ORIGIN) ||
      req.headers['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403).end(); return;
  }
  app(req, res);
});
process.on('disconnect', () => runtime.shutdown('local-parent-exit'));
server.listen(8000, '127.0.0.1', () => {
  runtime.markStarted(server);
  // Local-only comparison of thumbnails and already archived illustrations.
  serverRequire('./lib/activity_photo_worker').start();
  process.send('ready');
});
