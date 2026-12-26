// Explicit, offline-first supplement for a report verified by an editor.
// Only this import step contacts the publisher and its CDN. No DB or album inputs.
const fs = require('node:fs');
const path = require('node:path');
const { init, selected, serverRequire } = require('./paths.cjs');
const { hash } = serverRequire('./lib/wechat_monitor_content');

const directory = profile => path.join(profile.overlay, 'reports');
const indexFile = profile => path.join(directory(profile), 'index.json');
const imageFile = (profile, url) => path.join(directory(profile), hash(url));

async function wechatReport(row, fetchPage = serverRequire('./lib/wechat_article_source').fetchWechatArticleHtml) {
  const { normalizeUrl } = serverRequire('./lib/activity_values');
  const { parseArticle } = serverRequire('./lib/wechat_monitor_content');
  const { wechatContent } = serverRequire('./lib/activity_article_content');
  const { chinaDay } = serverRequire('./lib/activity_candidates');
  const url = normalizeUrl(row.url);
  if (!url.startsWith('https://mp.weixin.qq.com/s')) throw Error('INVALID_WECHAT_REPORT');
  const { html } = await fetchPage(url);
  const article = parseArticle(html, url, { expected_names: [row.publisher], since_date: '1970-01-01' });
  if (article.title !== row.title || chinaDay(article.publishedAt) !== row.publishedAt) throw Error('REPORT_METADATA_CHANGED');
  let wechatBlocks = article.blocks;
  // Overlapping layout ornaments become full-size pictures in a linear reader.
  // An editor can explicitly keep only the numbered photos from the original.
  if (row.imageNumbers != null) {
    const $ = serverRequire('cheerio').load(html);
    const images = $('#js_content img');
    if (!Array.isArray(row.imageNumbers) || !row.imageNumbers.length ||
        row.imageNumbers.some(n => !Number.isInteger(n) || n < 1 || n > images.length)) throw Error('INVALID_IMAGE_NUMBERS');
    images.filter(i => !row.imageNumbers.includes(i + 1)).remove();
    wechatBlocks = serverRequire('./lib/wechat_article_import').extractFullArticleFromHtml($.html()).blocks;
  }
  const content = wechatContent({ ...row, blocks: wechatBlocks });
  if (!content || content.partial) throw Error('INCOMPLETE_REPORT');
  return { ...row, blocks: content.blocks, wechatBlocks };
}

async function cacheReport(profile, row, download) {
  const { normalizeReport, reportCatalog, MAX_BYTES } = serverRequire('./lib/activity_reports');
  const report = normalizeReport(row);
  const dir = directory(profile), index = indexFile(profile);
  const previous = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8'))['1:1'] : [];
  // Persist the editor's source, never trust cached layout HTML on reload.
  const { layout, ...record } = report;
  if (layout) record.wechatBlocks = row.wechatBlocks;
  const config = { '1:1': [...previous.filter(item => item.url !== report.url), record] };
  reportCatalog(config);
  const manifest = JSON.stringify(config);
  if (Buffer.byteLength(manifest) > MAX_BYTES) throw Error('Report catalog too large');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(dir, '.stage-'));
  try {
    for (const url of report.illustrationUrls) {
      const file = imageFile(profile, url);
      if (fs.existsSync(file)) continue;
      const bytes = await download(url, AbortSignal.timeout(15000));
      fs.writeFileSync(path.join(stage, hash(url)), bytes);
    }
    for (const name of fs.readdirSync(stage)) fs.renameSync(path.join(stage, name), path.join(dir, name));
    fs.writeFileSync(path.join(stage, 'index.json'), manifest);
    fs.renameSync(path.join(stage, 'index.json'), index);
    return report.illustrationUrls.length;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  init();
  if (process.argv.length !== 3) throw Error('npm run dev:report -- <report.json>');
  const profile = selected();
  if (profile.id === 'empty') throw Error('请先选择开发快照');
  let row = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const { downloadIllustration } = serverRequire('./lib/activity_article_photos');
  if (row.publisher != null) {
    row = await wechatReport(row);
  } else if (!row.blocks) {
    const { fetchReportBlocks } = serverRequire('./lib/activity_article_content');
    row.blocks = await fetchReportBlocks(row);
  }
  const count = await cacheReport(profile, row, downloadIllustration);
  console.log('已缓存报道正文和配图', count, '张。重启开发服务后可在相册中核对推荐。');
}

if (require.main === module) main().catch(error => {
  console.error('导入失败', error instanceof SyntaxError ? '请核对 JSON 格式' : error.message);
  process.exitCode = 1;
});
module.exports = { cacheReport, wechatReport, indexFile, imageFile };
