const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { Document, Packer, Paragraph, TextRun, ExternalHyperlink, HeadingLevel, AlignmentType,
  LevelFormat, ImageRun, Table, TableRow, TableCell } = require('docx');
const JSZip = require('jszip');
const webpack = require('webpack');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

let browser;
let context;
let page;
let directory;
const requests = [];
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-read-manuscript-'));
  await new Promise((resolve, reject) => webpack({
    mode: 'development',
    devtool: false,
    entry: {
      manuscriptReader: { import: path.resolve(__dirname, '../src/utils/readManuscript.js'), library: { name: 'manuscriptReader', type: 'var' } },
      manuscriptExporter: { import: path.resolve(__dirname, '../src/utils/newsWordExport.js'), library: { name: 'manuscriptExporter', type: 'var' } },
    },
    output: { path: directory, filename: '[name].js' },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error || new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  }));
  browser = await chromium.launch();
  context = await browser.newContext({ offline: true });
  await context.route('**/*', route => {
    requests.push(route.request().url());
    return route.abort();
  });
  page = await context.newPage();
  for (const bundle of ['manuscriptReader.js', 'manuscriptExporter.js']) {
    await page.addScriptTag({ path: path.join(directory, bundle) });
  }
});

after(async () => {
  await browser?.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
  assert.deepEqual(requests, [], 'importing manuscripts must not initiate browser requests');
});

function read(name, input) {
  return page.evaluate(({ name, source, base64 }) => {
    const data = base64 ? Uint8Array.from(atob(source), character => character.charCodeAt(0)) : source;
    return manuscriptReader.readManuscript(new File([data], name));
  }, { name, source: typeof input === 'string' ? input : Buffer.from(input).toString('base64'),
    base64: typeof input !== 'string' });
}

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const paragraph = body => '<w:p>' + body + '</w:p>';
const run = value => '<w:r><w:t>' + value + '</w:t></w:r>';

function xmlPackage(body) {
  return new JSZip().file('word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}"><w:body>${body}</w:body></w:document>`);
}

test('the Word round trip keeps title, headings, numbering, paragraphs, hyperlinks and table text', async () => {
  const doc = new Document({ numbering: { config: [{ reference: 'steps', levels: [
    { level: 0, format: LevelFormat.DECIMAL, text: '%1.', start: 3, alignment: AlignmentType.START },
    { level: 1, format: LevelFormat.LOWER_LETTER, text: '%2)', alignment: AlignmentType.START },
  ] }] }, sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: '实践活动报道' }),
    new Paragraph({ heading: HeadingLevel.HEADING_2, text: '活动安排' }),
    new Paragraph({ children: [
      new TextRun('查看 '),
      new ExternalHyperlink({ link: 'https://example.invalid/news?q=1&x=2', children: [new TextRun('活动通知')] }),
      new TextRun('，按时参加。'),
    ] }),
    new Paragraph({ text: '签到', numbering: { reference: 'steps', level: 0 } }),
    new Paragraph({ text: '签到说明', numbering: { reference: 'steps', level: 1 } }),
    new Paragraph({ text: '分组讨论', numbering: { reference: 'steps', level: 0 } }),
    new Paragraph({ text: '记录分工', numbering: { reference: 'steps', level: 1 } }),
    new Paragraph({ children: [new TextRun('图前'), new ImageRun({ type: 'png', data: pixel,
      transformation: { width: 1, height: 1 } }), new TextRun('图后'),
    new ImageRun({ type: 'png', data: pixel, transformation: { width: 1, height: 1 } })] }),
    new Paragraph('图片说明仍在。'),
    new Table({ rows: [new TableRow({ children: [new TableCell({ children: [
      new Paragraph('表格文字一'), new Paragraph('表格文字二'),
    ] })] })] }),
  ] }] });
  const word = await Packer.toBuffer(doc);
  const imported = await read('真实往返.DOCX', word);
  assert.deepEqual(imported, {
    title: '实践活动报道',
    markdown: '## 活动安排\n\n查看 [活动通知](<https://example.invalid/news?q=1&x=2>)，按时参加。\n\n'
      + '3. 签到  \n    a) 签到说明  \n4. 分组讨论  \n    a) 记录分工\n\n图前图后\n\n图片说明仍在。\n\n<table>\n<tbody>\n<tr><td>\n\n表格文字一\n\n表格文字二\n\n</td></tr>\n</tbody>\n</table>',
    omittedImages: 2,
  });
  const second = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph('普通开头'), new Paragraph({ heading: HeadingLevel.HEADING_1, text: '后续一级标题' }),
  ] }] }));
  assert.deepEqual(await read('不猜标题.docx', second), {
    title: '', markdown: '普通开头\n\n# 后续一级标题', omittedImages: 0,
  });
});

test('MaMage Word round trip preserves the semantic title, its appearance, numbering and links', async () => {
  const { bytes, reimported } = await page.evaluate(async () => {
    const preventDownload = event => { if (event.target.download) event.preventDefault(); };
    document.addEventListener('click', preventDownload);
    try {
      const doc = await manuscriptExporter.exportNewsDocx({
        title: '本机导出的稿件', subtitle: '保留副标题',
        html: '<h1>活动过程</h1><h2>分组安排</h2><p>查看<a href="https://example.invalid/source">活动资料</a>。</p>'
          + '<ol start="7"><li>先核对</li><li>后发布</li></ol>',
      });
      return {
        bytes: Array.from(new Uint8Array(await doc.arrayBuffer())),
        reimported: await manuscriptReader.readManuscript(new File([doc], '导出稿.docx')),
      };
    } finally {
      document.removeEventListener('click', preventDownload);
    }
  });
  assert.deepEqual(reimported, { title: '本机导出的稿件', omittedImages: 0,
    markdown: '保留副标题\n\n## 活动过程\n\n### 分组安排\n\n查看[活动资料](<https://example.invalid/source>)。\n\n7. 先核对\n8. 后发布' });
  const zip = await JSZip.loadAsync(Uint8Array.from(bytes));
  const xml = await zip.file('word/document.xml').async('string');
  const titleParagraph = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/)?.[0] || '';
  assert.match(titleParagraph, /<w:pStyle w:val="Title"\/>/);
  assert.match(titleParagraph, /<w:jc w:val="center"\/>/);
  assert.match(titleParagraph, /<w:spacing w:after="120"\/>/);
  assert.match(titleParagraph, /<w:rFonts [^>]*w:eastAsia="黑体"/);
  assert.match(titleParagraph, /<w:b(?: w:val="true")?\/>/);
  assert.match(titleParagraph, /<w:sz w:val="44"\/>/);
  const styles = await zip.file('word/styles.xml').async('string');
  const titleStyle = styles.match(/<w:style\b[^>]*w:styleId="Title"[^>]*>[\s\S]*?<\/w:style>/)?.[0] || '';
  assert.match(titleStyle, /<w:basedOn w:val="Normal"\/>/);
  assert.doesNotMatch(titleStyle, /<w:(?:sz|spacing)\b/);
});

test('orientation ignores malformed offsets, non-image IFD entries and metadata after JPEG scan data', () => {
  const { jpegNeedsOrientation } = require('../src/utils/jpegOrientation.js');
  const check = hex => jpegNeedsOrientation(Uint8Array.from(Buffer.from(hex.replaceAll(' ', ''), 'hex')).buffer);
  const app1 = 'ffe1 0022 457869660000 ';
  const be = '4d4d 002a 00000008 0001 0112 0003 00000001 00060000 00000000';
  const le = '4949 2a00 08000000 0100 1201 0300 01000000 06000000 00000000';
  assert.equal(check('ffd8 ffe0 0002 ' + app1 + be), true);
  assert.equal(check('ffd8 ffff e0 0002 ' + app1 + le), true);
  for (const bytes of ['ffd8', 'ffd8 ff', 'ffd8 ffe1 0000', 'ffd8 ffda 0002 ' + app1 + be,
    'ffd8 ' + app1 + be.slice(0, 16), 'ffd8 ' + app1 + be.replace('00000008', 'fffffffc'),
    'ffd8 ' + app1 + be.replace('0112', '011a'), 'ffd8 ' + app1 + be.replace('00060000', '00090000')]) {
    assert.equal(check(bytes), false);
  }
});

test('Word normalizes EXIF rotations and reflections while keeping upright JPEGs byte for byte', async () => {
  const sharp = createRequire(path.resolve(__dirname, '../../server/package.json'))('sharp');
  const source = sharp({ create: { width: 48, height: 24, channels: 3, background: '#e32828' } })
    .composite([{ input: { create: { width: 24, height: 24, channels: 3, background: '#184dc8' } }, left: 24, top: 0 }]);
  const originals = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(orientation =>
    source.clone().withMetadata({ orientation }).jpeg({ quality: 96 }).toBuffer()));
  const files = await page.evaluate(async variants => {
    const urls = variants.map(bytes => URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'image/jpeg' })));
    const preventDownload = event => { if (event.target.download) event.preventDefault(); };
    document.addEventListener('click', preventDownload);
    try {
      const doc = await manuscriptExporter.exportNewsDocx({
        title: '手机照片',
        html: urls.map((url, i) => `<img src="${url}" alt="配图${i + 1}">`).join(''),
      });
      const data = await manuscriptReader.readManuscript(new File([doc], '手机照片.docx'), { extractImages: true });
      return Promise.all(data.images.map(async image => Array.from(new Uint8Array(await image.blob.arrayBuffer()))));
    } finally {
      urls.forEach(url => URL.revokeObjectURL(url));
      document.removeEventListener('click', preventDownload);
    }
  }, originals.map(bytes => [...bytes]));
  assert.equal(files.length, 8);
  assert.deepEqual(Buffer.from(files[0]), originals[0]);
  for (const [index, encoded] of files.entries()) {
    const embedded = sharp(Buffer.from(encoded));
    const { orientation = 1, width, height, format } = await embedded.metadata();
    assert.equal(orientation, 1, 'EXIF ' + (index + 1) + ' still needs reader-side correction');
    assert.equal(format, 'jpeg');
    assert.deepEqual([width, height], index >= 4 ? [24, 48] : [48, 24]);
    const reference = sharp(originals[index]).rotate();
    const corner = async pipeline => {
      const [red, , blue] = await pipeline.extract({ left: 6, top: 6, width: 1, height: 1 }).raw().toBuffer();
      return red > blue ? 'red' : 'blue';
    };
    assert.equal(await corner(embedded), await corner(reference), 'EXIF ' + (index + 1));
  }
});

test('Word refreshes expired gallery originals once, keeps per-placement alt, and isolates denied or unsafe sources', async t => {
  const requireServer = createRequire(path.resolve(__dirname, '../../server/package.json'));
  const sharp = requireServer('sharp');
  const makePhoto = (width, height, background) => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
  const [first, second, publicPhoto, rawPhoto] = await Promise.all([
    makePhoto(12, 18, '#d23b31'), makePhoto(24, 16, '#24a772'), makePhoto(20, 20, '#2d6ba7'), makePhoto(36, 24, '#112233'),
  ]);
  const origin = 'https://word-delivery.fixture';
  const publicUrl = 'https://public-picture.fixture/photo.png';
  const requested = [], batches = [];
  const exportContext = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => exportContext.close());
  await exportContext.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.href === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (url.href === origin + '/api/photos/delivery-sources') {
      assert.equal(req.method(), 'POST');
      assert.equal(req.headers().authorization, 'Bearer word-delivery-fixture');
      const { photoIds } = req.postDataJSON();
      batches.push(photoIds);
      if (photoIds.includes(99)) return route.fulfill({ status: 404, json: { error: 'PHOTO_NOT_FOUND' } });
      return route.fulfill({ json: { items: photoIds.map(id => ({ id, url: id === 43
        ? 'https://untrusted.fixture/api/image/43.png?ma=foo&original=1' : `/api/image/${id}.png?ma=fresh&original=1`,
      })) } });
    }
    requested.push(url.origin === origin ? url.pathname + url.search : url.href);
    assert.equal(req.headers().authorization, undefined);
    assert.equal(req.headers().referer, undefined);
    if (url.href === publicUrl) return route.fulfill({ contentType: 'image/png', body: publicPhoto,
      headers: { 'Access-Control-Allow-Origin': origin } });
    if (url.origin === origin && url.searchParams.get('ma') === 'fresh') {
      return route.fulfill({ contentType: 'image/png', body: url.pathname.endsWith('/41.png') ? (url.searchParams.get('original') === '1' ? rawPhoto : first) : second });
    }
    return route.fulfill({ status: 403 });
  });
  const exportPage = await exportContext.newPage();
  await exportPage.goto(origin);
  for (const bundle of ['manuscriptReader.js', 'manuscriptExporter.js']) {
    await exportPage.addScriptTag({ path: path.join(directory, bundle) });
  }
  const imported = await exportPage.evaluate(async publicUrl => {
    localStorage.setItem('mamage_jwt_token', 'word-delivery-fixture');
    document.addEventListener('click', event => { if (event.target.download) event.preventDefault(); });
    const image = (id, label) => `<figure><img src="/api/image/${id}.png?ma=expired#mamage-photo=${id}" alt="图库旧说明"><figcaption>${label}</figcaption></figure>`;
    let missing = 0;
    const doc = await manuscriptExporter.exportNewsDocx({
      title: '校园活动',
      html: image(41, '展板全景') + image(99, '已撤回原片') + image(41, '展板细节') +
        image(41, '未经裁切的展板').replace('ma=expired', 'ma=expired&original=1') +
        '<table><tr><td><img src="PHOTO:42" alt="表格配图"></td></tr></table>' + image(43, '无可信地址') +
        `<p><img src="${publicUrl}" alt="外部公开图"></p>`,
      onImageUnavailable: () => { missing++; },
    });
    const data = await manuscriptReader.readManuscript(new File([doc], '校园活动.docx'), { extractImages: true });
    return { missing, markdown: data.markdown, images: await Promise.all(data.images.map(async image =>
      [image.altText, Array.from(new Uint8Array(await image.blob.arrayBuffer()))])) };
  }, publicUrl);
  assert.deepEqual(batches, [[41, 99, 42, 43], [41, 99], [41], [99], [42, 43]]);
  assert.deepEqual(requested, ['/api/image/41.png?ma=fresh', '/api/image/41.png?ma=fresh&original=1', '/api/image/42.png?ma=fresh&original=1', publicUrl]);
  assert.deepEqual(imported.images.map(([alt, bytes]) => [alt, Buffer.from(bytes)]), [
    ['展板全景', first], ['展板细节', first], ['未经裁切的展板', rawPhoto], ['表格配图', second], ['外部公开图', publicPhoto],
  ]);
  assert.equal(imported.missing, 2);
  assert.match(imported.markdown, /配图待补：已撤回原片/);
  assert.match(imported.markdown, /配图待补：无可信地址/);
});

test('Word field links keep their labels and unsafe targets are discarded', async () => {
  const body = paragraph('<w:fldSimple w:instr="HYPERLINK &quot;https://example.invalid/simple&quot;">'
    + run('简单字段') + '</w:fldSimple>' + run(' ')
    + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK &quot;https://example.invalid/field&quot; </w:instrText></w:r>'
    + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' + run('复合字段') + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    + run(' ') + '<w:fldSimple w:instr="HYPERLINK &quot;javascript:alert(1)&quot;">' + run('保留文字') + '</w:fldSimple>');
  const data = await xmlPackage(body).generateAsync({ type: 'nodebuffer' });
  assert.equal((await read('字段.docx', data)).markdown,
    '[简单字段](<https://example.invalid/simple>) [复合字段](<https://example.invalid/field>) 保留文字');
});

test('Word hyperlink labels survive internal control characters and retain safe Chinese URLs', async () => {
  const field = (target, label) => '<w:fldSimple w:instr="HYPERLINK &quot;' + target + '&quot;">'
    + run(label) + '</w:fldSimple>';
  const body = paragraph(field('https://example.invalid/a&#9;b', '制表符') + run(' ')
    + field('https://example.invalid/a&#10;b', '换行') + run(' ')
    + field('https://example.invalid/a&#127;b', 'DEL') + run(' ')
    + field('https://example.invalid/中文 A', '有效'));
  const data = await xmlPackage(body).generateAsync({ type: 'nodebuffer' });
  assert.equal((await read('字段.docx', data)).markdown, '制表符 换行 DEL [有效](<https://example.invalid/中文%20A>)');
});

test('Markdown and plain text distinguish explicit titles from ordinary first paragraphs', async () => {
  assert.deepEqual(await read('title.md', '# 报道标题\r\n\r\n## 内容\r\n\r\n3. [链接](https://example.invalid)\r\n'),
    { title: '报道标题', markdown: '## 内容\n\n3. [链接](https://example.invalid)\n', omittedImages: 0 });
  assert.deepEqual(await read('title.md', '报道标题\n====\n\n正文'), { title: '报道标题', markdown: '正文', omittedImages: 0 });
  assert.deepEqual(await read('body.md', '## 小节\n\n普通正文'),
    { title: '', markdown: '## 小节\n\n普通正文', omittedImages: 0 });
  assert.deepEqual(await read('body.txt', Buffer.from('\ufeff第一段\r\n\r\n2. 待办', 'utf16le')),
    { title: '', markdown: '第一段\n\n2. 待办', omittedImages: 0 });
});

test('Markdown with a separate title shifts the body outline without rewriting fenced code or links', async () => {
  const fenced = '```md\n# 一级章节\n## 二级章节\n```';
  const source = '# 独立标题\n\n' + fenced + '\n\n一级章节\n====\n\n## 二级章节\n\n'
    + '# 下一章\n\n[报道链接](https://example.invalid/source)\n';
  assert.deepEqual(await read('稿件.md', source), {
    title: '独立标题', omittedImages: 0,
    markdown: fenced + '\n\n## 一级章节\n\n### 二级章节\n\n## 下一章\n\n[报道链接](https://example.invalid/source)\n',
  });
  const imageDraft = await read('含图.md', '# 独立标题\n\n# 一级章节\n\n![照片说明](https://example.invalid/image)\n\n## 二级章节');
  assert.equal(imageDraft.title, '独立标题');
  assert.equal(imageDraft.omittedImages, 1);
  assert.deepEqual(imageDraft.markdown.split(/\n+/), ['## 一级章节', '照片说明', '### 二级章节']);
});

test('plain text separates an explicit title without guessing from a normal first line', async () => {
  assert.deepEqual(await read('有标题.txt', '标题：独立稿名\n\n# 现场安排\n\n## 活动准备\n\n原文 <保留>'), {
    title: '独立稿名', markdown: '## 现场安排\n\n### 活动准备\n\n原文 \\<保留\\>', omittedImages: 0,
  });
  assert.deepEqual(await read('有标题.txt', '# 独立稿名\n\n# 现场安排\n\n正文'), {
    title: '独立稿名', markdown: '## 现场安排\n\n正文', omittedImages: 0,
  });
  assert.deepEqual(await read('不猜标题.txt', '普通首段\n\n# 现场安排'), {
    title: '', markdown: '普通首段\n\n# 现场安排', omittedImages: 0,
  });
});

test('Markdown strips inline, reference and HTML image sources without fetching or losing labels', async () => {
  const input = '# 活动\n\n> 参加人员 ![合照][photo]\n\n3. [安全链接](https://example.invalid/article)\n'
    + '4. ![流程图](data:image/png;base64,secret) 文字\n\n<img src="https://example.invalid/a" alt="附件说明"> 尾段\n\n'
    + '[继续](javascript:alert%281%29)\n\n[photo]: https://example.invalid/photo';
  const result = await read('图文.md', input);
  assert.equal(result.title, '活动');
  assert.equal(result.omittedImages, 3);
  assert.match(result.markdown, /> 参加人员 合照/);
  assert.match(result.markdown, /3\. \[安全链接\]\(<https:\/\/example\.invalid\/article>\)\n4\. 流程图 文字/);
  assert.match(result.markdown, /附件说明 尾段/);
  assert.match(result.markdown, /继续/);
  assert.doesNotMatch(result.markdown, /javascript:|base64|example\.invalid\/(?:a\b|photo)|!\[/);
  assert.deepEqual(await read('entities.md', '[保留文字](javascript&colon;alert%281%29)'), {
    title: '', markdown: '保留文字', omittedImages: 0,
  });
});

test('rejects malformed files, external XML entities and dishonest inflated sizes', async () => {
  await assert.rejects(read('bad.docx', 'not a ZIP'), /Word 文件损坏/);
  await assert.rejects(read('invalid.docx', await xmlPackage('<w:p>').generateAsync({ type: 'nodebuffer' })), /Word 文件损坏/);
  const ambiguousZip = await xmlPackage(paragraph(run('文本'))).generateAsync({
    type: 'nodebuffer', comment: 'PK\u0005\u0006' + '0'.repeat(30),
  });
  await assert.rejects(read('ambiguous.docx', ambiguousZip), /Word 文件损坏/);
  const external = await new JSZip().file('word/document.xml',
    `<!DOCTYPE w:document SYSTEM "https://example.invalid/never.dtd"><w:document xmlns:w="${WORD_NS}"><w:body/></w:document>`)
    .generateAsync({ type: 'nodebuffer' });
  await assert.rejects(read('external.docx', external), /Word 文件损坏/);

  const bomb = await xmlPackage(paragraph(run('a'.repeat(3 * 1024 * 1024))))
    .generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const central = bomb.readUInt32LE(bomb.length - 6);
  bomb.writeUInt32LE(32, central + 24);
  await assert.rejects(read('bomb.docx', bomb), /稿件过大/);
  await assert.rejects(read('big.txt', 'a'.repeat(512 * 1024 + 1)), /稿件过大/);
  await assert.rejects(read('legacy.doc', 'sample'), /请选择/);
});

test('older MaMage Word titles keep their role while other centered first lines stay in the body', async () => {
  const opening = (font, size, text) => new Paragraph({
    alignment: AlignmentType.CENTER, spacing: { after: 120 },
    children: [new TextRun({ text, bold: true, font, size })],
  });
  const pack = first => Packer.toBuffer(new Document({ sections: [{ children: [
    first, new Paragraph({ heading: HeadingLevel.HEADING_1, text: '现场过程' }), new Paragraph('正文。'),
  ] }] }));
  assert.deepEqual(await read('历史导出.docx', await pack(opening('黑体', 44, '校园活动报道'))), {
    title: '校园活动报道', markdown: '## 现场过程\n\n正文。', omittedImages: 0,
  });
  assert.deepEqual(await read('普通首段.docx', await pack(opening('宋体', 30, '居中的普通说明'))), {
    title: '', markdown: '居中的普通说明\n\n# 现场过程\n\n正文。', omittedImages: 0,
  });
});

test('a rectangular Word table with an explicit header preserves its row and column layout', async () => {
  const row = (tableHeader, ...text) => new TableRow({ tableHeader, children: text.map(value =>
    new TableCell({ children: [value instanceof Paragraph ? value : new Paragraph(value)] })) });
  const noteWithImage = new Paragraph({ children: [new TextRun('志愿者'), new ImageRun({
    type: 'png', data: pixel, transformation: { width: 1, height: 1 },
  })] });
  const buffer = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: '活动清单' }),
    new Table({ rows: [row(true, '事项', '负责人'), row(false, '布置 | 检查', '活动组'), row(false, '签到', noteWithImage)] }),
    new Paragraph('工作安排结束。'),
  ] }] }));
  assert.deepEqual(await read('清单.docx', buffer), {
    title: '活动清单', omittedImages: 1,
    markdown: '| 事项 | 负责人 |\n| --- | --- |\n| 布置 \\| 检查 | 活动组 |\n| 签到 | 志愿者 |\n\n工作安排结束。',
  });
});

test('Markdown cleanup for omitted images preserves tables and ordered lists starting at zero', async () => {
  const result = await read('清单.md', '# 活动清单\n\n| 事项 | 负责人 |\n| :--- | ---: |\n'
    + '| `a\\|b` | [活动组](https://example.invalid/team) |\n\n'
    + '0. 准备\n1. 核对\n\n![照片说明](https://example.invalid/image)');
  assert.equal(result.title, '活动清单');
  assert.equal(result.omittedImages, 1);
  assert.match(result.markdown, /\| 事项 \| 负责人 \|\n\| :--- \| ---: \|\n\| `a\\\|b` \| \[活动组\]\(<https:\/\/example\.invalid\/team>\) \|/);
  assert.match(result.markdown, /^0\. 准备\n1\. 核对$/m);
});

test('plain text keeps labels from unsafe links while preserving safe links and literal image text', async () => {
  const result = await read('本地.txt', '标题：资料说明\n\n[不安全链接](javascript&colon;alert%281%29)\n\n'
    + '[安全链接](https://example.invalid/article)\n\n![示例](https://example.invalid/image)');
  assert.equal(result.title, '资料说明');
  assert.equal(result.omittedImages, 0);
  assert.match(result.markdown, /不安全链接/);
  assert.doesNotMatch(result.markdown, /javascript|data:/i);
  assert.match(result.markdown, /\[安全链接\]\(<https:\/\/example\.invalid\/article>\)/);
  assert.match(result.markdown, /\\!\\\[示例\\\]\(https:\/\/example\.invalid\/image\)/);
});

test('unreadable local files report an actionable error and oversized files are rejected before reading', async () => {
  const errors = await page.evaluate(async () => {
    const read = async file => {
      try { await manuscriptReader.readManuscript(file); }
      catch (error) { return error.message; }
    };
    let reads = 0;
    const arrayBuffer = async () => { reads++; throw new DOMException('The local file could not be read', 'NotReadableError'); };
    const unavailable = await read({ name: '本地.docx', size: 12, arrayBuffer });
    const oversized = await read({ name: '太大.docx', size: 24 * 1024 * 1024 + 1, arrayBuffer });
    return { unavailable, oversized, reads };
  });
  assert.match(errors.unavailable, /无法读取.*重新选择/);
  assert.match(errors.oversized, /稿件过大/);
  assert.equal(errors.reads, 1);
});

async function readEmbedded(input, matches = []) {
  return page.evaluate(async ({ bytes, matches }) => {
    const file = new File([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))], 'office.docx');
    const original = await manuscriptReader.readManuscript(file);
    const result = await manuscriptReader.readManuscript(file, { extractImages: true });
    const applied = manuscriptReader.applyManuscriptImageMatches(result, new Map(matches));
    const images = await Promise.all(result.images.map(async ({ number, blob, altText, nearbyText, rotation }) => ({
      number, type: blob.type, bytes: Array.from(new Uint8Array(await blob.arrayBuffer())), altText, nearbyText, ...(rotation && { rotation }),
    })));
    return { original, markdown: result.markdown, omittedImages: result.omittedImages, images, applied };
  }, { bytes: Buffer.from(input).toString('base64'), matches });
}

test('Word drawings remain opt-in local files, and confirmed IDs replace their original placements', async () => {
  const sharp = createRequire(path.resolve(__dirname, '../../server/package.json'))('sharp');
  const jpeg = await sharp(pixel).jpeg().toBuffer();
  const drawing = (type, data, description, rotation) => new ImageRun({
    type, data, transformation: { width: 40, height: 24, rotation },
    altText: { title: '图片标题', description, name: description },
  });
  const doc = await Packer.toBuffer(new Document({ sections: [{ children: [
    new Paragraph({ heading: HeadingLevel.TITLE, text: '独立标题' }),
    new Paragraph({ children: [new TextRun('图前'), drawing('png', pixel, '绿色展位'), new TextRun('图后')] }),
    new Paragraph({ children: [drawing('jpg', jpeg, '讲台'), drawing('png', pixel, '展位重用', 90)] }),
    new Paragraph({ style: 'Caption', text: '图二、图三：独立图题。' }),
    new Paragraph({ heading: HeadingLevel.HEADING_1, text: '下一节' }),
    new Paragraph({ children: [new TextRun('第一行'), new TextRun({ break: 1, text: '第二行 ' }),
      new ExternalHyperlink({ link: 'https://links.invalid/a?x=1&y=2', children: [new TextRun('会场安排')] })] }),
  ] }] }));
  const outcome = await readEmbedded(doc, [[1, 501], [3, '501'], [2, 'https://example.invalid/photo'], [undefined, 999]]);
  const unchanged = '图前图后\n\n图二、图三：独立图题。\n\n## 下一节\n\n第一行  \n第二行 [会场安排](<https://links.invalid/a?x=1&y=2>)';
  assert.deepEqual(outcome.original, { title: '独立标题', markdown: unchanged, omittedImages: 3 });
  assert.equal(outcome.markdown, unchanged);
  assert.equal(outcome.omittedImages, 3);
  assert.deepEqual(outcome.images.map(({ bytes, ...image }) => ({ ...image, bytes: Buffer.from(bytes) })), [
    { number: 1, type: 'image/png', bytes: pixel, altText: '绿色展位', nearbyText: '图前图后' },
    { number: 2, type: 'image/jpeg', bytes: jpeg, altText: '讲台', nearbyText: '图二、图三：独立图题。' },
    { number: 3, type: 'image/png', bytes: pixel, altText: '展位重用', nearbyText: '图二、图三：独立图题。', rotation: 90 },
  ]);
  assert.deepEqual(outcome.applied, { title: '独立标题', omittedImages: 1,
    markdown: '图前\n\n![绿色展位](PHOTO:501)\n\n图后\n\n![展位重用](PHOTO:501)\n\n' + unchanged.slice('图前图后\n\n'.length) });
  assert.deepEqual((await readEmbedded(doc)).applied, outcome.original);
});

const drawingNS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const packageRelNS = 'http://schemas.openxmlformats.org/package/2006/relationships';

function relationship(id, target, { mode = '', type = 'image' } = {}) {
  return `<Relationship Id="${id}" Type="${REL_NS}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`;
}
const embed = (id, attribute = 'embed') => `<w:r><w:drawing><a:blip xmlns:a="${drawingNS}" r:${attribute}="${id}"/></w:drawing></w:r>`;

function imagePackage(body, relations = []) {
  return xmlPackage(body).file('word/_rels/document.xml.rels',
    `<Relationships xmlns="${packageRelNS}">${relations.join('')}</Relationships>`);
}

test('a merge continuation with edited content stays visible and reports the degraded layout', async () => {
  const cell = (content, merge = '') => '<w:tc>' + (merge ? '<w:tcPr><w:vMerge w:val="' + merge + '"/></w:tcPr>' : '')
    + content + '</w:tc>';
  const row = (...cells) => '<w:tr>' + cells.join('') + '</w:tr>';
  const insideLink = '<w:hyperlink r:id="ref">' + run('原始出处') + '</w:hyperlink>';
  const body = paragraph(run('表前') + embed('image')) + '<w:tbl>'
    + row(cell(paragraph(run('合并起始')), 'restart'), cell(paragraph(run('第一行右栏'))))
    + row(cell(paragraph(run('继续格编辑') + insideLink + embed('image')), 'continue'), cell(paragraph(run('第二行右栏'))))
    + '</w:tbl>' + paragraph(run('表后') + embed('image'));
  const zip = imagePackage(body, [
    relationship('image', 'media/pixel.png'),
    relationship('ref', 'https://example.invalid/report?ref=a&amp;v=2', { type: 'hyperlink', mode: 'External' }),
  ]).file('word/media/pixel.png', pixel);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const result = await readEmbedded(bytes, [[3, 703], [2, 702], [1, 701]]);
  assert.equal(result.original.tableLayoutWarnings, 1);
  assert.equal((await readEmbedded(bytes)).applied.tableLayoutWarnings, 1);
  assert.equal(result.applied.tableLayoutWarnings, 1);
  assert.deepEqual(result.images.map(image => image.number), [1, 2, 3]);
  assert.equal(result.applied.omittedImages, 0);
  assert.doesNotMatch(result.applied.markdown, /rowspan/);
  assert.match(result.applied.markdown,
    /表前.*PHOTO:701.*合并起始.*第一行右栏.*继续格编辑\[原始出处\]\(<https:\/\/example\.invalid\/report\?ref=a&v=2>\).*PHOTO:702.*第二行右栏.*表后.*PHOTO:703/s);
});

test('ignores external and ambiguous relationships, unsupported image parts and mislabeled bytes', async () => {
  const zip = imagePackage(paragraph(['external', 'link', 'traversal', 'duplicate', 'svg', 'spoof', 'ok'].map((id, i) =>
    embed(id, i === 1 ? 'link' : 'embed')).join('')), [
    relationship('external', 'https://image.invalid/remote.png', { mode: 'External' }),
    relationship('link', 'media/real.png'),
    relationship('traversal', 'media/%2e%2e/document.xml'),
    relationship('duplicate', 'media/real.png'),
    relationship('duplicate', 'media/real.png', { mode: 'External' }),
    relationship('svg', 'media/vector.svg'),
    relationship('spoof', 'media/fake.png'),
    relationship('ok', '/word/media/real.png', { mode: 'Internal' }),
  ]).file('word/media/real.png', pixel).file('word/media/vector.svg', '<svg/>').file('word/media/fake.png', '<svg/>');
  const result = await readEmbedded(await zip.generateAsync({ type: 'nodebuffer' }),
    [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7]]);
  assert.deepEqual(result.images.map(({ number, type }) => [number, type]), [[7, 'image/png']]);
  assert.equal(result.omittedImages, 7);
  assert.deepEqual(result.applied, { title: '', markdown: '![](PHOTO:7)', omittedImages: 6 });
});

test('rejects raw or decoded controls in Word image paths while allowing encoded Chinese names', async () => {
  const zip = imagePackage(paragraph(['raw', 'nul', 'newline', 'valid'].map(id => embed(id)).join('')), [
    relationship('raw', 'media/raw&#9;name.png'),
    relationship('nul', 'media/control%00name.png'),
    relationship('newline', 'media/line%0Aname.png'),
    relationship('valid', 'media/' + encodeURIComponent('展位.png')),
  ]).file('word/media/raw\tname.png', pixel).file('word/media/control\0name.png', pixel)
    .file('word/media/line\nname.png', pixel).file('word/media/展位.png', pixel);
  const result = await readEmbedded(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.deepEqual(result.images.map(({ number }) => number), [4]);
});

test('enforces image count, entry bytes and pixel limits while keeping Word text usable', async () => {
  const body = paragraph(run('安全正文')) + paragraph(embed('large') + embed('hugePixels') + embed('dishonest') + embed('ok').repeat(32));
  const overPixels = Buffer.from(pixel);
  overPixels.writeUInt32BE(30_000, 16);
  overPixels.writeUInt32BE(30_000, 20);
  const buffer = await imagePackage(body, [
    relationship('large', 'media/large.png'), relationship('hugePixels', 'media/pixels.png'),
    relationship('dishonest', 'media/dishonest.png'), relationship('ok', 'media/ok.png'),
  ]).file('word/media/large.png', Buffer.concat([pixel, Buffer.alloc(8 * 1024 * 1024)]))
    .file('word/media/pixels.png', overPixels)
    .file('word/media/dishonest.png', Buffer.concat([pixel, Buffer.alloc(64 * 1024)]))
    .file('word/media/ok.png', pixel)
    .generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  let central = buffer.readUInt32LE(buffer.length - 6);
  while (buffer.readUInt32LE(central) === 0x02014b50) {
    const length = buffer.readUInt16LE(central + 28);
    if (buffer.toString('utf8', central + 46, central + 46 + length) === 'word/media/dishonest.png') {
      buffer.writeUInt32LE(pixel.length, central + 24);
      break;
    }
    central += 46 + length + buffer.readUInt16LE(central + 30) + buffer.readUInt16LE(central + 32);
  }
  const result = await readEmbedded(buffer, [[1, 1], [2, 2], [3, 3], [4, 4], [31, 31]]);
  assert.deepEqual(result.original, { title: '', markdown: '安全正文', omittedImages: 35 });
  assert.deepEqual(result.images.map(image => image.number), Array.from({ length: 27 }, (_, i) => i + 4));
  assert.deepEqual(result.applied, { title: '', markdown: '安全正文\n\n![](PHOTO:4)', omittedImages: 34 });
});

test('supports VML fallbacks and Strict OOXML while retaining title and table positions', async () => {
  const strictWord = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
  const strictRel = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
  const strictDrawing = 'http://purl.oclc.org/ooxml/drawingml/main';
  const alternate = '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
    + '<mc:Fallback><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" alt="旧版说明">'
    + '<v:imagedata r:id="old"/></v:shape></w:pict></mc:Fallback></mc:AlternateContent>';
  const grid = '<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>' + paragraph(run('展位')) + '</w:tc></w:tr>'
    + '<w:tr><w:tc>' + paragraph(run('图位') + '<a:blip xmlns:a="' + strictDrawing + '" r:embed="cell"/>') + '</w:tc></w:tr></w:tbl>';
  const body = paragraph('<w:pPr><w:pStyle w:val="Title"/></w:pPr>' + run('馆内导览') + alternate) + grid;
  const xml = `<w:document xmlns:w="${strictWord}" xmlns:r="${strictRel}"><w:body>${body}</w:body></w:document>`;
  const relations = ['old', 'cell'].map(id => relationship(id, 'media/Photo%20One.png').replace(REL_NS, strictRel));
  const zip = new JSZip().file('word/document.xml', xml)
    .file('word/_rels/document.xml.rels', `<Relationships xmlns="${packageRelNS}">${relations.join('')}</Relationships>`)
    .file('word/media/Photo One.png', pixel);
  const result = await readEmbedded(await zip.generateAsync({ type: 'nodebuffer' }), [[1, 41], [2, 42]]);
  assert.deepEqual(result.images.map(({ number, altText }) => [number, altText]), [[1, '旧版说明'], [2, '']]);
  assert.deepEqual(result.applied, { title: '馆内导览', omittedImages: 0,
    markdown: '![旧版说明](PHOTO:41)\n\n| 展位 |\n| --- |\n| 图位![](PHOTO:42) |' });
});

test('counts distinct expanded bytes against the combined media limit and reuses repeated assets', async () => {
  // A real PNG with a large, compressible tEXt chunk keeps the DOCX small while exercising the expanded limit.
  const text = Buffer.alloc(7 * 1024 * 1024, 0x20);
  text.write('Comment\0');
  const block = Buffer.alloc(text.length + 12);
  block.writeUInt32BE(text.length);
  block.write('tEXt', 4);
  text.copy(block, 8);
  block.writeUInt32BE(require('node:zlib').crc32(block.subarray(4, -4)), block.length - 4);
  const bigPNG = Buffer.concat([pixel.subarray(0, -12), block, pixel.subarray(-12)]);
  const ids = ['one', 'two', 'three', 'four'];
  const zip = imagePackage(paragraph([...ids, 'one'].map(id => embed(id)).join('')),
    ids.map(id => relationship(id, 'media/' + id + '.png')));
  for (const id of ids) zip.file('word/media/' + id + '.png', bigPNG);
  const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const result = await page.evaluate(async encoded => {
    const file = new File([Uint8Array.from(atob(encoded), character => character.charCodeAt(0))], 'budget.docx');
    const { images } = await manuscriptReader.readManuscript(file, { extractImages: true });
    return { selected: images.map(({ number, blob }) => [number, blob.size]), reused: images[0]?.blob === images.at(-1)?.blob };
  }, data.toString('base64'));
  assert.deepEqual(result, { selected: [1, 2, 3, 5].map(number => [number, bigPNG.length]), reused: true });
});

test('the extraction option is inert for Markdown and plain text', async () => {
  const results = await page.evaluate(async () => Promise.all(['manuscript.md', 'manuscript.txt'].map(async name => {
    const value = await manuscriptReader.readManuscript(new File(['正文'], name), { extractImages: true });
    return manuscriptReader.applyManuscriptImageMatches(value, new Map([[1, 101]]));
  })));
  assert.deepEqual(results, Array.from({ length: 2 }, () => ({ title: '', markdown: '正文', omittedImages: 0 })));
});
