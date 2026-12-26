// A small, opt-in editorial supplement for public reports missing from the feeds.
// Only the server operator can supply the image list. A client submits a review key.
const fs = require('node:fs');
const path = require('node:path');
const { assetValues, field } = require('./activity_values');
const { hash } = require('./wechat_monitor_content');
const { normalizeReportImages } = require('./activity_article_photos');
const { validateBlocks, wechatContent } = require('./activity_article_content');

const MAX_BYTES = 2 * 1024 * 1024;
function normalizeReport(row) {
  if (row.publisher != null) {
    const report = assetValues({ ...row, channel: '公众号' });
    const publisher = field(row.publisher, '公众号名称', 100);
    if (!report.url.startsWith('https://mp.weixin.qq.com/s') || !report.publishedAt) throw Error('INVALID_WECHAT_REPORT');
    // A verified WeChat snapshot carries its own ordered images. Do not mix in
    // an operator-supplied URL list or fall back to another publisher's CDN.
    const blocks = validateBlocks(row.blocks);
    if (!blocks.some(b => b.text)) throw Error('INCOMPLETE_REPORT');
    let layout;
    if (row.wechatBlocks) {
      const copy = wechatContent({ title: report.title, blocks: row.wechatBlocks });
      if (!copy || copy.partial || hash(copy.blocks) !== hash(blocks)) throw Error('REPORT_CONTENT_CHANGED');
      layout = copy.layout;
    }
    const illustrationUrls = [...new Set(blocks.filter(b => b.type === 'image').map(b => b.url))];
    return { ...report, publisher, illustrationUrls, blocks, ...(layout && { layout }) };
  }
  const illustrationUrls = normalizeReportImages(row.url, row.illustrationUrls);
  const report = assetValues({ ...row, channel: '其他' });
  if (!report.publishedAt || !illustrationUrls.length) throw Error('INCOMPLETE_REPORT');
  const blocks = row.blocks == null ? undefined : validateBlocks(row.blocks, illustrationUrls);
  return { ...report, illustrationUrls, ...(blocks && { blocks }) };
}

function reportCatalog(config) {
  if (!config || Array.isArray(config) || typeof config !== 'object') throw Error('INVALID_REPORTS');
  const result = new Map();
  for (const [scope, rows] of Object.entries(config)) {
    if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(scope) || !Array.isArray(rows) || rows.length > 100) {
      throw Error('INVALID_REPORT_SCOPE');
    }
    const reports = new Map();
    for (const row of rows) {
      const report = normalizeReport(row);
      if (reports.has(report.url)) throw Error('DUPLICATE_REPORT');
      reports.set(report.url, { ...report, sourceLabel: report.publisher || '搜狐转载', reportKey: hash([scope, report]) });
    }
    result.set(scope, reports);
  }
  return result;
}

function configuredReports(file = process.env.ACTIVITY_REPORTS_FILE) {
  if (!file) return new Map();
  try {
    const stat = path.isAbsolute(file) && fs.statSync(file);
    if (!stat || !stat.isFile() || stat.size > MAX_BYTES) {
      throw Error('INVALID_REPORTS_FILE');
    }
    return reportCatalog(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    console.error('[activity-reports] invalid ACTIVITY_REPORTS_FILE, disabled');
    return new Map();
  }
}

module.exports = { normalizeReport, reportCatalog, configuredReports, MAX_BYTES };
