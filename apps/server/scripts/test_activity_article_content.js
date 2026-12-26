const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { hash } = require('../lib/wechat_monitor_content');
const { createMatcher } = require('../lib/activity_article_photos');
const { createArticleImages } = require('../lib/activity_article_images');
const { assetUrl } = require('../lib/activity_web_source');
const { fetchReportBlocks, fetchWebContent, wechatContent, forReader } = require('../lib/activity_article_content');

const title = '海岚大学开展海洋观测实践活动';
const url = 'https://news.example.org/events/1';
const intro = '近日，海岚大学师生来到海洋观测站开展实践活动，了解浮标在海洋观测中的作用。师生现场演示设备操作，记录了不同海域的温度和盐度变化。';
const response = (html, type = 'text/html') => {
  const stream = Readable.from([Buffer.from(html)]);
  stream.statusCode = 200;
  stream.headers = { 'content-type': type };
  return { url, response: stream };
};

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

test('private reading images are coalesced within a workspace and isolated across workspaces', async () => {
  const bytes = await sharp({ create: { width: 4, height: 6, channels: 3, background: '#126' } }).png().toBuffer();
  const cached = new Map();
  let requests = 0;
  const readImage = createArticleImages({ storage: {
    isConfigured: () => true, keyFromUrlOrPath: k => k, isSafeKey: k => /^private\/activity-articles\/[0-9a-f]{64}\.webp$/.test(k),
    async getObject(key) {
      if (!cached.has(key)) throw Object.assign(Error(), { name: 'NoSuchKey' });
      return { Body: Readable.from([cached.get(key)]) };
    },
    async uploadBuffer(key, content, options) {
      assert.equal(options.cacheControl, 'private, no-store');
      cached.set(key, content);
    },
  }, download: async () => { requests++; return bytes; } });
  const image = url + '.jpg';
  const [a, b] = await Promise.all([readImage('10:20', image), readImage('10:20', image)]);
  assert.deepEqual(a, b);
  assert.equal((await sharp(a).metadata()).format, 'webp');
  assert.deepEqual(await readImage('10:20', image), a);
  assert.equal(requests, 1);
  await readImage('10:30', image);
  assert.equal(requests, 2);
  assert.equal(cached.size, 2);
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
