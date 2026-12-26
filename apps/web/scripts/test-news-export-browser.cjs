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

test('article exports retain tables, numbering, links and signed gallery image URLs', async t => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-news-export-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const entry = {
    word: './src/utils/newsWordExport.js',
    preview: './src/utils/newsArticlePreview.js',
    reader: './src/utils/readManuscript.js',
    handoff: './src/utils/manuscriptHandoff.js',
    editor: './src/utils/newsEditorModel.js',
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
      const parts = await Promise.all(['document.xml', 'numbering.xml', '_rels/document.xml.rels']
        .map(file => zip.file('word/' + file).async('string')));
      return [...parts, zip];
    }

    await t.test('Word writes native numbering and hyperlink relationships', async () => {
      const html = '<ol start="3"><li><p>先看 <a href="/source?a=1&amp;b=2">活动链接</a>。</p>'
        + '<ol type="I" start="8"><li>子项</li></ol><p>续段</p></li><li>第二项</li><li value="7">指定序号</li></ol>'
        + '<p><a href="javascript:void(0)">普通文本</a> <a href="mailto:editor@example.invalid">编辑邮箱</a></p>';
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

    await t.test('Word exports the brief preview as one native table with an editable header and body', async () => {
      const longText = '现场工作简报记录1234567890'.repeat(45);
      const markdown = [
        '汇总开始。', '',
        '| 环节 | 人数 | 备注 |',
        '| --- | ---: | --- |',
        '| 签到 | 12 | ' + longText + '<br>另起一行 |',
        '| 分组 | 0 | |', '',
        '汇总结束。',
      ].join('\n');
      const html = await page.evaluate(markdown => preview.renderNewsPreviewHtml(markdown, '', [], []), markdown);
      assert.match(html, /<table>/);
      const [doc] = await exportWord({ html });
      const result = await page.evaluate(xml => {
        const tree = new DOMParser().parseFromString(xml, 'application/xml');
        const ns = tree.documentElement.namespaceURI;
        const find = (node, name) => Array.from(node.getElementsByTagNameNS(ns, name));
        const text = node => find(node, 't').map(el => el.textContent).join('');
        const [body] = find(tree, 'body');
        const [table] = find(body, 'tbl');
        if (!table) return null;
        const rows = find(table, 'tr');
        return {
          tableCount: find(body, 'tbl').length,
          blockOrder: Array.from(body.children, el => el === table ? '表格' : text(el)).filter(Boolean),
          gridColumns: find(table, 'gridCol').length,
          layout: find(table, 'tblLayout')[0]?.getAttributeNS(ns, 'type'),
          headerRows: rows.map(row => find(row, 'tblHeader').length),
          boldHeaders: find(rows[0], 'tc').map(cell => find(cell, 'b').length),
          numericAlignment: find(find(rows[1], 'tc')[1], 'jc')[0]?.getAttributeNS(ns, 'val'),
          cells: rows.map(row => find(row, 'tc').map(text)),
          wrap: { breaks: find(table, 'br').length, noWrap: find(table, 'noWrap').length, fixedRowHeight: find(table, 'trHeight').length },
        };
      }, doc);
      assert.deepEqual(result, {
        tableCount: 1, blockOrder: ['新闻稿', '汇总开始。', '表格', '汇总结束。'],
        gridColumns: 3, layout: 'fixed', headerRows: [1, 0, 0], boldHeaders: [1, 1, 1], numericAlignment: 'right',
        cells: [['环节', '人数', '备注'], ['签到', '12', longText + '另起一行'], ['分组', '0', '']],
        wrap: { breaks: 1, noWrap: 0, fixedRowHeight: 0 },
      });
    });

    await t.test('Word preserves merged cells, links, lists and signed photos in and around a table', async () => {
      const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
      const photoUrl = origin + '/api/image/1.png?e=1&s=fixture';
      const imageRequests = [];
      await page.route(photoUrl, route => {
        imageRequests.push(route.request().url());
        return route.fulfill({ contentType: 'image/png', body: pixel });
      });
      try {
        const html = '<ol start="3"><li>表前编号</li></ol>'
          + '<table><caption>表格说明</caption><thead><tr><th colspan="3">表头</th></tr></thead>'
          + '<tbody><tr><td>一列</td><td rowspan="2"><a href="/source?item=2">原文链接</a></td>'
          + '<td><figure><img src="/api/image/1.png?e=1&amp;s=fixture"><figcaption>表内图说</figcaption></figure></td></tr>'
          + '<tr><td>一列续行</td><td><ol start="5"><li>表内编号</li></ol></td></tr></tbody></table>'
          + '<figure><img src="/api/image/1.png?e=1&amp;s=fixture"><figcaption>表后图说</figcaption></figure>';
        const [doc, numbering, relations, zip] = await exportWord({ html });
        const tableXml = /<w:tbl>.*?<\/w:tbl>/s.exec(doc)?.[0];
        assert.ok(tableXml);
        assert.match(tableXml, /<w:gridSpan w:val="3"/);
        assert.match(tableXml, /<w:vMerge w:val="restart"/);
        assert.match(tableXml, /一列续行.*?<w:vMerge w:val="continue".*?表内编号/s);
        assert.match(tableXml, /<w:hyperlink\b.*?原文链接/s);
        assert.match(tableXml, /<w:drawing>.*?表内图说/s);
        assert.match(doc, /表前编号.*?表格说明.*?<w:tbl>.*?<\/w:tbl>.*?<w:drawing>.*?表后图说/s);
        for (const label of ['表格说明', '表内图说', '表后图说', '原文链接']) {
          assert.equal(doc.split(label).length - 1, 1, label);
        }
        assert.equal((doc.match(/<w:drawing>/g) || []).length, 2);
        assert.equal((doc.match(/<w:numPr>/g) || []).length, 2);
        assert.match(numbering, /<w:startOverride w:val="5"\/>/);
        assert.match(relations, /https:\/\/export-fixture\.invalid\/source\?item=2/);
        assert.deepEqual(imageRequests, [photoUrl], 'two independent Word drawings reuse one download');

        // Simulate an editor adding a second paragraph and a soft return in Word.
        const updated = doc.replace(/(<w:t[^>]*>一列<\/w:t><\/w:r><\/w:p>)/,
          '$1<w:p><w:r><w:t>Word 新增段</w:t><w:br/><w:t>手动续行</w:t></w:r></w:p>');
        assert.notEqual(updated, doc);
        zip.file('word/document.xml', updated);
        const bytes = await zip.generateAsync({ type: 'base64' });
        const result = await page.evaluate(async ({ bytes, photoUrl }) => {
          const file = new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], '简报修改稿.docx');
          const imported = await reader.readManuscript(file, { extractImages: true });
          const matched = reader.applyManuscriptImageMatches(imported, new Map([[2, 202], [1, 201]]));
          const normalized = handoff.normalizeManuscriptHandoff({ markdown: matched.markdown,
            photos: [{ id: 202, url: photoUrl }, { id: 201, url: photoUrl }] });
          if (!normalized.ok) throw new Error(normalized.message);
          const { markdown: edited } = editor.editorMarkdown(editor.editorDocument(normalized.markdown));
          const rendered = preview.renderNewsPreviewHtml(edited, '', [], normalized.photos);
          const tree = new DOMParser().parseFromString(rendered, 'text/html');
          return {
            warnings: matched.tableLayoutWarnings || 0, images: imported.images.map(image => image.number),
            photoIds: normalized.photos.map(photo => photo.id),
            header: tree.querySelector('th[colspan="3"]')?.textContent.trim(),
            mergedLink: tree.querySelector('td[rowspan="2"] a')?.getAttribute('href'),
            paragraphs: Array.from(tree.querySelectorAll('tr:nth-child(2) td:first-child > p'), p => p.innerHTML),
            tableList: tree.querySelector('table ol')?.start,
            imagePositions: Array.from(tree.images, image => [Boolean(image.closest('table')), image.getAttribute('src').split('#')[1]]),
            rendered,
          };
        }, { bytes, photoUrl });
        const { rendered, ...preserved } = result;
        assert.deepEqual(preserved, { warnings: 0, images: [1, 2], photoIds: [201, 202], header: '表头',
          mergedLink: origin + '/source?item=2', paragraphs: ['一列', 'Word 新增段<br>手动续行'],
          tableList: 5, imagePositions: [[true, 'mamage-photo=201'], [false, 'mamage-photo=202']],
        });
        const [secondExport, , secondRelationships] = await exportWord({ html: rendered });
        assert.match(secondExport, /<w:gridSpan w:val="3"/);
        assert.match(secondExport, /<w:vMerge w:val="continue"/);
        assert.match(secondExport, /Word 新增段.*?<w:br\/>.*?手动续行/s);
        assert.match(secondRelationships, /source\?item=2/);
        assert.equal((secondExport.match(/<w:drawing>/g) || []).length, 2);
      } finally {
        await page.unroute(photoUrl);
      }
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
