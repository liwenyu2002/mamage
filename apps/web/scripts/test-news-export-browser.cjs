const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const JSZip = require('jszip');
const webpack = require('webpack');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

test('article exports retain numbering, links and signed gallery image URLs', async t => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-news-export-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const entry = {
    word: './src/utils/newsWordExport.js',
    text: './src/utils/newsPlainText.js',
    wechat: './src/wechat/wechatExport.js',
  };
  await new Promise((resolve, reject) => webpack({
    context: root, mode: 'development', devtool: false, entry,
    output: { path: output, filename: '[name].js', library: { name: '[name]', type: 'var' } },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error || new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  }));

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const origin = 'https://export-fixture.invalid';
    await page.route('**/*', route => route.request().url() === origin + '/'
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>News export fixture</title>' })
      : route.abort());
    await page.goto(origin);
    for (const name of Object.keys(entry)) await page.addScriptTag({ path: path.join(output, name + '.js') });

    await t.test('Word writes native numbering and hyperlink relationships', async () => {
      const html = '<ol start="3"><li><p>先看 <a href="/source?a=1&amp;b=2">活动链接</a>。</p>'
        + '<ol type="I" start="8"><li>子项</li></ol><p>续段</p></li><li>第二项</li><li value="7">指定序号</li></ol>'
        + '<p><a href="javascript:void(0)">普通文本</a> <a href="mailto:editor@example.invalid">编辑邮箱</a></p>';
      async function exportWord(params) {
        const [bytes, download] = await Promise.all([
          page.evaluate(async data => {
            const blob = await word.exportNewsDocx({ title: '新闻稿', ...data });
            return Array.from(new Uint8Array(await blob.arrayBuffer()));
          }, params),
          page.waitForEvent('download'),
        ]);
        assert.equal(download.suggestedFilename(), '新闻稿.docx');
        const zip = await JSZip.loadAsync(Buffer.from(bytes));
        return Promise.all(['document.xml', 'numbering.xml', '_rels/document.xml.rels']
          .map(file => zip.file('word/' + file).async('string')));
      }
      const [doc, numbering, relations] = await exportWord({ html });
      const indicators = [...doc.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map(match => match[1]);
      assert.equal(indicators.length, 4);
      assert.equal(indicators[0], indicators[2], 'numbering continues after the nested list and continuation paragraph');
      assert.equal(new Set(indicators).size, 3);
      for (const start of [3, 8, 7]) assert.match(numbering, new RegExp('<w:startOverride w:val="' + start + '"/>'));
      assert.match(numbering, /<w:numFmt w:val="upperRoman"\/>/);
      assert.equal((doc.match(/<w:hyperlink\b/g) || []).length, 2);
      assert.match(relations, /https:\/\/export-fixture\.invalid\/source\?a=1&amp;b=2/);
      assert.match(relations, /mailto:editor@example\.invalid/);
      assert.doesNotMatch(relations, /javascript:/);

      const [markdownDoc, markdownNumbering, markdownRelations] = await exportWord({
        markdown: '5. [附件](https://example.invalid/a_(1))\n6. 第二项',
      });
      assert.equal((markdownDoc.match(/<w:numPr>/g) || []).length, 2);
      assert.match(markdownNumbering, /<w:start w:val="5"\/>/);
      assert.match(markdownRelations, /https:\/\/example\.invalid\/a_\(1\)/);
    });

    await t.test('plain text keeps link labels and destinations, drops complete image tokens', async () => {
      const markdown = '# 活动纪实\n\n3. **报道** [活动链接][ref]\n4. 查看 <https://example.invalid/info?a=1&b=2>\n'
        + '   1. 子项\n\n句首![现场](https://example.invalid/a(1).jpg "说明")句尾。\n\n![参考图片][photo]\n\n'
        + '[ref]: https://example.invalid/report(a)\n[photo]: https://example.invalid/c(2).jpg';
      const result = await page.evaluate(markdown => text.newsPlainText(markdown), markdown);
      assert.equal(result, '活动纪实\n\n3. 报道 活动链接 (https://example.invalid/report(a))\n'
        + '4. 查看 https://example.invalid/info?a=1&b=2\n   1. 子项\n\n句首句尾。');
      assert.equal(await page.evaluate(() => text.newsPlainText('![只有图](PHOTO:12)')), '');
    });

    await t.test('clipboard HTML flattens imported SVG without changing its URL parameters or image order', async () => {
      const result = await page.evaluate(() => {
        const first = '/api/image/1.jpg?e=1&s=first';
        const second = 'https://mmbiz.qpic.cn/mmbiz/2.jpg?wx_fmt=png&from=app';
        const proxy = window.location.origin + '/api/wx-img?url=' + encodeURIComponent(second);
        const imported = '<svg><foreignObject><svg style="background-image:url(/api/image/1.jpg?e=1&amp;s=first)"></svg>'
          + '<svg style="background-image:url(&quot;' + proxy + '&quot;)"></svg>'
          + '<svg style="background-image:url(' + first.replace('&', '&amp;') + ')"></svg></foreignObject></svg>';
        const output = wechat.renderClipboardArticle([{ kind: 'raw', uid: 'raw-photos', html: imported }]);
        const doc = new DOMParser().parseFromString(output.html, 'text/html');
        return { urls: [...doc.images].map(img => img.getAttribute('src')), hasSvg: Boolean(doc.querySelector('svg')), html: output.html };
      });
      const { html, ...observed } = result;
      assert.deepEqual(observed, { urls: ['/api/image/1.jpg?e=1&s=first',
        'https://mmbiz.qpic.cn/mmbiz/2.jpg?wx_fmt=png&from=app', '/api/image/1.jpg?e=1&s=first'], hasSvg: false }, html);
    });
  } finally {
    await browser.close();
  }
});
