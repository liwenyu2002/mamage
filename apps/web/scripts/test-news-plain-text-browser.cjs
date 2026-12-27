const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const { Document, Packer, Table, TableRow, TableCell, Paragraph, TextRun, ImageRun } = require('docx');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

let browser, page;
const requests = [];
before(async () => {
  // Use the actual Markdown parser, Word reader and browser DOM without an app server.
  const { build } = await import('vite');
  const entry = path.join(root, 'src/news-table-text-fixture.js');
  const source = [
    "export { newsPlainText } from './utils/newsPlainText';",
    "export { normalizeManuscriptHandoff, manuscriptMaterialText } from './utils/manuscriptHandoff';",
    "export { readManuscript, applyManuscriptImageMatches } from './utils/readManuscript';",
    "export { socialNote } from './utils/socialNote';",
    "export { freezeContent } from './utils/wechatWorkflow';",
    "export { layoutManuscriptSource } from './wechat/layoutManuscriptTransfer';",
  ].join('\n');
  const bundle = await build({ root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{ name: 'table-fixture', resolveId: id => id === entry ? id : null, load: id => id === entry ? source : null }],
    build: { lib: { entry, name: 'fixture', formats: ['iife'] }, write: false, minify: false },
  });
  const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
  browser = await chromium.launch();
  page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  await page.route('**/*', route => { requests.push(route.request().resourceType()); return route.abort(); });
  await page.addScriptTag({ content: output.find(file => file.isEntry).code });
});

after(async () => {
  await browser?.close();
  assert.deepEqual(requests, []);
});

async function convert({ markdown, word, html }) {
  return page.evaluate(async ({ markdown, word, html }) => {
    if (word) {
      const bytes = Uint8Array.from(atob(word), c => c.charCodeAt(0));
      const file = new File([bytes], '活动安排.docx');
      const draft = await fixture.readManuscript(file, { extractImages: true });
      markdown = fixture.applyManuscriptImageMatches(draft, new Map([[1, 2], [2, 1]])).markdown;
    }
    const photos = [1, 2, 3].map(id => ({ id, url: '/fixture/' + id + '.jpg' }));
    const doc = html ? [{ kind: 'raw', html }] : fixture.freezeContent({ markdown, photos }).source.doc;
    const layout = fixture.layoutManuscriptSource({ doc, sourceDocument: { photos } }).read();
    function transfer({ markdownText, photos, message }) {
      if (message) throw new Error(message);
      const draft = fixture.normalizeManuscriptHandoff({ markdown: markdownText, photos, deliveryPhotoIds: [] });
      if (!draft.ok) throw new Error(draft.message);
      const content = { title: '日程', manual: true, markdownText: draft.markdown, photos: draft.photos };
      const results = ['weibo', 'xiaohongshu'].map(key => {
        const note = fixture.socialNote(content, key, []);
        return { title: note.title, text: note.text, photos: note.photos.map(p => p.id) };
      });
      return { results, material: fixture.manuscriptMaterialText(draft), markdown: draft.markdown };
    }
    return html ? [transfer(layout)] : [transfer({ markdownText: markdown, photos }), transfer(layout)];
  }, { markdown, word, html });
}

function verify({ results, material }, text, photos = []) {
  assert.equal(material, text);
  assert.deepEqual(results, [
    { title: '', text: text ? '日程\n\n' + text : '日程', photos },
    { title: '日程', text, photos },
  ]);
}

test('纯文本保留单行中文脚注和普通参考链接，不带出共享图片及其跳转地址', async () => {
  const markdown = [
    '接力赛结束[^1]，详见[成绩公告][公告]。',
    '![交棒][现场]',
    '[![裁判复核][现场]][大图]',
    '[^1]: 成绩复核后公布。\n[现场]: /api/image/71.png?ma=fixture\n[大图]: /api/image/71.png?original=1\n[公告]: https://campus.invalid/results',
  ].join('\n\n');
  const text = await page.evaluate(source => fixture.newsPlainText(source), markdown);
  assert.equal(text, '接力赛结束[^1]，详见成绩公告 (https://campus.invalid/results)。\n\n[^1]: 成绩复核后公布。');
});

test('新闻稿和公众号的单个 Markdown 表格保留行、空列和格内换行', async () => {
  const markdown = '| 时间 | 地点 | 安排 |\n| :--- | --- | ---: |\n| 上午 | | 甲<br>乙 |\n| 下午 | B区 | [查看](/ref) |';
  for (const source of await convert({ markdown })) {
    verify(source, '时间 ｜ 地点 ｜ 安排\n上午 ｜  ｜ 甲 / 乙\n下午 ｜ B区 ｜ 查看 (/ref)');
  }
});

test('Markdown 表内连续配图不截断所在行，也不吞掉表后的照片和正文', async () => {
  const markdown = '表前\n\n| 图文 | 备注 |\n| --- | --- |\n| 前![二](PHOTO:2)![一](PHOTO:1)后 | 末列 |\n\n![三](PHOTO:3)\n\n表后';
  for (const source of await convert({ markdown })) {
    verify(source, '表前\n\n图文 ｜ 备注\n前后 ｜ 末列\n\n表后', [2, 1, 3]);
    assert.match(source.markdown, /前.*?二.*?一.*?后.*?末列.*?三.*?表后/s);
  }
});

test('表头中间插图与行首编号不会把同一行拆成多个段落', async () => {
  const markdown = '| 现![图二](PHOTO:2)场 | 说明 |\n| --- | --- |\n| 1. 甲 | 先![图一](PHOTO:1)后 |\n| 2. 乙 | 完成 |';
  for (const source of await convert({ markdown })) {
    verify(source, '现场 ｜ 说明\n1. 甲 ｜ 先后\n2. 乙 ｜ 完成', [2, 1]);
  }
});

test('字面竖线不截掉同行文字，代码和普通列表不转成表格', async () => {
  const markdown = '| 名称 | 备注 |\n| --- | --- |\n| 甲 \\| 乙 | 原样 & 完整 |';
  const [article, layout] = await convert({ markdown });
  verify(article, '名称 ｜ 备注\n甲 | 乙 ｜ 原样 & 完整');
  assert.match(layout.material, /甲 \| 乙.*原样 & 完整/);
  const code = await page.evaluate(() => fixture.newsPlainText('3. 项目\n4. 结束\n\n' + '~~~\n|a|b|\n|---|---|\n~~~'));
  assert.equal(code, '3. 项目\n4. 结束\n\n|a|b|\n|---|---|');
});

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Bt0d5QAAAABJRU5ErkJggg==', 'base64');
const image = name => new ImageRun({ type: 'png', data: pixel, transformation: { width: 1, height: 1 },
  altText: { name, title: name, description: name } });
const cell = (values, spans = {}) => new TableCell({ ...spans, children: [values].flat().map(value =>
  typeof value === 'string' ? new Paragraph(value) : value) });
const row = (tableHeader, ...values) => new TableRow({ tableHeader, children: values.map(value =>
  value instanceof TableCell ? value : cell(value)) });
const wordTable = async rows => (await Packer.toBuffer(new Document({
  sections: [{ children: [new Table({ rows })] }],
}))).toString('base64');

test('Word 普通表和跨行跨列表经新闻稿或公众号转社交正文，图文与段落次序不变', async () => {
  const mixed = () => new Paragraph({ children: [
    new TextRun('图前'), image('第二张'), new TextRun('图间'), image('第一张'), new TextRun('图后'),
  ] });
  const line = new Paragraph({ children: [new TextRun('上行'), new TextRun({ break: 1, text: '下行' })] });
  const simple = await wordTable([row(true, '时间', '图文'), row(false, '下午', mixed())]);
  const merged = await wordTable([
    row(true, cell('流程', { columnSpan: 2 }), '安排'),
    row(false, cell('上午', { rowSpan: 2 }), '开场', ['第一段', line]),
    row(false, '结束', mixed()),
  ]);
  for (const [word, expected] of [
    [simple, '时间 ｜ 图文\n下午 ｜ 图前图间图后'],
    [merged, '流程 ｜ ← ｜ 安排\n上午 ｜ 开场 ｜ 第一段 / 上行 / 下行\n↑ ｜ 结束 ｜ 图前图间图后'],
  ]) {
    for (const source of await convert({ word })) {
      verify(source, expected, [2, 1]);
      assert.match(source.markdown, /图前.*?第二张.*?图间.*?第一张.*?图后/s);
    }
  }
});

test('公众号独立粘贴的表格保留题注、合并单元格与表内图，纯图表不产生分隔符正文', async () => {
  const one = '<img src="/fixture/1.jpg" alt="图一">';
  const two = '<img src="/fixture/2.jpg" alt="图二">';
  const html = '<table><caption>安排表</caption><tr><th colspan="2">说明</th></tr>'
    + '<tr><td rowspan="2">上午</td><td>前' + two + '中' + one + '后</td></tr>'
    + '<tr><td><p>开场</p><p>答疑<br>合影</p></td></tr></table>';
  const [source] = await convert({ html });
  verify(source, '安排表\n说明 ｜ ←\n上午 ｜ 前中后\n↑ ｜ 开场 / 答疑 / 合影', [2, 1]);
  const [only] = await convert({ html: '<table><tr><td>' + two + '</td><td>' + one + '</td></tr></table>' });
  verify(only, '', [2, 1]);
});

test('跨行只在当前行组内有效，恢复表格结构不能把字面标签当作图片', async () => {
  const html = '<table><thead><tr><th rowspan="0">时间</th><th>事项</th></tr>'
    + '<tr><th>备注</th></tr></thead><tbody><tr><td>下午</td>'
    + '<td>&lt;img src="示例"&gt; &amp; 正文</td></tr></tbody></table>';
  const [source] = await convert({ html });
  verify(source, '时间 ｜ 事项\n↑ ｜ 备注\n下午 ｜ <img src="示例"> & 正文');
});
