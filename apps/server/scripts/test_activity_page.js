const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { findArticleBody, discoverArticleBody } = require('../lib/activity_page');

const title = '春季观鸟记录 2026';
const first = '清晨六点，志愿者沿河岸出发，在三处浅滩记录迁徙水鸟的数量。';
const last = '傍晚，大家将观测表汇总，核对了不同点位的重复记录。';
const paragraphs = `<p>${first}</p><p>${last}</p>`;
const og = `<meta property="og:title" content="${title}">`;
const json = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const article = { '@type': 'NewsArticle', headline: title, articleBody: first + '\n' + last };

function find(html, expected = title) {
  return findArticleBody(cheerio.load(html), expected);
}

test('discovery keeps original headline spelling and verifies common campus news templates', () => {
  const head = `<title>${title} - 海岚大学新闻网</title>`;
  for (const html of [
    `<article><header><h1>春季<span>观鸟记录</span> 2026</h1></header>${paragraphs}</article>`,
    head + `<h2 class="arti_title">${title}</h2><div class="wp_articlecontent">${paragraphs}</div>`,
    `<div class="arti_title">${title}</div><div class="wp_articlecontent">${paragraphs}</div>`,
    head + `<header><h1>海岚大学新闻网</h1></header><h2>${title}</h2><div id="vsb_content">${paragraphs}</div>`,
    head + `<div id="vsb_content_2">${paragraphs}</div>`,
    `<meta name="ArticleTitle" content="${title}"><div class="TRS_Editor">${paragraphs}</div>`,
    og + `<main>${paragraphs}</main>`,
    `<div class="news_title">${title}</div><div class="news_content">${paragraphs}</div>`,
    json(article),
  ]) {
    const $ = cheerio.load(html);
    const before = $.html();
    const found = discoverArticleBody($);
    assert.equal(found?.title, title, html);
    assert.equal(found.root.text().trim(), first + last, html);
    assert.equal($.html(), before);
    assert.equal(findArticleBody($, ''), null);
  }
});

test('URL-only discovery cannot pick a story from a list, hidden text or conflicting headlines', () => {
  for (const html of [
    paragraphs, `<title>海岚大学新闻网</title><main>${paragraphs}</main>`,
    `<h1>通知公告</h1><article>${paragraphs}</article>`,
    `<h1>学院新闻</h1><div class="news-list"><a href="/news">${title}</a>${paragraphs}</div>`,
    `<title>海岚大学新闻网</title><article>${paragraphs}</article>`,
    `<title>${title}-海岚大学新闻网</title><h2>另一篇报道</h2><div id="vsb_content">${paragraphs}</div>`,
    `<a href="/news"><section><h1>${title}</h1></section></a>${paragraphs}`,
    `<h1 hidden>${title}</h1><article>${paragraphs}</article>`,
    `<nav><h1>${title}</h1></nav><article>${paragraphs}</article>`,
    `<h1><a href="/detail">${title}</a></h1>${paragraphs}`,
    `<article><h1>${title}</h1>${paragraphs}</article><article><h1>另一篇报道</h1>${paragraphs}</article>`,
    `${og}<h1>另一篇报道</h1><article>${paragraphs}</article>`,
    `${og}<meta name="ArticleTitle" content="另一篇报道"><article>${paragraphs}</article>`,
    `${og}<main><ul><li><a href="/1">新闻一</a>${first}</li><li><a href="/2">新闻二</a>${last}</li></ul></main>`,
    `${og}<article><p>${title}</p></article>`, `${og}<article><p>请登录后查看全文</p></article>`,
    json([article, { ...article, headline: '另一篇报道' }]), json({ ...article, isAccessibleForFree: false }),
    '<title>安全验证</title>' + json(article),
  ]) assert.equal(discoverArticleBody(cheerio.load(html)), null, html);
});

test('schema.org body preserves ordered DOM, inline links and untouched image attributes', () => {
  const $ = cheerio.load(`<!doctype html><title>春 季 观鸟记录\u3000２０２６ | 湖畔日报</title>
    <main><div>栏目提示</div><div itemprop="text articleBody">
      开场文字<p>见<a href="#note">原始记录</a>中的<strong>第一组</strong>数据。</p>
      <figure><a href="#photo"><picture><source srcset="original"><img data-src="lazy" alt="水鸟"></picture></a>
        <figcaption>来源：<a href="#credit">小组成员</a></figcaption></figure>
      <ol><li>东岸</li><li>西岸</li></ol><blockquote>${last}</blockquote>结束文字
    </div><div>栏目尾注</div></main>`);
  const before = $.html();
  const { root } = findArticleBody($, title);
  assert.equal(root.length, 1);
  assert.deepEqual(root.contents().toArray().map(n => n.name || n.data.trim()).filter(Boolean),
    ['开场文字', 'p', 'figure', 'ol', 'blockquote', '结束文字']);
  assert.equal(root.find('p').text(), '见原始记录中的第一组数据。');
  assert.equal(root.find('p a').attr('href'), '#note');
  assert.equal(root.find('picture source').attr('srcset'), 'original');
  assert.equal(root.find('picture img').attr('data-src'), 'lazy');
  assert.equal(root.find('figcaption').text(), '来源：小组成员');
  assert.deepEqual(root.find('li').toArray().map(n => $(n).text()), ['东岸', '西岸']);
  root.find('img').remove();
  assert.equal($.html(), before);
});

test('article, main, CMS and anonymous containers work with different title sources', () => {
  for (const [head, open, close] of [
    ['', '<article><header><h1>春季观鸟记录2026</h1></header>', '</article>'],
    [og, '<main>', '</main>'],
    [`<title>${title} - 观鸟协会</title>`, '<div class="entry-content">', '</div>'],
    [`<h2 class="news-title">${title}</h2>`, '<div class="TRS_Editor">', '</div>'],
    [`<meta property="OG:title" content="${title}_新闻中心">`, '<div id="vsb_content">', '</div>'],
    [`<h1>${title}</h1>`, '<div id="c39"><section>', '</section></div>'],
    [og, '', ''],
  ]) {
    const { root } = find(head + open + paragraphs + close);
    assert.equal(root.text().trim(), first + last, open);
  }
});

test('layout flags, site branding and internal subheadings do not veto a real article', () => {
  const { root } = find(`<!doctype html><html><head>${og}</head><body class="single-post has-sidebar">
    <h1 class="site-title">湖畔新闻</h1><div class="navbar"><h1>观察首页</h1></div>
    <main class="no-sidebar"><article><h1>${title}</h1><h2 class="title">第一节</h2><p>${first}</p>
    <h2 class="title">第二节</h2><p>${last}</p><div class="adsbygoogle">广告位</div>
    <p>参加活动需要登录系统进行报名，请提前准备。</p></article></main></body></html>`);
  assert.equal(root.find('h2').text(), '第一节第二节');
  assert.equal(root.find('p').length, 3);
  assert.doesNotMatch(root.text(), /广告位|首页|湖畔新闻/);
});

test('prose density wins against unlabelled link farms, even without paragraph tags', () => {
  const links = Array.from({ length: 60 }, (_, i) => `<a href="#${i}">往期观测记录第${i}期</a>`).join('');
  const { root } = find(`${og}<div><div>${links}</div><div class="x83">
    <div>${first}</div><div><img data-id="untouched"></div><div>${last}</div>
    </div><div>${links}</div></div>`);
  assert.equal(root.text().trim(), first + last);
  assert.equal(root.find('img').length, 1);
  assert.equal(find(og + `<main><div>${links}</div></main>`), null);
});

test('filter site furniture, hidden content and ad slots without losing captions or body links', () => {
  const { root } = find(`${og}<header><h1>湖畔日报</h1></header>
    <article><h1>${title}</h1><p>${first}</p>
    <nav>噪声</nav><div class="breadcrumb">噪声</div><div id="ad-slot"><img>噪声</div>
    <figure class="ad"><img>噪声</figure><div class="article-info">噪声</div>
    <section class="relatedPosts"><h1>其他标题</h1>${paragraphs.repeat(10)}</section>
    <div class="recommend-list">噪声</div><aside>噪声</aside><div role="navigation">噪声</div>
    <div class="share-tools">噪声</div><div class="post-meta">噪声</div>
    <p hidden>噪声</p><p aria-hidden="TRUE">噪声</p><p style=" Display : none !important">噪声</p>
    <div style="visibility: hidden">噪声</div><p class="visually-hidden">噪声</p>
    <script>噪声</script><noscript>噪声</noscript><template>噪声</template><style>噪声</style>
    <form>噪声</form><button>噪声</button><div class="reader"><p><a>有关数据</a>详见附表。</p></div>
    <figure><img><figcaption><span class="source">来源：观察站</span></figcaption></figure>
    <p>点击<a href="#more">相关阅读</a>查看详情。</p>
    <p><a href="#more">相关阅读</a>中也有记录。</p>
    <p>${last}</p><div><a><img>推荐甲</a><a><img>推荐乙</a><a><img>推荐丙</a></div>
    <section><h3>相关推荐</h3><ul><li><a>其他报道甲</a></li><li><a>其他报道乙</a></li></ul></section>
    <p>责任编辑：甲</p><p>版权声明：请勿转载</p><div>本文版权归观察站所有</div><footer>噪声</footer></article>`);
  assert.equal(root.text().replace(/\s/g, ''), first + '有关数据详见附表。来源：观察站点击相关阅读查看详情。相关阅读中也有记录。' + last);
  assert.equal(root.find('img').length, 1);
});

test('preserve multiple schema fragments and editorial siblings inside one article', () => {
  const fragments = find(og + `<article><p itemprop="articleBody">${first}</p>
    <figure><img><figcaption>东岸浅滩</figcaption></figure><p itemprop="articleBody">${last}</p></article>`);
  assert.equal(fragments.root.text().replace(/\s/g, ''), first + '东岸浅滩' + last);
  const { root } = find(`<article><header><h1>${title}</h1></header><figure><img></figure>
    <div class="entry-content">${paragraphs}</div></article>
    <div class="post-content">${paragraphs.repeat(25)}</div>`);
  assert.equal(root.text().trim(), first + last);
  assert.equal(root.find('img').length, 1);
});

test('do not splice together similar or unrelated stories', () => {
  const different = title.replace('6', '5');
  for (const html of [
    `<title>${different} | 观鸟协会</title>`,
    `<h1>回顾${title}精彩片段</h1>`,
    `${og}<h1>${different}</h1>`,
    `${og}<h1>${title} - 第二期</h1>`,
    `<title>${title}</title><meta property="og:title" content="${different}">`,
    `<nav><h1>${title}</h1></nav>`,
    `<h1 hidden>${title}</h1>`,
    '',
  ]) assert.equal(find(html + '<article>' + paragraphs + '</article>'), null, html);
  assert.equal(find(og + paragraphs, '  '), null);
  assert.equal(find(og + `<article><header><h1>${different}</h1></header>${paragraphs}</article>`), null);
  const { root } = find(`<main><article><h1>${different}</h1><p>${'去年的情况。'.repeat(100)}</p></article>
    <article><h1>${title}</h1>${paragraphs}</article></main>`);
  assert.equal(root.text().trim(), first + last);
});

test('reject placeholders and empty bodies even with a matching title', () => {
  for (const body of ['', '<img alt="水鸟">', '<p>加载中...</p>', '<div hidden>' + paragraphs + '</div>',
    '<h2>这只是一个标题充当正文的示例</h2>', '<p><a href="#full">点击这里阅读本次活动的完整报道</a></p>',
    `<p>${title}</p>`, `<p>${title}</p><p>${title}</p>`]) {
    assert.equal(find(og + `<article><h1>${title}</h1>${body}</article>`), null, body);
  }
});

test('visible challenges, login and access restrictions take precedence over JSON-LD', () => {
  for (const gate of [
    '<title>Just a moment...</title>', '<h2>安全验证</h2><p>当前访问环境异常，请完成验证后继续访问。</p>',
    '<div id="challenge-form">Verify you are human</div>', '<h1>403 Forbidden</h1>',
    '<form><input type="password">登录</form>', '<p>请登录后查看全文</p>',
    '<div role="dialog">Sign in to continue reading</div>', '<main>访问过于频繁，请稍后再试</main>',
    '<div class="paywall">订阅后继续阅读</div>', '<div>抱歉，您没有权限访问此页面。</div>',
    '<div>请先登录</div>', '<div>当前环境异常，请进行安全验证</div>', '<p>请登录再阅读本文</p>',
  ]) assert.equal(find(og + json(article) + gate), null, gate);
  assert.equal(find(og + json({ ...article, isAccessibleForFree: false })), null);
  for (const prompt of [
    '请拖动下方滑块完成验证', '请输入验证码', '验证后可继续浏览', '请登录账号后继续阅读', '该页面需要登录',
    '本文为会员专享内容，请登录', '内容已被删除', '访问权限受限，请联系网站管理员', '当前内容暂时无法访问',
    '403 Forbidden', 'Access Restricted', 'You don’t have permission to access this page', 'Login Required',
    'Verify you are not a robot', 'Please enable JavaScript to continue', 'Are you a robot?',
  ]) assert.equal(find(og + json(article) + `<article><p>${first}</p><p>${prompt}</p></article>`), null, prompt);
  const { root } = find(og + `<nav><a>登录</a></nav><article>${paragraphs}<p>讲座介绍了登录保护和验证码的作用。</p></article>`);
  assert.equal(root.find('p').length, 3);
});

test('use matching structured text only as a fallback, never parse it as markup', () => {
  const literal = '<b>原文</b><img src="invented" onerror="bad()">';
  for (const type of ['Article', 'NewsArticle', 'BlogPosting', ['Thing', 'https://schema.org/Article']]) {
    const { root } = find('<script type="application/ld+json">{bad}</script>' + json([{ '@graph': [
      { ...article, headline: '另一篇报道' }, { ...article, '@type': type, image: 'untrusted', articleBody: first + '\n\n' + literal },
    ] }]));
    assert.equal(root.find('img,b,script').length, 0);
    assert.equal(root.find('p').last().text(), literal);
    assert.equal(root.text().trim(), first + literal);
  }
  for (const bad of [{ headline: '其他标题' }, { '@type': 'Product' }, { articleBody: { html: first } }, { articleBody: '' }]) {
    assert.equal(find(og + json({ ...article, ...bad })), null);
  }
  const anonymous = { '@type': 'Article', articleBody: first };
  assert.equal(find(og + json(anonymous)).root.text(), first);
  assert.equal(find(og + json([anonymous, { ...anonymous, articleBody: last }])), null);
  for (const articleBody of ['Loading...', '.................', '请登录账号后继续阅读']) {
    assert.equal(find(og + json({ ...article, articleBody })), null);
  }
  const { root } = find(og + json(article) + `<article><p>${last}</p><img data-src="real"></article>`);
  assert.equal(root.text(), last);
  assert.equal(root.find('img').attr('data-src'), 'real');
});

test('deep unrelated markup does not exhaust the call stack', () => {
  const deep = '<div>'.repeat(4000) + '干扰' + '</div>'.repeat(4000);
  const { root } = find(og + deep + `<article>${paragraphs}</article>`);
  assert.equal(root.text(), first + last);
});
