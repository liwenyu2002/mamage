const fs = require('node:fs');
const path = require('node:path');
const { serverRequire } = require('./paths.cjs');
const { imageFile, indexFile } = require('./reports.cjs');

// Only the isolated development child uses the snapshot and explicitly
// imported reports. The regular capture path still checks the exact edition.
function localArticleSources(profile, article) {
  const { configuredReports } = serverRequire('./lib/activity_reports');
  const index = indexFile(profile);
  const reports = fs.existsSync(index) ? configuredReports(index).get('1:1') : null;
  const files = new Map();
  for (const report of reports?.values() || []) {
    for (const url of report.illustrationUrls) files.set(url, imageFile(profile, url));
  }
  for (const [index, url] of (article?.urls || []).entries()) {
    files.set(url, path.join(profile.snapshot, 'article', String(index)));
  }
  return {
    async verify({ url }) {
      if (url === article?.url && article?.reading) return article.reading;
      return reports?.get(url) || null;
    },
    async download(url, signal) {
      const file = files.get(url);
      if (!file) throw Error('Unknown local illustration');
      return fs.promises.readFile(file, { signal });
    },
  };
}

function installArticleSources(profile, article, load = serverRequire) {
  const sources = localArticleSources(profile, article);
  const matcher = load('./lib/activity_article_photos');
  const reader = load('./lib/activity_article_images');
  matcher.matchArticlePhotos = matcher.createMatcher({ download: sources.download });
  reader.captureArchiveImages = reader.createArchiveCapture(sources);
}

module.exports = { localArticleSources, installArticleSources };
