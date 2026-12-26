const { dateTimestamp } = require('./wechat_monitor_content');

const MAX_ILLUSTRATIONS = 60;
const REPORT_URL = /^https:\/\/www\.sohu\.com\/a\/\d+_\d+$/;
const REPORT_IMAGE = /^https:\/\/q\d{1,62}\.itc\.cn\/q_70\/images03\/([1-9]\d{3})(\d{2})(\d{2})\/[a-f0-9]{32}\.jpeg$/;

// Check the original spelling before URL parsing can remove ports, whitespace or dot segments.
function checkReportImage(value) {
  const match = typeof value === 'string' && REPORT_IMAGE.exec(value);
  if (!match) throw Error('UNSUPPORTED_IMAGE');
  dateTimestamp(match[1] + '-' + match[2] + '-' + match[3]);
}

function normalizeReportImages(articleUrl, urls) {
  if (typeof articleUrl !== 'string' || !REPORT_URL.test(articleUrl)) throw Error('INVALID_REPORT_URL');
  if (!Array.isArray(urls) || urls.length > MAX_ILLUSTRATIONS) throw Error('INVALID_REPORT_IMAGES');
  const unique = new Set();
  for (const url of urls) {
    checkReportImage(url);
    unique.add(url);
  }
  return [...unique];
}

// Snapshot the trusted manifest before hashing. A bad list disables only its own article.
function prepareArticle({ illustrationUrls, ...article }) {
  if (illustrationUrls === undefined) return article;
  try {
    article.illustrationUrls = normalizeReportImages(article.url, illustrationUrls);
  } catch {
    article.unavailable = true;
  }
  return article;
}

module.exports = { MAX_ILLUSTRATIONS, REPORT_IMAGE, checkReportImage, normalizeReportImages, prepareArticle };
