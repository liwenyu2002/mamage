const assert = require('node:assert/strict');
const { createRequire, registerHooks } = require('node:module');
const { test } = require('node:test');
const path = require('node:path');

const hooks = registerHooks({
  resolve(name, context, next) {
    return next(/^\.\/\w+$/.test(name) && context.parentURL?.includes('/src/utils/') ? name + '.js' : name, context);
  },
});
const { checkPublication, publishedDraft, publishedLink, publishedName, publishedPaste, publishedPlatforms,
  validatePublication } = require('../src/utils/publishedText.js');
const { publicArticleUrl, reportLink } = require('../src/utils/activityIntelImport.js');
const { socialNote } = require('../src/utils/socialNote.js');
const { makePublishedWechatDraft } = require('../src/utils/publicationClips.js');
const { xhsCardText, xhsManuscriptText, xhsNoteText } = require('../src/utils/xhsCardText.mjs');
const { normalizeXhsPages } = require('../src/utils/xhsPages.mjs');
const purifier = require('../src/utils/articlePurifier.js').default;
hooks.deregister();

const post = { platform: 'press_release', title: '校园开放日', body: '操场向市民开放。' };

test('九个平台均可手动选择，无日期和链接也能收录纯文稿', () => {
  const labels = { wechat_article: '公众号', xiaohongshu: '小红书', weibo: '微博', press_release: '新闻稿',
    report_brief: '工作简报', wechat_video: '视频号', douyin: '抖音', xiaohongshu_video: '小红书视频', other: '其他' };
  assert.deepEqual(publishedPlatforms, Object.entries(labels).map(([value, label]) => ({ value, label })));
  for (const [platform, label] of Object.entries(labels)) {
    assert.equal(publishedName(platform), label);
    assert.equal(validatePublication({ ...post, platform }), '');
  }
});

test('粘贴平台分享文案只移走原始链接，保留前后文字，去掉公众号和小红书分享参数', () => {
  const note = '0123456789abcdef01234567';
  for (const [raw, platform, url = raw] of [
    ['http://mp.weixin.qq.com/s/abc?scene=1#rd', 'wechat_article', 'https://mp.weixin.qq.com/s/abc'],
    ['https://mp.weixin.qq.com/s?__biz=a&mid=12&idx=1&sn=b', 'wechat_article'],
    ['https://m.weibo.cn/detail/123', 'weibo'],
    ['https://weibo.com/123/post', 'weibo'],
    ['https://v.douyin.com/abc/', 'douyin'],
    ['https://weixin.qq.com/sph/abc', 'wechat_video'],
    ['http://xhslink.com/o/Abc?xsec_token=sample', 'xiaohongshu', 'https://xhslink.com/o/Abc'],
    ['https://xiaohongshu.com/discovery/item/' + note, 'xiaohongshu', 'https://www.xiaohongshu.com/explore/' + note],
    ['https://news.example.org/post?id=1&sort=2#top', ''],
  ]) {
    assert.deepEqual(publishedLink('看现场：' + raw + '，欢迎转发！'), { platform, url, text: '看现场：，欢迎转发！' });
    assert.equal(publishedLink(raw).text, '');
  }
  assert.equal(publishedLink('校园生活 http://xhslink.com/a/Abc复制后打开【小红书】查看笔记！').text,
    '校园生活 复制后打开【小红书】查看笔记！');
  assert.equal(publishedLink('原文:https://v.douyin.com/abc/').platform, 'douyin');
  assert.equal(publishedLink('https://weibo.').url, 'https://weibo.');
});

test('搜索和粘贴保留链接内配对的括号，分享文案的外层括号留在原文', () => {
  for (const url of ['https://example.org/Campus_(2026)', 'https://example.org/a_(b(c))',
    'https://example.org/post?tag[]=校报&v=[2]', 'https://example.org/校园（春季）', 'https://example.org/a%28b%29',
    'https://example.org/a)b?q=hi!', 'https://example.org/复制后打开文档']) {
    assert.deepEqual(publishedLink(url), { url, platform: '', text: '' });
    assert.equal(checkPublication({ ...post, url }).value.url, url);
    assert.equal(publishedPaste(url, 'other').url, url);
  }
  const url = 'https://example.org/Campus_(2026)';
  for (const input of ['详情：(' + url + ')，欢迎转发！', '原文 [' + url + '].', '看现场（' + url + '），请收藏。']) {
    assert.deepEqual(publishedLink(input), { url, platform: '', text: input.replace(url, '') });
  }
  assert.equal(publishedLink('看现场：https://example.org/post（欢迎转发）').text, '看现场：（欢迎转发）');
  assert.equal(publishedLink('https://xhslink.com/a/Abc（欢迎转发）').url, 'https://xhslink.com/a/Abc');
  assert.equal(publishedLink('https://example.org/a)b?token=sample').url, '');
});

test('粘贴按识别结果选择平台，保留手选平台和小红书视频', () => {
  const note = 'http://xhslink.com/o/Abc?share_from=copy';
  const video = 'https://v.douyin.com/abc/';
  assert.equal(publishedPaste(note, 'xiaohongshu_video').platform, 'xiaohongshu_video');
  assert.equal(publishedPaste(video, 'xiaohongshu_video').platform, 'douyin');
  assert.equal(publishedPaste(note, 'weibo').platform, 'xiaohongshu');
  assert.equal(publishedPaste(note, 'weibo', { keepPlatform: true }).platform, 'weibo');
  assert.equal(publishedPaste(note, '', { keepPlatform: true }).platform, '');
  assert.equal(publishedPaste('https://example.org/post', 'press_release').platform, 'press_release');
  assert.equal(publishedPaste('https://example.org/post').platform, '');
  assert.deepEqual(publishedPaste('  正文  ', 'other'), { url: '', platform: 'other', text: '正文' });
});

test('分享提示不充当正文，保留提示前后的实际文字和原始链接解析结果', () => {
  const url = 'https://xhslink.com/a/Abc';
  const hint = '复制后打开【小红书】查看笔记！';
  const input = '校园生活 ' + url + hint;
  assert.deepEqual(publishedPaste(input), { url, platform: 'xiaohongshu', text: '校园生活' });
  assert.equal(publishedLink(input).text, '校园生活 ' + hint);
  assert.equal(publishedPaste(url + '\n' + hint).text, '');
  assert.equal(publishedPaste('（' + url + '）， ' + hint).text, '');
  assert.equal(publishedPaste(url + ' 复制后打开小红书查看笔记!').text, '');
  assert.equal(publishedPaste(url + '，复制本条信息，打开【小红书】App查看精彩内容！').text, '');
  assert.equal(publishedPaste(url + hint + '\n下周开放，欢迎报名。').text, '下周开放，欢迎报名。');
  assert.equal(publishedPaste('复制链接，打开【抖音】，直接观看视频！ https://v.douyin.com/abc/').text, '');
  const prose = '先复制后打开文档。\n第二段介绍如何查看笔记。';
  assert.equal(publishedPaste(prose + '\n' + url).text, prose);
  assert.equal(publishedPaste(prose).text, prose);
});

test('共享校验返回收录时使用的规范字段和错误', () => {
  const entry = { ...post, title: ' 校园开放日 ', body: ' 第一行\r\n第二行 ', url: 'http://mp.weixin.qq.com/s/abc?scene=1#rd' };
  assert.deepEqual(checkPublication(entry).value, { ...post, body: '第一行\n第二行', url: 'https://mp.weixin.qq.com/s/abc', publishedOn: '' });
  assert.equal(checkPublication({ ...post, body: '' }).error, '请填写已发表的正文');
});

test('按主机判断，嵌套网址、伪域名和含凭据的链接不冒充平台', () => {
  for (const url of ['https://mp.weixin.qq.com.example.org/s/abc', 'https://xhslink.com.example.org/o/abc',
    'https://notweibo.cn/1', 'https://fake-douyin.com/test', 'https://example.org/?next=https://weibo.com/post']) {
    assert.equal(publishedLink(url).platform, '');
  }
  for (const url of ['javascript:https://v.douyin.com/a', 'ftp://weibo.com/a', 'https://u:p@weibo.com/post',
    'https://@weibo.cn/1', 'https://weibo.cn\\@example.org', 'https://example.org/?access_token=sample',
    'https://example.org/#/login?api_key=sample', 'https://example.org/api/image/id?ma=sample']) {
    assert.equal(publishedLink(url).url, '');
    assert.ok(validatePublication({ ...post, url }));
  }
});

test('分享链接去掉公众号会话参数，拦截查询和片段中的凭据，保留普通锚点', () => {
  const clean = 'https://mp.weixin.qq.com/s?__biz=a&mid=12&idx=1&sn=b';
  const tracked = clean + '&pass_ticket=sample&sessionid=sample#rd';
  assert.deepEqual(publishedLink('现场 ' + tracked), { url: clean, text: '现场', platform: 'wechat_article' });
  assert.equal(validatePublication({ ...post, url: tracked }), '');
  assert.equal(publicArticleUrl(tracked), clean);
  assert.equal(reportLink(tracked).href, tracked);
  assert.equal(reportLink('https://news.invalid/#/login?xsec_token=sample'), null);
  for (const suffix of ['?ACCESS%5ftoken=sample', '#/login?api-key=sample', '#token=sample?from=share',
    '#X-Amz-Signature=sample', '?ma=sample', '?id=1&xsec_token=sample', '?next=%2Fread%3Ftoken%3Dsample']) {
    const url = 'https://news.invalid/' + suffix;
    assert.equal(publishedLink(url).url, '');
    assert.equal(validatePublication({ ...post, url }), '请填写不含账号或密码的 HTTP(S) 原文链接，最多 2048 字符');
    assert.ok(validatePublication({ ...post, body: '详情见 ' + url }));
  }
  assert.equal(validatePublication({ ...post, body: '详情见 https://weibo.com，@校园 也会转发。' }), '');
  assert.equal(validatePublication({ ...post, title: '👩‍🎓 校园', body: '详情见 https://news.invalid/a?id=3#time' }), '');
});

test('纯链接无法生成或提交文稿，标题和正文均不得夹带图库占位、隐藏标签或私密链接', () => {
  for (const body of ['【https://news.invalid/a】（HTTPS://news.invalid/b）。', 'https://news.invalid/ \u200d']) {
    assert.equal(validatePublication({ ...post, body }), '请填写正文，不能只有链接');
    assert.equal(publishedDraft('weibo', {}, { body }), null);
  }
  for (const text of ['现场 PHOTO:3', '图 PHOTO:local-3', '内<!-- 注释 -->容', '字\ud800', '字\u007f',
    '详情 https://a:b@news.invalid/', '现场 https://xhslink.com/o/Abc?xsec_token=sample']) {
    assert.ok(validatePublication({ ...post, title: text }));
    assert.ok(validatePublication({ ...post, body: text }));
  }
  assert.equal(publishedDraft('weibo', {}, { body: '前PHOTO:local-3后' }).body, '前后');
});

test('提交校验只接受五个文稿字段，拒绝照片和服务端记录字段', () => {
  const detail = { ...post, id: 1, excerpt: post.body, canRemove: false, publishedOn: '', url: '' };
  assert.ok(validatePublication(detail));
  assert.ok(validatePublication({ ...post, photos: [] }));
  assert.ok(validatePublication({ ...post, id: 1 }));
});

test('长度边界、真实闰日、正文和字段类型均在提交前检查', () => {
  const max = { ...post, title: '文'.repeat(160), body: '字'.repeat(20000), publishedOn: '2024-02-29',
    url: 'https://example.org/'.padEnd(2048, 'a') };
  assert.equal(validatePublication(max), '');
  for (const field of ['title', 'body', 'url']) assert.ok(validatePublication({ ...max, [field]: max[field] + 'a' }));
  for (const publishedOn of ['2025-02-29', '2024-04-31', '2024-1-01', '2024-12-01T10:00', '0000-01-01', null]) {
    assert.ok(validatePublication({ ...post, publishedOn }));
  }
  for (const change of [{ platform: 'unknown' }, { title: '  ' }, { title: 1 }, { body: [] }, { body: '\n' },
    { url: {} }, { url: 'https://example.org/a b' }, { body: '![说明](PHOTO:3)' },
    { body: '<img src="local">' }, { title: '标题\u200b' }, { body: '\u200d' }, { body: '图 /uploads/a' },
    { body: 'data:image/png;base64,abc' },
    { body: 'https://example.org/a' }, { body: '（https://example.org/a）\nhttps://example.org/b。' }]) {
    assert.ok(validatePublication({ ...post, ...change }));
  }
  assert.equal(validatePublication({ ...post, body: '活动详情见 https://example.org/a' }), '');
  assert.equal(validatePublication({ ...post, body: '!['.repeat(10000) }), '');
});

test('只取当前平台交付文案，保留行内话题、正文断行和组合表情', () => {
  const content = { title: '操场开放', markdownText: '👩‍🎓 #校园 欢迎你\n第二行',
    extra: { plainBody: true, hashtags: ['校园', '开放日'] }, pendingTopic: '待确认', photos: [] };
  const xhs = socialNote(content, 'xiaohongshu');
  assert.deepEqual(publishedDraft('xiaohongshu', content, xhs), {
    platform: 'xiaohongshu', title: content.title, body: content.markdownText + '\n\n#开放日',
  });
  const weibo = socialNote(content, 'weibo');
  assert.deepEqual(publishedDraft('weibo', { ...content, markdownText: '旧版本' }, weibo), {
    platform: 'weibo', title: '👩‍🎓 #校园# 欢迎你', body: '👩‍🎓 #校园# 欢迎你\n第二行\n\n#开放日#',
  });
  assert.equal(publishedDraft('weibo', { ...content, markdownText: '', extra: { plainBody: true } }), null);
  const spaced = '首行\n\n\n  第二段';
  assert.equal(publishedDraft('weibo', {}, { body: spaced }).body, spaced);
  const long = '体'.repeat(37) + '🎓欢迎新同学！';
  assert.deepEqual(publishedDraft('weibo', {}, { body: long }), {
    platform: 'weibo', title: '体'.repeat(37) + '🎓', body: long,
  });
});

test('无图笔记和微博收录时保留纯文本分隔行、波浪号和已确认话题', t => {
  useArticleDom(t);
  const content = { title: '# 开放日', markdownText: '欢迎参加~~明天见~~\n\n***\n\n请带学生证',
    photos: [], extra: { plainBody: true, deliveryPhotoIds: [], hashtags: ['校园'] } };
  for (const platform of ['xiaohongshu', 'weibo']) {
    const note = socialNote(content, platform);
    const draft = publishedDraft(platform, content, note);
    assert.equal(draft.body, note.body);
    assert.equal(draft.title, platform === 'weibo' ? '欢迎参加~~明天见~~' : content.title);
    assert.equal(validatePublication(draft), '');
  }
});

test('无标题微博转公众号时，已交付的转义文字不再解析一次', t => {
  useArticleDom(t);
  const content = { title: '', markdownText: '\\# 第一行\n\n\\*\\*原样\\*\\*\n\n\\~\\~保留\\~\\~' };
  const note = socialNote(content, 'weibo');
  assert.equal(note.body, '# 第一行\n\n**原样**\n\n~~保留~~');
  const draft = publishedDraft('weibo', content, note);
  assert.deepEqual(draft, { platform: 'weibo', title: '# 第一行', body: note.body });
  assert.equal(makePublishedWechatDraft(checkPublication(draft).value).formValues.sourceMaterial, note.body);
});

test('无图文案中的括注不触发整篇 Markdown 转换', t => {
  useArticleDom(t);
  const markdownText = '# 现场\n\n~~待定~~\n\n***\n\n[周五](下午场)';
  const content = { title: '', markdownText, extra: { plainBody: true, deliveryPhotoIds: [] } };
  assert.equal(publishedDraft('xiaohongshu', content).body, markdownText);
  const linked = { ...content, markdownText: markdownText + '\n\n[通知](https://example.org/a)' };
  assert.equal(publishedDraft('xiaohongshu', linked).body, markdownText + '\n\n通知 (https://example.org/a)');
});

test('同一配图出现两次时只移除标记，保留原文的分隔行、重复文字和顺序', t => {
  useArticleDom(t);
  const marker = '![现场](PHOTO:3)';
  const markdownText = '# 现场\n\n\n甲' + marker + '乙\n\n***\n\n~~中场~~\n\n甲' + marker + '乙';
  const content = { title: '', markdownText, extra: { plainBody: true } };
  for (const platform of ['weibo', 'xiaohongshu']) {
    const draft = publishedDraft(platform, content);
    assert.equal(draft.body, '# 现场\n\n\n甲乙\n\n***\n\n~~中场~~\n\n甲乙');
    assert.equal(validatePublication(draft), '');
  }
});

// Only the browser DOM is absent in Node. Exercise the app's Markdown parser,
// heading split and plain-text traversal with inert fixture nodes.
function useArticleDom(t) {
  const { load } = createRequire(path.resolve(__dirname, '../../server/package.json'))('cheerio');
  purifier.sanitize = html => {
    const node = item => ({
      nodeType: item.nodeType, tagName: item.tagName?.toUpperCase(), textContent: item.data,
      getAttribute: key => item.attribs[key], childNodes: item.children?.map(node),
    });
    return node(load(html, null, false).root()[0]);
  };
  t.after(() => { delete purifier.sanitize; });
}

test('文章以首标题为准，去除图片、图库链接和隐藏标记，保留相邻文字与普通参考链接', t => {
  useArticleDom(t);
  const markdownText = ['\u200b# **校园开放日**', '操场\u0007向**市民**开\u200b放。', '<!-- mamage-image-group {} -->',
    '![现场](PHOTO:1)', '前![现场](/api/image/1?ma=sample)后', 'https://example.org/api/image/2?ma=sample',
    '[通知](https://example.org/news)'].join('\n\n');
  for (const platform of ['wechat_article', 'press_release', 'report_brief']) {
    assert.deepEqual(publishedDraft(platform, { title: '旧标题', markdownText }), {
      platform, title: post.title, body: post.body + '\n\n前后\n\n通知 (https://example.org/news)',
    });
    assert.equal(publishedDraft(platform, { markdownText: '# 仅标题\n\n![现场](PHOTO:1)' }), null);
  }
  const note = { title: '现场', body: '正文\n\n![现场](PHOTO:2)\n\n<!-- 内部标记 -->\n\n#活动' };
  assert.deepEqual(publishedDraft('xiaohongshu', {}, note), { platform: 'xiaohongshu', title: '现场', body: '正文\n\n#活动' });
  assert.equal(publishedDraft('xiaohongshu', { extra: { plainBody: true } }, note).body, '正文\n\n#活动');
});

test('小红书按终稿页序只收录可见文字，去重并保留一次已确认话题', () => {
  const pages = [
    { kind: 'local', name: '私有报名单.png', id: 'local-secret', size: 212, mime: 'image/png' },
    { kind: 'card', id: 'cover', title: '校园开放日', body: '欢迎报名\r\n第一站 👩‍🎓', theme: 'paper', photoIds: [431] },
    { kind: 'photo', photoId: 432 },
    { kind: 'card', id: 'second', title: '第二站', body: '参观实验室 #体验\nhttps://example.org/a\nPHOTO:431\nblob:sample', theme: 'blue', photoIds: [] },
  ];
  const content = { title: '校园开放日', markdownText: '欢迎报名', pendingTopic: '待确认',
    extra: { plainBody: true, xhsPages: pages, hashtags: ['体验', '开放', 'https://example.org/private'] } };
  const cards = '第一站 👩‍🎓\n\n第二站\n参观实验室 #体验';
  assert.equal(xhsCardText(pages, { title: content.title, body: content.markdownText }), cards);
  const post = publishedDraft('xiaohongshu', content);
  assert.deepEqual(post, { title: content.title, body: '欢迎报名\n\n' + cards + '\n\n#开放', platform: 'xiaohongshu' });
  assert.equal(validatePublication(post), '');
  assert.equal(xhsCardText([null, pages[0], pages[2], { kind: 'card', title: {}, body: 431 }]), '');
});

test('空正文可从标题海报收录，本机图片没有可收录文字，微博不读取小红书图卡', () => {
  const card = { kind: 'card', id: 'a', title: '报名截止', body: '周五 18:00', theme: 'ink', photoIds: [] };
  const content = { title: '', markdownText: '', extra: { plainBody: true, xhsPages: [card] } };
  assert.deepEqual(publishedDraft('xiaohongshu', content), {
    title: '报名截止', body: '报名截止\n周五 18:00', platform: 'xiaohongshu',
  });
  assert.equal(publishedDraft('weibo', content), null);
  content.title = card.title;
  card.body = '';
  assert.equal(publishedDraft('xiaohongshu', content).body, card.title);
  content.extra.xhsPages = [{ kind: 'local', id: 'b', name: '绝不取文件名.jpg', mime: 'image/jpeg', size: 17 }];
  assert.equal(publishedDraft('xiaohongshu', content), null);
});

test('自动分页拆开的正文只出现一次，独立活动卡上的同一地点仍分别保留', () => {
  const pages = [{ kind: 'card', title: '校园开放日', body: '请于周五' },
    { kind: 'card', title: '', body: '下午到场。' }];
  assert.equal(xhsCardText(pages, { body: '请于周五下午到场。' }), '校园开放日');
  const sessions = ['上午场', '下午场'].map(title => ({ kind: 'card', title, body: '报告厅\n\n[报名](https://example.org)' }));
  assert.equal(xhsCardText(sessions), '上午场\n报告厅\n\n报名\n\n下午场\n报告厅\n\n报名');
});

const cardPage = (id, body, fields) => ({ kind: 'card', theme: 'paper', id, title: '', body, photoIds: [], ...fields });

test('图卡清理裸链接时保留紧邻的括注，文件名中的括号随地址移除', () => {
  const pages = [cardPage('a', '报名 https://example.org（限前十名）#活动\n详情 https://example.org/a【仅周五】\nfile:///tmp/海报（终版）内部名单.png')];
  assert.equal(xhsCardText(pages), '报名 （限前十名）#活动\n详情 【仅周五】');
});

test('跨页图片完整移除带括号的授权地址，保留链接文字和图后备注', () => {
  const pages = [
    cardPage('a', '现场![海报](https://example.org/图(1)'),
    cardPage('b', '.png?token=sample)（左图）[报名](/go/a(b(c))?key=sample)', { continuationOf: 'a' }),
  ];
  const content = { title: '开放日', markdownText: '', extra: { plainBody: true, xhsPages: pages } };
  const expected = '现场（左图）报名';
  assert.equal(publishedDraft('xiaohongshu', content).body, expected);
  assert.equal(xhsManuscriptText(pages, content.title, '').body, expected);
  assert.equal(xhsCardText([cardPage('c', String.raw`说明![图](/uploads/a\).png?key=sample)完`)]), '说明完');
});

test('活动场次可用双斜线分隔，协议相对的图片链接仍不转出', () => {
  const pages = [cardPage('a', '上午场//下午场\nA//B\n//cdn.example.org/path?key=private\n//internal/file.png')];
  assert.equal(xhsCardText(pages), '上午场//下午场\nA//B');
});

test('已发稿和选段先拼接跨页单词、链接再清理，回填空笔记保留原始文字', () => {
  const pages = [
    cardPage('a', '在 Cam', { title: '校园开放日', photoIds: [17] }),
    cardPage('b', 'pus 见！\n详情 htt', { continuationOf: 'a' }),
    cardPage('c', 'ps://example.org/a?xsec_to', { continuationOf: 'b' }),
    cardPage('d', 'ken=sample，欢迎 <b>报名</b>', { continuationOf: 'c' }),
  ];
  const title = pages[0].title;
  const body = '在 Campus 见！\n详情 ，欢迎 报名';
  const content = { title, markdownText: '', extra: { plainBody: true, xhsPages: pages } };
  assert.deepEqual(publishedDraft('xiaohongshu', content), { platform: 'xiaohongshu', title, body });
  assert.deepEqual(xhsManuscriptText(pages, title, ''), { title, body });
  const note = xhsNoteText(pages);
  assert.deepEqual(note, { title, text: '在 Campus 见！\n详情 https://example.org/a?xsec_token=sample，欢迎 <b>报名</b>' });
  assert.deepEqual(xhsManuscriptText(pages, note.title, note.text), { title, body });
});

test('续页标记严格校验，换序、插页、改标题或配图不能误合并', () => {
  const a = cardPage('a', '甲');
  const b = cardPage('b', '乙', { continuationOf: 'a' });
  const c = cardPage('c', '丙', { continuationOf: 'b' });
  for (const continuationOf of [null, undefined, 7, {}, '', 'b', 'x/y', 'x'.repeat(129)]) {
    assert.equal(normalizeXhsPages([a, { ...b, continuationOf }]), null);
  }
  assert.equal(normalizeXhsPages([a, { ...b, extra: true }]), null);
  assert.equal(normalizeXhsPages([{ ...a, extra: true }]), null);
  for (const [pages, text] of [
    [[a, b, c], '甲乙丙'], [[b, c, a], '乙丙\n\n甲'], [[a, c], '甲\n\n丙'],
    [[a, { kind: 'photo', photoId: 5 }, b], '甲\n\n乙'],
    [[a, { ...b, title: '下篇' }], '甲\n\n下篇\n乙'],
    [[a, { ...b, photoIds: [2] }], '甲\n\n乙'],
  ]) {
    assert.equal(normalizeXhsPages(pages), pages);
    assert.equal(xhsCardText(pages), text);
    assert.deepEqual(xhsNoteText(pages), { title: '', text });
  }
});

test('相同独立页分别保留，回填只取首张有文字图卡的标题，超出 20 个字素完整留在正文', t => {
  const title = '春'.repeat(18) + '👩🏽‍🎓e\u0301';
  const first = cardPage('a', '签到', { title });
  const pages = [{ kind: 'local', name: '附件' }, cardPage('p', '', { photoIds: [3] }), first, { ...first, id: 'b' }];
  const block = title + '\n签到';
  assert.equal(xhsCardText(pages), block + '\n\n' + block);
  assert.deepEqual(xhsNoteText(pages), { title, text: '签到\n\n' + block });
  assert.deepEqual(xhsNoteText([{ ...first, title: title + '日' }]), { title: '', text: title + '日\n签到' });
  assert.deepEqual(xhsNoteText(pages.slice(0, 2)), { title: '', text: '' });
  t.mock.method(Intl.Segmenter.prototype, 'segment', () => { throw new RangeError(); });
  assert.deepEqual(xhsNoteText([first]), { title, text: first.body });
});
