const fs = require('node:fs');
const path = require('node:path');
const { serverRequire, catalog } = require('./paths.cjs');
const { imageFile, indexFile } = require('./reports.cjs');

// Independent of the feed catalog. Only a locally replayed public edition can
// be reviewed and later read offline. Do not rank it as an editorial report.
const reviewFile = profile => path.join(profile.overlay, 'web-reviews.json');
function localWebReview(profile) {
  const file = reviewFile(profile);
  const scopes = new Map(), pages = new Map();
  if (profile.id === 'empty' || !fs.existsSync(file)) return { scopes, pages };
  const { MAX_BYTES } = serverRequire('./lib/activity_reports');
  if (fs.statSync(file).size > MAX_BYTES) throw Error('INVALID_LOCAL_WEB_REVIEW');
  const records = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(records) || records.length > 100) throw Error('INVALID_LOCAL_WEB_REVIEW');
  const { publicUrl } = serverRequire('./lib/activity_web_source');
  const { validateBlocks } = serverRequire('./lib/activity_article_content');
  const { projects, unit } = catalog(profile);
  const eligible = new Set(projects.filter(p => p.restricted_to_user_id == null).map(p => p.id));
  const ids = new Set();
  for (const { projectId, url, blocks, partial } of records) {
    if (!eligible.has(projectId) || partial || publicUrl(url).href !== url) throw Error('INVALID_LOCAL_WEB_REVIEW');
    const body = validateBlocks(blocks, null, url);
    if (!body.some(b => b.text)) throw Error('INVALID_LOCAL_WEB_REVIEW');
    ids.add(projectId);
    pages.set(url, { url, blocks: body });
  }
  if (ids.size) scopes.set('1:1', { organization: unit.organization, projects: [...ids] });
  return { scopes, pages };
}

// Only the isolated development child uses the snapshot and explicitly
// imported reports. The regular capture path still checks the exact edition.
function localArticleSources(profile, article, webPages = new Map()) {
  const { configuredReports } = serverRequire('./lib/activity_reports');
  const index = indexFile(profile);
  const reports = fs.existsSync(index) ? configuredReports(index).get('1:1') : null;
  const files = new Map();
  for (const { blocks } of webPages.values()) {
    for (const block of blocks) if (block.type === 'image') files.set(block.url, imageFile(profile, block.url));
  }
  for (const report of reports?.values() || []) {
    for (const url of report.illustrationUrls) files.set(url, imageFile(profile, url));
  }
  for (const [index, url] of (article?.urls || []).entries()) {
    files.set(url, path.join(profile.snapshot, 'article', String(index)));
  }
  return {
    async verify({ url }) {
      if (url === article?.url && article?.reading) return article.reading;
      return reports?.get(url) || webPages.get(url) || null;
    },
    async download(url, signal) {
      const file = files.get(url);
      if (!file) throw Error('Unknown local illustration');
      return fs.promises.readFile(file, { signal });
    },
  };
}

function installArticleSources(profile, article, load = serverRequire, webPages) {
  const sources = localArticleSources(profile, article, webPages);
  const matcher = load('./lib/activity_article_photos');
  const reader = load('./lib/activity_article_images');
  matcher.matchArticlePhotos = matcher.createMatcher({ download: sources.download });
  reader.captureArchiveImages = reader.createArchiveCapture(sources);
}

module.exports = { localArticleSources, installArticleSources, localWebReview, reviewFile };
