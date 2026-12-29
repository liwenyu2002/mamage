const { gzipSync } = require('node:zlib');

// Each route is charged for its own JS and CSS chunk group. This also catches
// heavy shared dependencies appearing on a route that doesn't use them.
const budgets = new Map([
  ['main', 335000],
  ['public-share-page', 240000],
  ['college-feed-page', 180000],
  ['album-desktop', 110000],
  ['project-detail', 195000],
  ['ai-news-writer', 170000],
  ['news-article-editor', 85000],
  ['news-word-export', 115000],
  ['personal-pdf-engine', 185000],
  ['wechat-workspace', 12000],
  ['wechat-writing', 120000],
]);

module.exports = function checkDelivery(compiler) {
  compiler.hooks.thisCompilation.tap('CheckDelivery', compilation => {
    compilation.hooks.processAssets.tap({
      name: 'CheckDelivery', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
    }, () => {
      const sizes = new Map();
      for (const [group, limit] of budgets) {
        const files = compilation.namedChunkGroups.get(group)?.getFiles()
          .filter(file => /\.(?:css|js)$/.test(file)) || [];
        let total = 0, gzip = 0;
        for (const file of files) {
          if (!sizes.has(file)) {
            const bytes = compilation.getAsset(file).source.buffer();
            sizes.set(file, { raw: bytes.length, gzip: gzipSync(bytes, { level: 5 }).length });
          }
          total += sizes.get(file).raw;
          gzip += sizes.get(file).gzip;
        }
        const result = `${group}: ${files.length} files, ${total} bytes, gzip ${gzip}/${limit} bytes`;
        console.log(result);
        if (!gzip || gzip > limit) compilation.errors.push(new Error('Check delivery budget for ' + result));
      }
    });
  });
};
