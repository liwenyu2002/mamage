const assert = require('node:assert/strict');
const { test } = require('node:test');
const cheerio = require('cheerio');
const { parseListing, createListingReader, listedSources } = require('../lib/activity_web_listing');
const { configuredWebScopes } = require('../lib/activity_web_config');

const origin = 'https://news.example.edu';
const base = origin + '/campus/events.html';
const wechat = 'https://mp.weixin.qq.com/s/Example_Story-1';
const publishedAt = '2024-02-29';
const parse = html => parseListing(cheerio.load(html), base);
const entry = href => `<li><a href="${href}">校园读书会</a><time>${publishedAt}</time></li>`;

test('公开目录只允许在指定工作区启用，拒绝来源凭证和未受支持的地址', () => {
  const configured = listings => configuredWebScopes({ ACTIVITY_WEB_ENABLED: '1',
    ACTIVITY_WEB_SCOPES: JSON.stringify({ '1:2': { organization: '海岚大学', projects: [1], listings } }) },
  { error() {} });
  assert.deepEqual(configured([base, base]).get('1:2').listings, [base]);
  assert.equal(configured([]).get('1:2').listings, undefined);
  for (const bad of [base, null, {}, [null], ['http://news.example.edu/'], ['https://localhost/'],
    ['https://127.0.0.1/'], ['https://someone@news.example.edu/'], [base + '?id=1'], [base + '#page'], Array(4).fill(base)]) {
    assert.equal(configured(bad).size, 0);
  }
});

test('同一目录并发只读一次，回源异常时按目录独立退避，不保留页面文本', async () => {
  let now = 0, calls = 0;
  const reader = createListingReader(async url => {
    calls++;
    if (url !== base) throw Error();
    return { $: cheerio.load(entry(wechat)), url };
  }, () => now, { warn() {} });
  const refs = [base, origin + '/empty'];
  const expected = [{ url: wechat, publishedAt }];
  assert.deepEqual(await Promise.all([reader(refs), reader(refs)]), [expected, expected]);
  assert.equal(calls, 2);
  now += 15 * 60000;
  assert.deepEqual(await reader(refs), expected);
  assert.equal(calls, 3);
  now = 2 * 3600000;
  await reader([base]);
  assert.equal(calls, 4);
});

test('活动日到第七天依次轮换四个原文位置，不读未来消息，不复用目录中的标题', () => {
  const rows = ['2024-02-28', publishedAt, '2024-03-01', '2024-03-02', '2024-03-03', '2024-03-07', '2024-03-08']
    .map((day, i) => ({ url: base + '/' + i, publishedAt: day, title: '目录标题' }));
  const list = (round, now = '2024-03-10') => listedSources(rows, publishedAt, now, round);
  assert.deepEqual(list(0, publishedAt), [{ url: base + '/1', title: '', publishedAt }]);
  assert.equal(list(0).length, 4);
  assert.deepEqual(rows.map((_, round) => list(round)[0].url.at(-1)), ['1', '2', '3', '4', '5', '1', '2']);
});

test('活动当日优先，后续新稿头插不挤掉轮换，检索同链保留目录依据', () => {
  const entries = Array.from({ length: 7 }, (_, i) => ({ url: base + '/item/' + i, publishedAt: '2024-03-0' + (i + 1) }));
  const rotate = (n, search) => listedSources(entries.slice(0, n + 2).reverse(), publishedAt, '2024-03-08', n, search);
  for (let i = 0; i < 5; i++) assert.equal(rotate(i)[0].url, entries[i].url);
  const overlap = { url: entries[2].url + '?from=timeline', publishedAt: '2024-03-09' };
  assert.equal(rotate(4).length, 4);
  assert.deepEqual(rotate(4, [overlap])[4], { ...entries[2], title: '' });
  const repeated = listedSources([overlap, entries[0], ...entries], publishedAt, '2024-03-08', 0);
  assert.equal(new Set(repeated.map(r => r.url)).size, 4);
});

test('同条目取可见日期和正文链接，按页面顺序去重并只返回两字段', () => {
  const $ = cheerio.load(`<ul>${entry('../reports/101.htm')}${entry('/reports/101.htm')}</ul>
    <article><time>2024-03-01</time><h2><a class="section-news-item-title" href="${wechat}">春季讲座</a></h2></article>
    <table><tr><td><a href="story/42">音乐节</a></td><td>${publishedAt}</td></tr></table>`);
  const before = $.html();
  assert.deepEqual(parseListing($, base), [
    { url: origin + '/reports/101.htm', publishedAt }, { url: wechat, publishedAt: '2024-03-01' },
    { url: origin + '/campus/story/42', publishedAt },
  ]);
  assert.equal($.html(), before);
});

test('目录的中文与数字日期统一到同一自然日，不猜年份或混用日期', () => {
  const item = day => '<article><a href="/reports/1.htm">开放日</a><time>' + day + '</time></article>';
  for (const label of ['2024年2月29日', '2024年 02 月 29 日', '2024/2/29', '2024.02.29', '2024-2-29']) {
    assert.deepEqual(parse(item(label)), [{ url: origin + '/reports/1.htm', publishedAt }], label);
  }
  for (const label of ['2月29日', '2025年2月29日', '2024/02-29', '2024年2月29日 2024-03-01', 'v2024.2.29']) {
    assert.deepEqual(parse(item(label)), [], label);
  }
});

test('排除导航、推荐、隐藏内容、跨条日期及歧义记录', () => {
  for (const wrapper of ['nav', 'aside', 'footer', 'template', 'div role="navigation"', 'div class="news-related"',
    'div id="recommend-list"', 'div hidden', 'div aria-hidden="true"', 'div style="display: none !important"']) {
    assert.deepEqual(parse(`<${wrapper}>${entry('/p/1')}</${wrapper.split(' ')[0]}>`), [], wrapper);
  }
  assert.deepEqual(parse(`<ul><li><a href="/p/1">甲</a></li><li>${publishedAt}</li>
    <li><a hidden href="/p/2">乙</a>${publishedAt}</li>
    <li><a href="/p/3">丙</a><span style="visibility:hidden">${publishedAt}</span></li>
    <li><a href="/p/4">丁</a>2025-02-29</li>
    <li><a href="/p/5">戊</a>${publishedAt} 2024-03-01</li>
    <li><a href="/p/6">己</a><a href="/p/7">庚</a>${publishedAt}</li></ul>`), []);
});

test('拒绝非公开、非正文、带凭据、查询或片段的原始地址', () => {
  const bad = [base, '/login', '/api/news/1', '/notice.pdf', '/news/', '/p/1?utm_medium=x', '/p/1#', '/p/1?',
    'https://name:pass@news.example.edu/p/1', 'http://news.example.edu/p/2', 'https://other.example.edu/p/2',
    '//localhost/p', 'javascript:void(0)', 'https:story', '/sso/go', '/p/%00', wechat + '?x=1', wechat + '#foo', wechat + '/extra',
    wechat.replace('https:', 'http:'), wechat.replace('/s/', '/profile/'), '/p/%3Fsecret', '/p/%'];
  assert.deepEqual(parse(bad.map(entry).join('')), []);
  assert.deepEqual(parseListing(cheerio.load(entry('/p/1')), 'https://localhost/'), []);
});

const row = (title, day = publishedAt) => `<div class="section-news-item"><div class="section-news-item-date">${day}</div>
  <div class="section-news-item-title line-clamp-1">${title}</div></div>`;
const script = raw => `<script id="__NUXT_DATA__" type="application/json">${raw}</script>`;
const record = { title: 1, date: 2, is_show: 3, link: 4 };
const payload = [record, '春季讲座', publishedAt + 'T00:00:00.000Z', 1, wechat];

test('Nuxt 必须有公开标记、同条可见标题和日期，按页面匹配而非数据顺序', () => {
  const html = row('读书会') + row('春季讲座') + '<aside>' + row('其他') + '</aside>';
  const data = [...payload, { ...record, title: 6, link: 7 }, '读书会', '/reports/2.html',
    { ...record, title: 9, link: 10 }, '其他', '/reports/3.html'];
  assert.deepEqual(parse(html + script(JSON.stringify(data))), [
    { url: origin + '/reports/2.html', publishedAt }, { url: wechat, publishedAt },
  ]);
  assert.deepEqual(parse(row('春季讲座', '2024-03-01') + row('读书会') + script(JSON.stringify(payload))), []);
});

test('拒绝隐藏、缺失、冲突、非法和过大的 Nuxt 数据，不解释脚本', () => {
  for (const data of [payload.with(3, 0), payload.with(0, { ...record, is_show: undefined }),
    payload.with(0, { ...record, link: 999 }), payload.with(4, wechat + '?token=bad'),
    payload.with(4, 'unverified-id'), payload.with(2, publishedAt + 'xxx'),
    [...payload, { ...record, link: 6 }, '/p/2'], [...payload, 'x'.repeat(524288)]]) {
    assert.deepEqual(parse(row('春季讲座') + script(JSON.stringify(data))), []);
  }
  assert.deepEqual(parse(row('春季讲座') + script('not JSON') + script(JSON.stringify(payload)).replace('application/json', 'text/javascript')), []);
});

test('最多返回前 64 条不同的正文链接', () => {
  const out = parse(Array.from({ length: 90 }, (_, i) => entry('/p/' + i)).join(''));
  assert.equal(out.length, 64);
  assert.equal(out.at(-1).url, origin + '/p/63');
});
