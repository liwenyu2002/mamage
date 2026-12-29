const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { fetchUntitledContent, fetchWebContent, forReader } = require('../lib/activity_article_content');

const id = '6ad78f03000000002a00da92';
const url = 'https://www.xiaohongshu.com/explore/' + id;
const other = url.replace(id, '6b28e413000000000d03b538');
const title = '冬日围坐对谈';
const intro = '第一场雪到了，大家围坐在窗前。';
const cdn = 'https://sns-webpic-qc.xhscdn.com';
const cover = cdn + '/cover.jpg';
const meta = (name, value) => `<meta property="og:${name}" content="${value}">`;
const head = `<title>${title} - 小红书</title>${meta('title', title)}`;
const description = `<div id="detail-desc">${intro}</div>`;
const note = (body = description) => `<div id="noteContainer" data-note-id="${id}">
  <div class="note-content"><div id="detail-title">${title}</div>${body}</div></div>`;
const preview = head + meta('url', url) + meta('description', intro) + meta('image', cover);

function open(html, finalUrl = url) {
  return async () => {
    const response = Readable.from([Buffer.from(html)]);
    response.statusCode = 200;
    response.headers = { 'content-type': 'text/html;charset=utf-8' };
    return { response, url: finalUrl };
  };
}

async function reject(html, finalUrl = url) {
  await assert.rejects(fetchUntitledContent(url, open(html, finalUrl)), /NO_VERIFIED_ARTICLE/);
  await assert.rejects(fetchWebContent({ url, title }, open(html, finalUrl)), /NO_VERIFIED_ARTICLE/);
}

test('a single public note keeps short lines, topics and ordered slides, excluding recommendations and comments', async () => {
  const slides = Array.from({ length: 11 }, (_, i) => `${cdn}/1040g00831note${i}!nd_dft_wlteh_webp_3`);
  const html = head + meta('image', cover) + `<header>登录</header><div class="note-container">
    <div class="media-container"><div class="swiper-slide swiper-slide-duplicate"><img src="${slides.at(-1)}"></div>
      ${slides.map(src => `<div class="swiper-slide"><img class="note-slider-img" width="1280" height="720"
        data-src="${src}" src="data:image/gif;base64,NA"></div>`).join('')}
      <img class="note-slider-img" src="${slides[0]}"></div>
    <div class="author"><img src="${cdn}/person.jpg"></div>
    <div class="note-content"><div id="detail-title">${title}</div>
      <div id="detail-desc"><span class="note-text">${intro}<br>窗外落雪❄️ <a href="/search_result?xsec_token=PRIVATE">#初雪</a> <a>#冬日</a></span>
        <span hidden>不公开</span><i style="visibility: hidden">隐藏</i>
        <script>throw Error('PRIVATE')</script><template>模板</template></div>
      <div class="date">编辑于昨天</div></div>
    <div class="comments-container"><div class="note-content"><div class="desc">回复</div></div>
      <img class="note-slider-img" src="${cdn}/comment.jpg"></div>
    <div class="recommend-list">${note()}<img class="note-slider-img" src="${cdn}/other.jpg"></div>
  </div>`;
  const page = await fetchUntitledContent(url, open(html));
  assert.equal(page.title, title);
  assert.equal(page.partial, false);
  assert.deepEqual(page.blocks.filter(b => b.text).map(b => b.text), [intro, '窗外落雪❄️ #初雪 #冬日']);
  assert.deepEqual(page.blocks.filter(b => b.url), slides.map(url => ({ type: 'image', url, width: 1280, height: 720 })));
  assert.doesNotMatch(JSON.stringify(forReader(page)), /xhscdn|PRIVATE/);
  for (const expected of [title, title + ' | 小红书', '冬日 围坐对谈 - 小红书 - 你的生活指南']) {
    const verified = await fetchWebContent({ url, title: expected }, open(html));
    assert.deepEqual(verified, { blocks: page.blocks, partial: false });
  }
});

test('a short link needs a resolved note URL and matching public identity, never a different note or error page', async () => {
  const html = head + meta('url', url + '?xsec_token=PRIVATE') + note();
  const short = 'https://xhslink.com/a/Abc123';
  const content = await fetchUntitledContent(short, open(html, url + '?xsec_token=PRIVATE'));
  assert.equal(content.title, title);
  assert.doesNotMatch(JSON.stringify(content), /PRIVATE|xsec/);
  await assert.rejects(fetchUntitledContent(short, open(html, short)), /NO_VERIFIED_ARTICLE/);
  await assert.rejects(fetchUntitledContent(short, open(html, other)), /NO_VERIFIED_ARTICLE/);
  for (const target of [other, url + '/more', url.replace('com/', 'com.example.org/'), 'https://www.xiaohongshu.com/404']) {
    await reject(head + description, target);
  }
  await reject(head + meta('url', other) + note());
  await reject(head + `<link rel="canonical" href="${other}">` + note());
  await reject(head + note().replace(id, other.slice(-24)));
  await reject(head + meta('title', title + '第二场') + note());
  await reject(head + note().replace(title, '另一个活动标题'));
  for (const expected of ['', undefined, '冬日围坐', title + ' - 第二场']) {
    await assert.rejects(fetchWebContent({ url, title: expected }, open(html)), /NO_VERIFIED_ARTICLE/);
  }
});

test('a short title and inline public media keep their positions alongside literal line breaks', async () => {
  const html = `<title>初雪｜小红书</title><article id="noteContainer">
    <h1>初雪</h1><div id="detail-desc">${intro}
    一起去操场吧！<img src="${cover}"><img class="emoji" src="${cdn}/face.jpg">记得带相机。
    <img src="${cdn}/not-a-photo.mp4"><video src="${cdn}/not-a-photo-either"></video></div></article>`;
  const page = await fetchUntitledContent(url, open(html));
  assert.equal(page.title, '初雪');
  assert.deepEqual(page.blocks.map(b => b.url || b.text), [intro, '一起去操场吧！', cover, '记得带相机。']);
});

test('tiny and repeated inline images do not split a sentence or displace a real slide', async () => {
  const html = head + note(`<div class="note-images"><img src="${cover}"></div>` +
    `<div id="detail-desc">第一<img width="1" src="${cdn}/dot.png">场<img height="2px" src="${cdn}/strip.png">雪` +
    `<img src="//sns-webpic-qc.xhscdn.com/cover.jpg">到了。<img data-src="${cdn}/group.jpg" src="">大家在窗前合影。</div>`);
  const page = await fetchUntitledContent(url, open(html));
  assert.equal(page.partial, false);
  assert.deepEqual(page.blocks.map(b => b.url || b.text), [cover, '第一场雪到了。', cdn + '/group.jpg', '大家在窗前合影。']);
});

test('unresolved inline images keep the note partial without creating paragraph breaks', async () => {
  const html = head + note(`<div id="detail-desc">第一场<img src="">雪到了，<img src="../photo.jpg">大家围坐在窗前。</div>`);
  const page = await fetchUntitledContent(url, open(html));
  assert.equal(page.partial, true);
  assert.deepEqual(page.blocks, [{ type: 'paragraph', text: intro }]);
});

test('public DOM takes precedence over OG excerpts and only a video poster can enter image blocks', async () => {
  const html = preview + `<div class="note-detail"><h1>${title}</h1>
    <video src="${cdn}/movie.mp4" poster="//sns-webpic-qc.xhscdn.com/poster.webp"></video>
    <div class="note-desc"><p>${intro}</p><p>第二行在摘要里没有。</p></div></div>`;
  const page = await fetchUntitledContent(url, open(html));
  assert.deepEqual(page.blocks.map(b => b.url || b.text), [cdn + '/poster.webp', intro, '第二行在摘要里没有。']);
  const fallback = await fetchUntitledContent(url, open(preview + note()));
  assert.deepEqual(fallback.blocks.map(b => b.url || b.text), [intro, cover]);
});

test('a corroborated Open Graph description is an excerpt, including name-form tags and multiple images', async () => {
  const html = (preview + meta('image', cover) + meta('image', cdn + '/last.png')).replaceAll('property=', 'name=') +
    `<video poster="${cdn}/other.jpg"></video>`;
  const page = await fetchUntitledContent(url, open(html));
  assert.equal(page.partial, true);
  assert.equal(page.title, title);
  assert.deepEqual(page.blocks.filter(b => b.text).map(b => b.text), [intro]);
  assert.deepEqual(page.blocks.filter(b => b.url).map(b => b.url), [cover, cdn + '/last.png']);
  const canonical = preview.replace(meta('url', url), `<link rel="canonical" href="/explore/${id}">`);
  assert.equal((await fetchWebContent({ url, title }, open(canonical))).partial, true);
  await reject(preview.replace(meta('url', url), ''));
  await reject(preview + meta('description', '另一篇笔记的摘要'));
});

test('login, unavailable, recommendation and empty pages never fall through to the generic article or script parser', async () => {
  const unrelated = `<article><h1>${title}</h1><p>${intro.repeat(6)}</p></article>`;
  const structured = { '@type': 'Article', headline: title, articleBody: intro.repeat(4) };
  for (const html of [
    head + unrelated, head + `<script type="application/ld+json">${JSON.stringify(structured)}</script>`,
    head + '<div id="app"></div><script>window.__INITIAL_STATE__={"desc":"PRIVATE"}</script>',
    '<title>小红书 - 你访问的页面不见了</title>' + meta('image', cover) + unrelated,
    preview + '<div class="login-modal">扫码登录</div>', preview + '<form><input type="password"></form>',
    preview + '<main>请打开小红书App扫码查看</main>', preview + '<main>该笔记暂时无法浏览</main>',
    preview + '<div class="captcha"></div>' + note(), preview + '<div class="recommend-list">' + note() + '</div>',
    preview + '<main>请完成验证</main>', preview + '<div>该笔记可能已被删除</div>',
    preview + '<div>登录</div>', preview + '<main>服务器错误，请稍后重试</main>',
    preview + '<main>猜你喜欢</main>', preview + '<main>当前内容不可用</main>',
    preview + '<div id="recommend">' + note() + '</div>', preview + '<div hidden>' + description + '</div>',
    head + note() + '<div>'.repeat(250),
    preview + note('<div id="detail-desc"></div>'), preview + note() + note(),
    head + note(`<div hidden>${description}</div>`), head + note(`<div style="display: none">${description}</div>`),
    ...['请登录后查看全文', '访问受限', '笔记已删除', '加载中…', title, '...', '小红书，你的生活指南'].map(text =>
      head + note(description.replace(intro, text))),
  ]) await reject(html);
});

test('only public note images survive, with no tracking, credentials, scripts, avatar or foreign assets', async () => {
  const media = [cover + '?xsec_token=PRIVATE', cover + '#token=PRIVATE', 'https://sns-avatar-qc.xhscdn.com/p.jpg',
    'https://xhscdn.com.example.org/p.jpg', 'javascript:PRIVATE', 'https://127.0.0.1/p.jpg', 'https://user:PRIVATE@img.xhscdn.com/1.jpg'];
  const html = head + note(description + `<div class="media-container">
    ${media.map(src => `<img src="${src}">`).join('')}
    <img width="1" height="1" src="${cdn}/tiny.png"><img data-src="${cover}?token=PRIVATE" src="${cover}">
    <img class="avatar" src="${cdn}/person.jpg"></div>`);
  const page = await fetchUntitledContent(url, open(html));
  assert.deepEqual(page.blocks.filter(b => b.url).map(b => b.url), [cover]);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE|token/);
  await reject(head + note(description.replace(intro, intro + url + '?xsec_token=PRIVATE')));
});

test('other publishers still use their own article recognition', async () => {
  const ordinary = 'https://news.example.org/explore/' + id;
  const html = `<article><h1>${title}</h1><p>${intro}</p><img src="/1.png"></article>`;
  const page = await fetchUntitledContent(ordinary, open(html, ordinary));
  assert.deepEqual(page.blocks.map(b => b.text || b.url), [intro, 'https://news.example.org/1.png']);
});
