const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { hash } = require('../lib/wechat_monitor_content');
const { createMatcher } = require('../lib/activity_article_photos');
const { encodeArchiveImage } = require('../lib/activity_article_images');
const { extractFullArticleFromHtml } = require('../lib/wechat_article_import');
const { assetUrl } = require('../lib/activity_web_source');
const { fetchReportBlocks, fetchWebContent, wechatContent, forReader, validateBlocks } = require('../lib/activity_article_content');

const title = '海岚大学开展海洋观测实践活动';
const url = 'https://news.example.org/events/1';
const intro = '近日，海岚大学师生来到海洋观测站开展实践活动，了解浮标在海洋观测中的作用。师生现场演示设备操作，记录了不同海域的温度和盐度变化。';
const response = (html, type = 'text/html') => {
  const stream = Readable.from([Buffer.from(html)]);
  stream.statusCode = 200;
  stream.headers = { 'content-type': type };
  return { url, response: stream };
};

test('阅读单段合集时按连续编号和日期恢复分节，保留每个字及原有排版', () => {
  const text = '系列赛收官！01 台球赛2026年10月16日举行。（个人奖项）02 “启程杯”羽毛球赛2026年11月7日举行。';
  const blocks = [{ type: 'paragraph', text }];
  const result = forReader({ blocks, partial: true });
  assert.deepEqual(result.blocks.filter(b => b.type === 'heading').map(b => b.text), ['01 台球赛', '02 “启程杯”羽毛球赛']);
  assert.equal(result.blocks.map(b => b.text).join(''), text);
  assert.equal(result.partial, true);
  assert.deepEqual(forReader({ blocks }).blocks, blocks);
  assert.deepEqual(forReader({ blocks, partial: true, layout: '<p>排版</p>' }).blocks, blocks);
  for (const other of [text.replace('02 ', '03 '), text.replace('11月7日', '秋季'), text.replace('01 ', '11 ')]) {
    const single = [{ type: 'paragraph', text: other }];
    assert.deepEqual(forReader({ blocks: single, partial: true }).blocks, single);
  }
});

test('a publisher article preserves the sequence of text, lazy images and captions, without executable markup', async () => {
  const html = '<article><h1>' + title + '</h1><p>' + intro + '</p><figure>' +
    '<picture><source srcset="/small.jpg 320w, /big.jpg 1280w"><img alt="波浪浮标"></picture>' +
    '<figcaption>现场示范</figcaption></figure><script>hidden</script><img src="https://127.0.0.1/p.png">' +
    '<p>在观测站，师生们还了解了浮标的校准方法。</p><img data-original="../end.jpg"></article>';
  const content = await fetchWebContent({ title, url }, async (target, options) => {
    assert.equal(target, url);
    assert.throws(() => options.validateUrl(new URL('https://unrelated.example.org/1')));
    return response(html);
  });
  assert.equal(content.partial, true);
  assert.deepEqual(content.blocks.map(b => b.type), ['paragraph', 'image', 'caption', 'paragraph', 'image']);
  assert.equal(content.blocks[1].url, 'https://news.example.org/big.jpg');
  assert.equal(content.blocks.at(-1).url, 'https://news.example.org/end.jpg');
  const data = forReader(content);
  assert.equal(data.blocks[1].alt, '波浪浮标');
  assert.doesNotMatch(JSON.stringify(data), /hidden|http|127\.0/);
  await assert.rejects(fetchWebContent({ title: '不相关的标题', url }, async () => response(html)));
  await assert.rejects(fetchWebContent({ title, url }, async () => response(html, 'application/pdf')));
  await assert.rejects(fetchWebContent({ title, url: 'https://10.1.1.1/post' }, () => assert.fail('unexpected fetch')), /NOT_PUBLIC/);
  for (const src of ['//localhost/path', 'data:image/jpeg;base64,NA', 'opaque'.repeat(12), '//external.example.org/download?id=123',
    'https://bad.example.org/1.jpg?access_token=secret']) assert.throws(() => assetUrl(src, url));
});

test('ordinary web and WeChat verification still require the supplied title', async () => {
  const web = '<article><h1>' + title + '</h1><p>' + intro + '</p></article>';
  const wechat = '<h1 id="activity-name">' + title + '</h1><div id="js_content"><p>' + intro + '</p></div>';
  const link = 'https://mp.weixin.qq.com/s/fixture';
  for (const empty of ['', '  ', undefined]) {
    await assert.rejects(fetchWebContent({ title: empty, url }, async () => response(web)), /NO_VERIFIED_ARTICLE/);
    await assert.rejects(fetchWebContent({ title: empty, url: link }, async () => ({ ...response(wechat), url: link })), /NO_VERIFIED_ARTICLE/);
    assert.equal(wechatContent({ title: empty }, wechat), null);
  }
});

test('unusable lazy candidates do not hide the next verified image or reorder surrounding material', async () => {
  const page = '<article><h1>' + title + '</h1><p>' + intro + '</p><figure><picture>' +
    '<source srcset="data:image/gif;base64,AA== 3200w">' +
    '<source data-srcset="/preview.png 320w, /long.png 1280w">' +
    '<img data-original="https://127.0.0.1/bad.png" data-src="/placeholder.gif" alt="长图" width="800" height="6400">' +
    '</picture><figcaption>观测报告长图</figcaption></figure><p>长图之后还有一段正文。</p>' +
    '<img data-src="data:image/gif;base64,AA==" srcset="data:image/gif;base64,AA== 9999w, /second.png 600w">' +
    '<img width="1" height="1" data-src="/pixel.png"></article>';
  const content = await fetchWebContent({ title, url }, async () => response(page));
  assert.equal(content.partial, false);
  assert.deepEqual(content.blocks.map(b => b.text || b.url), [
    intro, 'https://news.example.org/long.png', '观测报告长图', '长图之后还有一段正文。', 'https://news.example.org/second.png',
  ]);
  assert.deepEqual(forReader(content).blocks[1], {
    type: 'image', key: hash('https://news.example.org/long.png'), alt: '长图', width: 800, height: 6400,
  });
  const invalid = await fetchWebContent({ title, url }, async () => response(page.replace('/second.png', 'https://127.0.0.1/fail.png')));
  assert.equal(invalid.partial, true);
  assert.equal(invalid.blocks.filter(b => b.type === 'image').length, 1);
});

test('WeChat inline GIFs retain their original placement without admitting arbitrary CDN paths', () => {
  const gif = 'https://mmecoa.qpic.cn/sz_mmecoa_gif/post/640?wx_fmt=gif';
  const article = src => wechatContent({ title, blocks: [
    '<p>活动背景</p><p><img data-src="' + src + '"></p><p>活动现场</p>',
  ] });
  const content = article(gif);
  assert.equal(content.partial, false);
  assert.equal(content.blocks[1].url, gif);
  assert.equal(assetUrl(gif, url), gif);
  for (const bad of [gif.replace('qpic.cn', 'qpic.cn.example.org'),
    gif.replace('mmecoa.', 'other.'), gif.replace('sz_mmecoa_gif/', 'other/')]) {
    assert.equal(article(bad).partial, true);
    assert.throws(() => assetUrl(bad, url));
  }
});

test('legacy WeChat blocks and opaque trusted report placeholders use only their own approved image sources', async () => {
  const article = wechatContent({ title, blocks: ['<h1>' + title + '</h1>', '<blockquote>原话</blockquote>',
    '<p><img data-src="https://mmbiz.qpic.cn/abc/640"></p><ol><li>活动一</li></ol>'] });
  assert.deepEqual(article.blocks.map(b => b.type), ['quote', 'image', 'list']);
  const report = { title, url: 'https://www.sohu.com/a/123_456',
    illustrationUrls: ['https://q2.itc.cn/q_70/images03/20260715/0123456789abcdef0123456789abcdef.jpeg'] };
  const page = img => response('<h1>' + title + '</h1><article id="mp-editor"><p>' + intro + '</p>' + img +
    '<p>图注</p><p>活动结束。</p></article>');
  const blocks = await fetchReportBlocks(report, async () => page('<img src="opaque">'));
  assert.equal(blocks[1].url, report.illustrationUrls[0]);
  assert.equal(blocks[2].type, 'caption');
  await assert.rejects(fetchReportBlocks(report, async () => page('<img src="https://unknown.example.org/image.jpg">')));
  await assert.rejects(fetchReportBlocks(report, async () => page('')));
});

test('the editor reverse import retains WeChat typography and carousel order without remote resources', () => {
  const image = 'https://mmbiz.qpic.cn/news/640?wx_fmt=jpeg';
  const frame = '<svg viewBox="0 0 640 480"><g><foreignObject width="640" height="480">' +
    '<svg style="background-size:cover;background-image:url(' + image + ')"></svg></foreignObject>' +
    '<animateTransform attributeName="transform" type="translate" dur="8s" values="0 0;640 0"></animateTransform></g></svg>';
  const html = '<h1 id="activity-name">' + title + '</h1><div id="js_content">' +
    '<p style="color:#336699;line-height:1.75" onclick="bad()">报道开头</p>' +
    '<img src="data:image/gif;base64,blank" data-src="' + image + '">' +
    '<p><a href="https://example.org">与会代表交流</a></p>' + frame +
    '<p style="font-size:15px;position:fixed;opacity:0">正文结尾</p></div>';
  const content = wechatContent({ title }, html);
  const { blocks, layout } = forReader(content);
  assert.equal(wechatContent({ title: '不相关的报道' }, html), null);
  assert.deepEqual(blocks.map(b => b.text || b.key), ['报道开头', hash(image), '与会代表交流', hash(image), '正文结尾']);
  assert.match(layout, /color:\s*#336699.*报道开头.*<img.*与会代表交流.*<svg.*正文结尾/s);
  assert.match(layout, /<animateTransform[^>]+attributeName="transform"/);
  assert.ok(layout.includes('data-article-image="' + hash(image) + '"'));
  assert.ok(layout.includes('data-article-bg="' + hash(image) + '"'));
  assert.doesNotMatch(layout, /http|wx-img|onclick|fixed|data-src|href|url\(/i);
});

test('plain text survives reverse import and a duplicate title grid cannot leave a blank header', () => {
  const article = body => wechatContent({ title }, '<h1 id="activity-name">' + title + '</h1><div id="js_content">' + body + '</div>');
  const bare = article('开头正文<img src="https://mmbiz.qpic.cn/album/640">结尾正文');
  assert.deepEqual(bare.blocks.map(b => b.text || b.type), ['开头正文', 'image', '结尾正文']);
  const decorated = article('<section style="display:grid;aspect-ratio:1"><p>' + title + '</p></section>' +
    '<p style="color:#fff;background-image:linear-gradient(60deg,#c00,#800)">开幕环节</p>');
  assert.match(decorated.layout, /linear-gradient/);
  assert.doesNotMatch(decorated.layout, /grid|海岚大学/);
  assert.deepEqual(decorated.blocks.map(b => b.text), ['开幕环节']);
});

test('mixed bare WeChat text survives flattening and prevents drilling past sibling text', () => {
  const src = 'https://mmbiz.qpic.cn/album/640';
  const article = body => wechatContent({ title }, '<h1 id="activity-name">' + title + '</h1><div id="js_content">' + body + '</div>');
  const mixed = article('开头 <strong>重点</strong> 继续。<p style="color:#123456">排版段落</p>' +
    '<img data-src="data:image/gif;base64,AA==" data-srcset="' + src + ' 640w">结尾 <em>提醒</em>。');
  assert.equal(mixed.partial, false);
  assert.deepEqual(mixed.blocks.map(b => b.text || b.url), ['开头 重点 继续。', '排版段落', src, '结尾 提醒。']);
  assert.match(mixed.layout, /开头.*重点.*排版段落.*<img.*结尾.*提醒/s);

  const wrapped = article('<section>外层开头。<div><p>内层正文。</p></div>外层结尾。</section>');
  assert.deepEqual(wrapped.blocks.map(b => b.text), ['外层开头。', '内层正文。', '外层结尾。']);
});

test('standalone SVG posters yield only verified raster URLs and bounded long-image dimensions', async () => {
  const src = 'https://mmbiz.qpic.cn/poster/640';
  const article = body => '<h1 id="activity-name">' + title + '</h1><div id="js_content">' + body + '</div>';
  const body = '<p style="color:red">长图前文</p>' +
    '<svg viewBox="0 0 800 6400" onload="unsafe()"><title>观测长图</title><defs><image href="https://mmbiz.qpic.cn/hidden/640"></image></defs>' +
    '<script>unsafe()</script><image data-src="https://example.org/bad.png" href="' + src + '" width="800" height="6400"></image>' +
    '<animate attributeName="href" values="javascript:unsafe()"></animate></svg>' +
    '<img src="https://mmbiz.qpic.cn/raster/640" data-w="640" data-ratio="9.5"><p>长图后文</p>';
  const imported = extractFullArticleFromHtml(article(body));
  assert.doesNotMatch(imported.blocks.join(''), /<svg|<image\b|animate|unsafe\(|hidden|example.org/);
  assert.match(imported.blocks.join(''), /<img[^>]+width="800" height="6400"/);
  const content = wechatContent({ title }, article(body));
  assert.equal(content.partial, false);
  assert.deepEqual(content.blocks.map(b => b.text || b.url), ['长图前文', src, 'https://mmbiz.qpic.cn/raster/640', '长图后文']);
  assert.equal(content.blocks[1].alt, '观测长图');
  assert.deepEqual(forReader(content).blocks.filter(b => b.type === 'image').map(b => [b.width, b.height]), [
    [800, 6400], [640, 6080],
  ]);
  for (const bad of ['https://mmbiz.qpic.cn.example.org/640', 'https://mmbiz.qpic.cn/active.svg', 'javascript:unsafe()']) {
    const html = article('<p>正文</p><svg><image href="' + bad + '"></image></svg>');
    const data = wechatContent({ title }, html);
    assert.equal(data.partial, true);
    assert.deepEqual(data.blocks, [{ type: 'paragraph', text: '正文' }]);
    assert.doesNotMatch(extractFullArticleFromHtml(html).blocks.join(''), /<svg|<img|<image/);
  }
  assert.deepEqual(validateBlocks([{ type: 'image', url: src, width: 1, height: 1000000 }]), [{ type: 'image', url: src }]);
  const synthetic = await sharp({ create: { width: 800, height: 6400, channels: 3, background: '#126' } }).png().toBuffer();
  const { width, height } = await sharp(await encodeArchiveImage(synthetic)).metadata();
  assert.deepEqual([width, height], [800, 6400]);
});

test('legacy layout cannot request resources, retarget SVG, or replace readable text', () => {
  const clean = html => wechatContent({ title, blocks: [html] });
  const body = '<p style="color:red;fill:url(//tracker);font-family:var(--url)" data-article-bg="spoof" onload="bad()">正文</p>';
  const data = clean(body + '<!--tracking--><script>hidden</script>');
  assert.match(data.layout, /color: red/);
  assert.doesNotMatch(data.layout, /url|spoof|onload|hidden|tracking/);
  for (const extra of ['<svg><animateTransform attributeName="href" type="translate"/></svg>',
    '<img data-src="https://example.org/tracker">', '<svg><use href="bad"></use></svg>']) {
    const article = clean(body + extra);
    assert.equal(article.layout, undefined);
    assert.equal(article.blocks[0].text, '正文');
  }
});

test('animated WeChat headers survive conversion even if the opening frame is blank', async () => {
  const source = await sharp(Buffer.from([255, 255, 255, 22, 38, 64]), {
    raw: { width: 1, height: 2, channels: 3, pageHeight: 1 },
  }).gif({ delay: [50, 100] }).toBuffer();
  const result = await sharp(await encodeArchiveImage(source)).metadata();
  assert.equal(result.format, 'webp');
  assert.equal(result.pages, 2);
});

test('a missing first image never shifts the photo association on a following image', async () => {
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#126' } }).png().toBuffer();
  const matcher = createMatcher({ readThumbnail: async () => bytes, compare: async () => [[[1, true, 92]]] });
  const good = url + '.jpg';
  const archive = { blocks: [url, good, good].map(url => ({ type: 'image', url })) };
  const { matches } = await matcher({ scope: '10:20', projectId: 99,
    photos: [{ id: 92, thumbUrl: 'fixture', sectionId: 5 }],
    articles: [{ id: 1, sectionId: 5, archive }],
    readImage: async (scope, image) => { if (image !== good) throw Error(); return bytes; } });
  assert.deepEqual(matches, [{ id: 1, state: 'partial', photoIds: [92], imageMatches: { [hash(good)]: 92 } }]);
});
