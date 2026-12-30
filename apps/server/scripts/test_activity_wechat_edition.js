const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWechatEdition } = require('../lib/activity_wechat_edition');
const { hash } = require('../lib/wechat_monitor_content');
const { validateBlocks, forReader } = require('../lib/activity_article_content');

const article = {
  url: 'https://mp.weixin.qq.com/s?__biz=TEST_ACCOUNT&mid=101&idx=1&sn=example',
  title: '校园实践活动回顾',
  publishedAt: '2024-04-02',
};
const publisher = '测试校报';
const intro = '同学们在实践基地分组开展观测，记录各组数据，并在现场交流了实践心得。';
const text = '<p style="line-height:1.8">' + intro + '</p>';
const photo = i => 'https://mmbiz.qpic.cn/mmbiz_jpg/fixture-' + i + '/640?wx_fmt=jpeg';
const img = src => '<img data-src="' + src + '" data-w="1080" data-ratio="0.666667">';
const page = (body = text + img(photo(1))) => '<h1 id="activity-name">' + article.title + '</h1>' +
  '<a id="js_name">' + publisher + '</a><span id="publish_time">2024年4月2日</span>' +
  '<div id="js_content">' + body + '</div>';
const images = edition => edition.blocks.filter(b => b.type === 'image').map(b => b.url);
const parse = body => parseWechatEdition(article, page(body));
const range = n => Array.from({ length: n }, (_, i) => i + 1);

test('已审批的补图重试只读一次原文，装饰图不能遮挡同版正文，异版和非法正文图仍拒绝', async () => {
  const { Readable } = require('node:stream');
  const { createArchiveCapture, loadArchiveRetry } = require('../lib/activity_article_images');
  const url = 'https://mp.weixin.qq.com/s/fixture';
  const ornament = '<img data-src="https://mmecoa.qpic.cn/sz_mmecoa_png/ornament/640" width="24" height="32">';
  const html = page(text + ornament + img(photo(1)) + img(photo(2)) + img(photo(1)));
  const edition = parseWechatEdition({ ...article, url }, html);
  const scope = '10:20', reports = new Map([[url, edition]]);
  async function check(source, { date = article.publishedAt, catalog = reports, partial = 0, blocks = edition.blocks, finalUrl = url } = {}) {
    let queries = 0, reads = 0;
    const downloads = [];
    const db = { async query(sql) {
      assert.match(sql, /^SELECT/);
      queries++;
      return sql.includes('a.channel') ? [[{ id: 1, eventId: 2, url, title: article.title, publishedAt: date }]]
        : [[{ id: 1, blocks, partial, imageKeys: [hash(photo(1))] }]];
    } };
    const copy = await loadArchiveRetry(db, { scope, reports: catalog }, 2, 1);
    assert.equal(queries, 2);
    const capture = createArchiveCapture({
      open: async (target, options) => {
        reads++;
        assert.equal(target, url);
        options.validateUrl(new URL(target));
        return { url: finalUrl, response: Object.assign(Readable.from([Buffer.from(source)]), { statusCode: 200 }) };
      },
      download: async address => { downloads.push(address); throw Error('offline'); },
    });
    const result = await capture(null, scope, { ...copy, eventId: 2, approvalId: 3 });
    assert.equal(reads, partial ? 0 : 1);
    return { downloads, result };
  }
  const good = await check(html);
  assert.deepEqual(good.downloads, [photo(2)]);
  assert.equal(good.result.saved, 1);
  for (const source of [html.replace(publisher, '另一校报'), html.replace('4月2日', '4月3日'),
    html.replace('24" height="32', '1080" height="720'), html.replace(intro, intro + '改文'),
    html.replace(photo(2), photo(3)), '<title>安全验证</title>' + html]) {
    assert.deepEqual((await check(source)).downloads, []);
  }
  for (const options of [{ catalog: new Map() }, { date: null }, { date: '2024-04-03' },
    { partial: 1 }, { finalUrl: url + '-other' }, { blocks: [{ type: 'paragraph', text: '独立校订' }, ...edition.blocks.slice(1)] }]) {
    assert.deepEqual((await check(html, options)).downloads, []);
  }
});

test('同步核对长链接账号、标题和北京时间，输出经原有阅读器校验的有序图文', () => {
  const stamp = Date.parse('2024-04-01T16:01:00Z') / 1000;
  const html = page(text + img(photo(1)) + '<p>现场记录</p>').replace('2024年4月2日', '') +
    '<script>var biz="TEST_ACCOUNT"; var ct="' + stamp + '";</script>';
  const edition = parseWechatEdition(article, html);
  const { layout, ...rest } = edition;
  assert.deepEqual(rest, { ...article, publisher, blocks: [
    { type: 'paragraph', text: intro },
    { type: 'image', url: photo(1), width: 1080, height: 720 },
    { type: 'caption', text: '现场记录' },
  ] });
  assert.deepEqual(validateBlocks(edition.blocks), edition.blocks);
  assert.match(layout, /data-article-image=/);
  assert.throws(() => parseWechatEdition(article, html.replace('TEST_ACCOUNT', 'OTHER')), { code: 'ACCOUNT_MISMATCH' });
  assert.throws(() => parseWechatEdition({ ...article, title: '另一场活动' }, html), { code: 'REPORT_TITLE_CHANGED' });
  assert.throws(() => parseWechatEdition({ ...article, publishedAt: '2024-04-01' }, html), { code: 'REPORT_DATE_CHANGED' });
  assert.throws(() => parseWechatEdition(article, page().replace('2024年4月2日', '')), { code: 'PUBLICATION_DATE_UNKNOWN' });
  const conflict = page() + '<script>var ct="' + (stamp - 86400) + '";</script>';
  assert.throws(() => parseWechatEdition({ ...article, publishedAt: null }, conflict), { code: 'REPORT_DATE_CHANGED' });
});

test('短链接要求可核对的公开公众号名，缺失日期仅采用原文证据', () => {
  const short = { ...article, url: 'https://mp.weixin.qq.com/s/fixture', publishedAt: null };
  const html = page().replace('<a id="js_name">' + publisher + '</a>', '<meta name="author" content="' + publisher + '">');
  const edition = parseWechatEdition(short, html);
  assert.equal(edition.publisher, publisher);
  assert.equal(edition.publishedAt, article.publishedAt);
  assert.throws(() => parseWechatEdition(short, html.replace(publisher, '')), { code: 'ACCOUNT_MISMATCH' });
  assert.throws(() => parseWechatEdition(article, html.replace(publisher, '')), { code: 'ACCOUNT_MISMATCH' });
});

test('验证页即使含有正文容器也立即停止，不用摘要、脚本、隐藏内容或标题补齐正文', () => {
  for (const html of ['<h1>环境异常，请完成验证</h1>', '<title>安全验证</title>' + page(),
    '<p>完成验证后继续访问</p><div id="js_content"></div>',
    page('<p>当前环境异常，请完成验证后继续访问</p>' + img(photo(1)))]) {
    assert.throws(() => parseWechatEdition(article, html), { code: 'SOURCE_VERIFICATION_REQUIRED' });
  }
  const challenge = 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha';
  assert.throws(() => parseWechatEdition({ ...article, url: challenge }, page()), { code: 'SOURCE_VERIFICATION_REQUIRED' });
  for (const body of ['', '<script>' + intro + '</script>', '<p hidden>' + intro + '</p>',
    '<p style="display : NONE">' + intro + '</p>', '<p>很短</p>']) {
    const html = page('<h2>' + article.title + '</h2>' + body + img(photo(1)));
    assert.throws(() => parseWechatEdition({ ...article, summary: intro }, html), { code: 'ARTICLE_TEXT_INSUFFICIENT' });
  }
  assert.throws(() => parse(text), { code: 'ARTICLE_IMAGES_MISSING' });
});

test('清除无效的章节标题背景仍保留标题，带图注的懒加载照片不会被当作装饰', () => {
  const heading = '<section style="background-size:cover" data-lazy-bgimg="https://mmecoa.qpic.cn/mmecoa_png/fixture/640">现场环节</section>';
  const gallery = range(35).map(i => '<section data-lazy-bgimg="' + photo(i) + '">图注 ' + i + '</section>').join('');
  const edition = parse(text + heading + gallery);
  assert.equal(edition.blocks[1].text, '现场环节');
  assert.deepEqual(images(edition), range(35).map(photo));
  assert.match(edition.layout, /现场环节/);
  assert.doesNotMatch(edition.layout, /mmecoa|https?:|url\(/i);
});

test('无效装饰与非法背景不遮挡正文。保留懒加载 SVG 轮播的每个位置和安全排版', () => {
  const invalid = 'https://mmecoa.qpic.cn/sz_mmecoa_png/ornament/640';
  const frame = i => '<foreignObject width="1080" height="720"><svg viewBox="0 0 1080 720" ' +
    'style="background-image:url(' + invalid + ');background-size:cover" data-lazy-bgimg="' + photo(i) + '"></svg></foreignObject>';
  const body = '<section style="background-image:url(https://invalid.example/bg.png)" data-lazy-bgimg="' + invalid + '">' +
    '<img data-src="' + invalid + '" width="24" height="32">' + text + '<svg><g>' + [1, 2, 1].map(frame).join('') +
    '<animateTransform attributeName="transform" type="translate" dur="5s" values="0 0;1080 0"/></g></svg>' +
    '<section data-lazy-bgimg="' + photo(3) + '"></section>' +
    '<svg style="background-image:url(' + photo(4) + ')"></svg><p>记录结束</p></section>';
  const edition = parse(body);
  assert.deepEqual(images(edition), [1, 2, 1, 3, 4].map(photo));
  assert.match(edition.layout, /<animateTransform/);
  assert.deepEqual([...edition.layout.matchAll(/data-article-bg="(\w+)"/g)].map(m => m[1]), images(edition).map(hash));
  assert.doesNotMatch(edition.layout, /url\(|https?:|wx-img|data-lazy|href/i);
  assert.equal(edition.blocks.at(-1).text, '记录结束');
});

test('被挡的正文图、丢失的 SVG 正文图或未完整读取的正文均不能冒充完整图文', () => {
  const bad = 'https://mmbiz.qpic.cn.example.org/photo.jpg';
  for (const body of [img(bad), img('https://mmecoa.qpic.cn/sz_mmecoa_png/full/640'),
    img('https://mmbiz.qpic.cn/fixture.svg'), '<svg><image href="' + bad + '"/></svg>',
    '<svg viewBox="0 0 1080 720" data-lazy-bgimg="' + bad + '"></svg>',
    '<section>'.repeat(105) + '<p>后面的段落</p>' + '</section>'.repeat(105)]) {
    assert.throws(() => parse(text + img(photo(1)) + body), { code: 'ARTICLE_CONTENT_INCOMPLETE' });
  }
  assert.throws(() => parse(text + '<img src="' + photo(1) + '" width="1" height="1">'), { code: 'ARTICLE_IMAGES_MISSING' });
});

test('装饰超过原始 60 图上限时优先保留正文照片、章节背景和重复帧，按独立地址计费', () => {
  const grid = '<section style="display:grid">' + range(12).map(i =>
    '<section style="grid-column-start:1;grid-row-start:1">' + img('https://mmbiz.qpic.cn/mmbiz_png/layer-' + i + '/640') + '</section>').join('') + '</section>';
  const ornaments = range(65).map(i => '<img data-w="120" data-ratio="1" data-src="https://mmbiz.qpic.cn/mmbiz_gif/deco-' + i + '/640">').join('');
  const chapter = '<section data-lazy-bgimg="https://mmbiz.qpic.cn/mmbiz_png/header/640">分组活动</section>';
  const photos = range(31).map(photo);
  const body = grid + ornaments + text + chapter + photos.map(img).join('') + chapter + img(photo(1)) +
    '<p>排版：编辑部 审核：校报</p>' + img('https://mmbiz.qpic.cn/mmbiz_png/footer/640');
  const edition = parse(body);
  const header = 'https://mmbiz.qpic.cn/mmbiz_png/header/640';
  assert.deepEqual(images(edition), [header, ...photos, header, photos[0]]);
  assert.equal(new Set(images(edition)).size, 32);
  assert.match(edition.layout, /data-article-bg=/);
  assert.deepEqual(parse(body), edition);
});

test('普通网格首格的 PNG 照片和预算内的有效动图保持原位', () => {
  const png = 'https://mmbiz.qpic.cn/mmbiz_png/report/640';
  const gif = 'https://mmecoa.qpic.cn/sz_mmecoa_gif/fixture/640?wx_fmt=gif';
  const grid = '<section style="display:grid"><section style="grid-column-start:1;grid-row-start:1">' + img(png) +
    '</section><section style="grid-column-start:2;grid-row-start:1">' + img(photo(1)) + '</section></section>';
  assert.deepEqual(images(parse(text + grid + img(gif))), [png, photo(1), gif]);
  const photos = range(34).map(photo);
  const edition = parse(text + grid + photos.slice(1).map(img).join('') + img(gif));
  assert.deepEqual(images(edition), [png, ...photos]);
});

test('超过缓存预算的真实图集仍保留正文，阅读器按缺图标记部分缓存', () => {
  for (const count of [32, 43, 60, 70]) {
    const frames = range(count).map(i => '<svg viewBox="0 0 900 600" data-lazy-bgimg="' + photo(i) + '"></svg>');
    const edition = parse(text + frames.join('') + frames[0] + '<p>全文结束</p>');
    const urls = images(edition);
    assert.equal(new Set(urls).size, Math.min(count, 60));
    assert.equal(urls.at(-1), photo(1));
    assert.deepEqual(urls.slice(0, -1), range(count).map(photo).filter(url => urls.includes(url)));
    assert.equal(edition.blocks.at(-1).text, '全文结束');
    const reader = forReader({ ...edition, imageKeys: [...new Set(urls)].slice(0, 32).map(hash) });
    assert.deepEqual(reader.images, { saved: 32, missing: Math.min(count, 60) - 32 });
    assert.equal(!!reader.partial, count > 32);
  }
});
