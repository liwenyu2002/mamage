const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { serverRequire, init, socket, version, catalog } = require('./paths.cjs');
const { localStorage } = require('./storage.cjs');
const { indexFile, imageFile } = require('./reports.cjs');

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
const matcher = serverRequire('./lib/activity_article_photos');
process.env.ACTIVITY_REPORTS_FILE = fs.existsSync(indexFile(profile)) ? indexFile(profile) : '';
const article = catalog(profile).article;
const download = async (url, signal) => {
  const index = article?.urls.indexOf(url) ?? -1;
  const file = index < 0 ? imageFile(profile, url) : path.join(profile.snapshot, 'article', String(index));
  return fs.promises.readFile(file, { signal });
};
matcher.matchArticlePhotos = matcher.createMatcher({ download });
const reader = serverRequire('./lib/activity_article_images');
reader.readImage = reader.createArticleImages({ download });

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
  process.send('ready');
});
