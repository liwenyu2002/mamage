const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { albumClues, findCandidates, rankCandidates, readCandidate } = require('../lib/activity_candidates');
const { assetValues } = require('../lib/activity_values');

const event = { id: 1, name: '零一大讲堂 · 第 16 期', date: '2026-09-23', albumTitle: '零一大讲堂', sectionName: null };
const url = id => `https://mp.weixin.qq.com/s/activity-${id}`;
function article(id, overrides = {}) {
  return { articleId: id, revisionId: id + 100, title: '零一大讲堂第十六期', url: url(id), channel: '公众号',
    publishedAt: '2026-09-23', summary: '', plainText: '', ...overrides };
}
const ids = result => result.map(item => item.articleId);

const congressName = '共青团北京中关村学院第一次代表大会';
const congress = Object.freeze({ name: '团代会', albumTitle: '2026 团代会', date: null,
  albumDescription: congressName + '胜利召开\n\n7月14日下午，' + congressName + '在学院C7三层大报告厅召开。' });
const report = (id, overrides) => article(id, { title: congressName + '胜利召开', publishedAt: '2026-07-15',
  plainText: '7月14日下午，' + congressName + '召开。', ...overrides });

test('整册简称用描述首行核对正式标题，结合册名年份与导语的月日给出待核对的依据', () => {
  const result = rankCandidates(congress, [
    report(1, { channel: '官网新闻', url: 'https://example.org/news/1' }),
    report(2, { title: '北京中关村学院第1次团代会召开' }),
    report(3, { title: '中国共产主义青年团北京中关村学院第一次代表大会闭幕' }),
    report(4, { publishedAt: '2026-10-14' }),
  ]);
  assert.deepEqual(ids(result).sort(), [1, 2, 3]);
  assert.match(result[0].reason, /相册描述.*7月14日.*后 1 天/);
  assert.doesNotMatch(result[0].reason, /大报告厅/);
  const full = { ...congress, name: congressName + '胜利召开' };
  assert.equal(albumClues(full).date, '2026-07-14');
  assert.deepEqual(ids(rankCandidates(full, [report(1)])), [1]);
});

test('别校、不同期次或其他报道中顺带提及的团代会不借用正文证据', () => {
  const unrelated = [
    '共青团海滨大学第一次代表大会胜利召开', '海滨大学第一次团代会召开', '学院第一次团代会',
    '北京中关村学院团代会', '共青团北京中关村学院第二次代表大会召开',
    '北京中关村学院第一届团代会', '共青团北京中关村学院第一次代表大会第二场分组讨论',
    '北京中关村学院第一次团代会筹备会', '北京中关村学院工作简报',
  ].map((title, i) => report(i + 1, { title }));
  unrelated.push(report(20, { plainText: '7月15日，' + congressName + '召开。' }));
  assert.deepEqual(ids(rankCandidates(congress, unrelated)), []);
  const noDay = { ...congress, albumDescription: congressName + '胜利召开' };
  assert.deepEqual(ids(rankCandidates(noDay, [report(1), report(2, { publishedAt: '2025-07-15' })])), [1]);
  const vague = '我校第一次团代会胜利召开';
  assert.deepEqual(rankCandidates({ ...congress, albumDescription: vague }, [report(1, { title: vague })]), []);
  const another = { ...congress, albumTitle: '2026 海滨大学团代会' };
  assert.equal(albumClues(another).date, null);
  assert.deepEqual(rankCandidates(another, [report(1)]), []);
  assert.deepEqual(ids(rankCandidates({ ...congress, name: '团代会 · 第二场' }, [report(1)])), []);
  assert.deepEqual(ids(rankCandidates({ ...congress, name: '第二次团代会' }, [report(1)])), []);
  assert.deepEqual(ids(rankCandidates({ ...congress, name: '团代会 · 志愿服务论坛' }, [report(1)])), []);
  for (const albumDescription of [null, '团代会', '校园快讯\n' + congress.albumDescription]) {
    assert.deepEqual(ids(rankCandidates({ ...congress, albumDescription }, unrelated)), []);
  }
});

test('描述只补缺失的日期和同主题标题，保留具体场次，忽略相册随笔和分区外信息', () => {
  const title = '松涛大学第八届青年创意节';
  const festival = { name: '2025 青年创意节', albumDescription: title + '顺利举行\n9月23日，' + title + '举行。' };
  const rows = ['松涛大学第8届青年创意节开幕', '松涛大学第九届青年创意节', '滨海大学第八届青年创意节'].map(
    (name, i) => article(i + 1, { title: name, publishedAt: '2025-09-24' }));
  assert.deepEqual(ids(rankCandidates(festival, rows)), [1]);
  assert.equal(albumClues(festival).date, '2025-09-23');
  const confirmed = { ...festival, date: '2025-05-01' };
  assert.equal(albumClues(confirmed).date, confirmed.date);
  assert.deepEqual(rankCandidates(confirmed, rows), []);
  for (const section of [{ sectionId: 11 }, { sectionName: '开幕式' }]) {
    assert.equal(albumClues({ ...congress, ...section }).date, null);
    assert.deepEqual(rankCandidates({ ...congress, ...section }, [report(1)]), []);
  }
  const dated = { ...event, date: null, albumDescription: '活动时间：2026-09-23' };
  assert.equal(albumClues(dated).date, '2026-09-23');
  const plain = { ...event, albumDescription: '整理了零一大讲堂的照片，供大家下载。' };
  assert.deepEqual(ids(rankCandidates(plain, [article(1)])), [1]);
});

test('正文、摘要、标题可分别提供证据，区分举办日、预告和迟发回顾', () => {
  const rows = [
    article(1, { title: '创业企业的财务底层逻辑', publishedAt: '2026-10-10',
      plainText: '9 月 23 日，雷江在第十六期零一大讲堂分享财务实务。' }),
    article(2, { title: '讲座预告', summary: '零一大讲堂（第１６期）', publishedAt: '2026-09-20' }),
    article(3, { title: '第十六期零一大讲堂', plainText: '活动时间：2026-09-23，报名截止：9月18日。' }),
    article(4, { title: '第十三期零一大讲堂', plainText: '下次预告：第十六期零一大讲堂' }),
    article(5, { title: '零一大讲堂' }),
    article(6, { title: '零一大讲堂 第116期' }),
    article(7, { title: '零一大讲堂 第十六届' }),
  ];
  const result = rankCandidates(event, rows, new Set());
  assert.deepEqual(ids(result), [3, 1, 2]);
  assert.match(result[1].reason, /正文.*零一大讲堂.*16期.*9月23日.*17.*天/);
  assert.match(result[2].reason, /摘要.*前.*3.*天/);
  assert.equal(result[1].summary, rows[0].plainText);
  assert.deepEqual(Object.keys(result[0]).sort(), ['articleId', 'channel', 'publishedAt', 'reason', 'revisionId', 'summary', 'title', 'url']);
});

test('按期次区分系列，允许具体环节或相册补足系列名，不能靠期号或相册名跨场匹配', () => {
  const rows = [article(1), article(2, { title: '零一大讲堂第13期' }), article(3, { title: '名家讲堂第十六期' })];
  assert.deepEqual(ids(rankCandidates({ ...event, name: '第十六期' }, rows)), [1]);
  assert.deepEqual(ids(rankCandidates({ ...event, name: '零一大讲堂', sectionName: '第十三期' }, rows)), [2]);
  assert.deepEqual(rankCandidates({ ...event, name: '第十六期', albumTitle: null }, rows), []);
  assert.deepEqual(rankCandidates({ ...event, name: '北纬诺贝巅峰对话', albumTitle: 'ICAIS 2026' },
    [article(4, { title: 'ICAIS 2026 大会开幕' })]), []);
  assert.deepEqual(ids(rankCandidates({ ...event, name: '零一大讲堂 第一百零六期' }, [
    article(5, { title: '零一大讲堂 Vol.106' }), article(6, { title: '零一大讲堂第十六期' }),
  ])), [5]);
});

test('复合活动名允许主副标题分开出现，缺少分场主题的整场报道不入选', () => {
  const session = { ...event, name: 'ICAIS 2026 · 北纬诺贝巅峰对话', albumTitle: 'ICAIS 2026' };
  const rows = [
    article(1, { title: '北纬诺贝巅峰对话 @ICAIS 2026' }),
    article(2, { title: 'ICAIS 2026 圆满举行', plainText: '北纬诺贝巅峰对话邀请了科学家。' }),
    article(3, { title: 'ICAIS 2026 大会开幕' }),
    article(4, { title: '其他论坛的北纬诺贝巅峰对话' }),
  ];
  assert.deepEqual(ids(rankCandidates(session, rows)), [1, 2]);
});

const dialogue = { name: 'North Latitude Dialogue北纬诺贝巅峰对话', date: event.date };
const hall = { name: 'ICAIS 主会场-会务拍摄', date: event.date };
const festival = { name: '才聚中关村 社会实践嘉年华', date: event.date };
const coverage = (title, plainText = '') => article(1, { title, plainText });

const district = { name: '唐超区长', albumTitle: '唐超区长', date: '2026-04-13' };
const teacher = { name: '刘震老师', date: district.date };
const visit = '4月13日下午，北京中关村学院邀请海淀区副区长的唐超老师走进课堂。';
const talk = '4月13日，北京中关村学院院长刘震出席座谈会。';
const campusNews = (plainText, overrides) => article(1, { title: '校园动态', publishedAt: '2026-04-16', plainText, ...overrides });

test('整册人名称谓仅作待核对候选，原名优先，观察库允许活动后发稿', async t => {
  const { db, add } = monitor(t);
  add(1, { title: '校园动态', text: visit, time: '2026-04-16T10:00:00+08:00' });
  add(2, { title: '唐超区长来访', time: '2026-04-17T10:00:00+08:00' });
  const result = await findCandidates(db, '1:2', district);
  assert.deepEqual(ids(result), [2, 1]);
  assert.match(result[0].reason, /标题提及“唐超区长”/);
  assert.match(result[1].reason, /正文.*副区长的唐超老师.*待核对.*4月13日.*后 3 天/);
  assert.deepEqual(ids(await findCandidates(db, '1:2', district, new Set([url(1)]))), [2]);
  assert.deepEqual(ids(rankCandidates(district, [campusNews('4月13日下午，北京中关村学院…海淀区副区长的唐超老师…')])), [1]);
  const [item] = rankCandidates(teacher, [campusNews(talk)]);
  assert.match(item.reason, /正文.*院长刘震.*待核对.*4月13日/);
  assert.deepEqual(ids(rankCandidates({ ...teacher, name: '陈晓明老师' },
    [campusNews('2026年4月13日，院长陈晓明主持座谈会。')])), [1]);
});

test('称谓补召回要求正文同句同日，不借用发稿、摘要、其他场次或署名', () => {
  for (const row of [
    campusNews('北京中关村学院院长刘震出席。', { publishedAt: district.date, summary: talk }),
    campusNews('4月13日举办活动。院长刘震参加另一次座谈。'),
    campusNews('4月13日举办活动\n院长刘震参加另一次座谈。'),
    campusNews('4月13日开幕，4月14日院长刘震出席。'),
    campusNews('4月13日，刘震发言。'), campusNews('4月13日，院长刘震宇发言。'),
    campusNews('4月13日，刘震同学和院长王明发言。'),
    campusNews('4月13日，编辑：院长刘震。'), campusNews('4月13日活动现场，摄影｜院长刘震。'),
    campusNews('4月13日活动纪实 文 | 院长刘震。'), campusNews('发布时间：4月13日，院长刘震主讲。'),
    campusNews('报名截止：4月13日，院长刘震主讲。'), campusNews('往期报道\n推荐阅读\n' + talk),
    campusNews('2025年' + talk), campusNews(talk, { publishedAt: '2026-04-12' }), campusNews(talk, { publishedAt: null }),
    campusNews(talk.replace('13日', '14日')), campusNews(talk, { summary: '活动时间：4月14日' }),
    campusNews(talk, { title: '讲座预告' }), campusNews(talk, { title: '4月14日座谈会举行' }),
  ]) assert.deepEqual(rankCandidates(teacher, [row], undefined, { captureDays: ['2026-04-14'] }), [], row.plainText);
  for (const text of ['4月13日，唐超老师出席。', '4月13日，院长唐超出席。', '4月13日，副区长王明和唐超老师出席。',
    '4月13日，海淀区副区长唐超然讲话。', '4月13日，撰稿：海淀区副区长的唐超老师。']) {
    assert.deepEqual(rankCandidates(district, [campusNews(text)]), [], text);
  }
});

test('双语整册优先原名，只以标题中完整中文长名补召回，不截断跨语言复合活动', () => {
  const title = '教育何为？| 北纬诺贝巅峰对话 @ICAIS 2026 Day 2';
  const result = rankCandidates(dialogue, [
    coverage(title), article(2, { title: dialogue.name }),
    article(3, { title: '2026 文字季｜北纬诺贝巅峰对话', plainText: '9月23日举行。' }),
  ]);
  assert.deepEqual(ids(result), [2, 3, 1]);
  assert.match(result[0].reason, /North Latitude Dialogue/);
  assert.match(result[2].reason, /标题.*北纬诺贝巅峰对话/);
  assert.deepEqual(rankCandidates(dialogue, [
    coverage('香港青年大会暨北纬诺贝科学巅峰对话', '北纬诺贝巅峰对话曾在京举办。'),
    coverage('香港青年大会暨北纬诺贝巅峰对话', '11月1日举办'),
    coverage('大会综述', '9月23日，北纬诺贝巅峰对话举行。'),
    coverage('北纬诺贝巅峰对话 @ICAIS 2025 Day 2'), coverage('北纬诺贝巅峰对话活动预告'),
  ]), []);
  for (const prefix of ['ICAIS ', 'ICAIS 2026 · ', 'Global Youth Forum', 'North Latitude Dialogue · ']) {
    assert.deepEqual(rankCandidates({ ...dialogue, name: prefix + '北纬诺贝巅峰对话' },
      [coverage('北纬诺贝巅峰对话')]), []);
  }
  assert.equal(rankCandidates({ ...dialogue, name: 'Green Ocean Forum深海生态青年论坛' },
    [coverage('深海生态青年论坛在海边举办')]).length, 1);
});

test('主会场仅采信当届大会报道或有明确归属的圆桌和主旨，不从嘉宾履历取年份', () => {
  const rows = [
    ['第二届科学家大会（ICAIS 2026）开幕'],
    ['ICAIS 2026国际科学家大会圆满落幕'],
    ['ICAIS 2026 大会综述'],
    ['圆桌实录 @ ICAIS 2026', 'ICAIS 2026大会举办高端圆桌。9月23日，大会（ICAIS）主会场迎来嘉宾。'],
    ['智能的疆域｜高端圆桌 @ICAIS 2026', '科学家大会（ICAIS 2026）开幕环节举行圆桌论坛。'],
    ['科学探索 @ICAIS 2026', '在ICAIS 2026国际科学家大会上，2025年获奖者带来主旨分享。'],
    ['脑机接口 @ICAIS 2026', 'ICAIS 2026科学家大会上，嘉宾带来主旨报告。'],
    ['协作 @ ICAIS 2026 Day 2', 'ICAIS 2026大会上，嘉宾发表主旨演讲。'],
    ['ICAIS 2026 主会场高端圆桌'],
  ].map(([title, plainText], i) => article(i + 1, { title, plainText }));
  const result = rankCandidates(hall, rows);
  assert.deepEqual(ids(result).sort(), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(result.find(row => row.articleId === 6).reason, /ICAIS 2026.*正文.*主旨分享/);
  assert.equal(rankCandidates({ ...hall, name: 'OCEAN 主会场' }, [coverage('OCEAN 2026 闭幕')]).length, 1);
});

test('会场名在正文顺带出现、其他场次、预告、非独立缩写或其他年份不能证明主会场', () => {
  const mention = 'ICAIS主会场也有活动。ICAIS 2026大会上，嘉宾带来主旨报告。';
  const rows = ['ICAISLAND 2026开幕', 'XICAIS 2026开幕', 'ICAIS 20260开幕', 'ICAIS 大会开幕',
    'ICAIS 2025开幕', 'ICAIS 2026分会场开幕', 'ICAIS 2026分论坛主旨演讲', 'ICAIS 2026大会暨企业家开放日',
    'ICAIS 2026大会开幕直播预告', 'ICAIS 2026大会开幕报名', '青年对话 @ICAIS 2026 分论坛',
    '校园新闻', '青年代表亮相 ICAIS 2026', 'ICAIS 2026大会花絮', 'ICAIS 2026开幕在即',
    '巅峰对话 @ICAIS 2026', 'ICAIS 2026大会主旨报告（青年分会）',
  ].map(title => coverage(title, mention));
  rows.push(coverage('青年分享 @ICAIS 2026', 'ICAIS 2026大会分论坛上发表主旨演讲。'),
    coverage('青年分享 @ICAIS 2026', 'ICAIS 2026大会开幕。另一个论坛上发表主旨演讲。'),
    coverage('青年分享 @ICAIS 2026', 'ICAIS 2025大会上发表主旨演讲。'),
    coverage('圆桌实录 @ICAIS 2026', 'ICAIS 2026分会场举办圆桌。'),
    coverage('圆桌实录 @ICAIS 2026', 'ICAIS 2026高端圆桌。另一个峰会的主会场在海边。'),
    coverage('圆桌实录 @ICAIS 2026', '另一场大会开幕式上举行圆桌。'),
    coverage('ICAIS 2026大会开幕', '9月24日举行。'),
    coverage('青年分享 @ICAIS 2026', '校园交流。\n往期回顾\n' + mention));
  for (const row of rows) assert.deepEqual(rankCandidates(hall, [row]), [], row.title);
});

test('整册题头、正文同日和完整副题两段缺一不可，不能从摘要或推荐栏拼接', () => {
  const title = '“才聚中关村·实践育新锐”活动圆满举行';
  const text = '9月23日，实习活动举行。嘉年华现场，同学们参加社会实践。';
  const [item] = rankCandidates(festival, [coverage(title, text)]);
  assert.match(item.reason, /标题.*才聚中关村.*正文.*社会实践.*嘉年华.*9月23日/);
  assert.deepEqual(rankCandidates(festival, [
    coverage('“才聚中关·实践育新锐”', text), coverage('实践育新锐', '才聚中关村。' + text),
    coverage(title, '9月23日，社会实践活动举行。'), coverage(title, '9月23日，实习实践嘉年华举行。'),
    coverage(title, '9月23日，社会服务与教学实践嘉年华举行。'),
    coverage(title, '社会实践嘉年华举行。'), coverage(title, '9月24日，社会实践嘉年华举行。'),
    coverage(title, '9月23日开展社会实践。9月24日举办嘉年华。'),
    coverage(title, '9月23日，社会实践。\n推荐阅读\n嘉年华'), article(2, { title, summary: text }),
  ]), []);
  assert.equal(rankCandidates({ ...festival, name: '星光映山河 天文观测体验营' },
    [coverage('星光映山河·仰望星空', '9月23日，体验营组织天文观测。')]).length, 1);
});

test('补召回仅限有明确日期、无具体分区、无正式描述标题和期次约束的整册', () => {
  for (const [album, row] of [[dialogue, coverage('北纬诺贝巅峰对话')], [hall, coverage('ICAIS 2026开幕')],
    [district, campusNews(visit)], [teacher, campusNews(talk)],
    [festival, coverage('才聚中关村·实践育新锐', '9月23日，嘉年华开幕，社会实践启动。')]]) {
    for (const change of [{ date: null }, { dateFromDescription: true }, { sectionId: 7 }, { sectionName: '开幕式' },
      { albumDescription: album.name + '圆满举行' }, { name: album.name + '第二场' }, { albumTitle: '第三届专题' }]) {
      assert.deepEqual(rankCandidates({ ...album, ...change }, [row]), [], JSON.stringify(change));
    }
  }
});

test('正文末尾的往期推荐既不能证明本场，也不应覆盖本场的期次', () => {
  const rows = [
    article(1, { title: '校园招聘会', plainText: '岗位介绍\n推荐阅读：零一大讲堂第16期' }),
    article(2, { plainText: '本期嘉宾分享财务实务。\n往期回顾\n零一大讲堂第13期' }),
  ];
  const result = rankCandidates(event, rows);
  assert.deepEqual(ids(result), [2]);
  assert.equal(result[0].summary, '本期嘉宾分享财务实务。');
});

test('同名异日、年份和届次冲突均拦截，发布日期本身不当作活动日', () => {
  const forum = { ...event, name: '北纬诺贝巅峰对话（第二届）' };
  const title = '第2届北纬诺贝巅峰对话';
  const rows = [
    article(1, { title, summary: '3月28日举行' }),
    article(2, { title, plainText: '2025年9月23日召开' }),
    article(3, { title: '第三届北纬诺贝巅峰对话' }),
    article(4, { title: title + ' 2025' }),
    article(5, { title, publishedAt: '2026-09-26', plainText: '9月26日发布。活动于2026/9/23举行。' }),
    article(6, { title: '9月24日 ' + title, plainText: '上期回顾：9月23日' }),
    article(7, { title, plainText: '9月23日报名截止，活动时间：9月24日' }),
    article(8, { title, plainText: '活动时间：9月24日。9月23日在校园内领取入场券。' }),
  ];
  assert.deepEqual(ids(rankCandidates(forum, rows)), [5]);
});

test('日期未知时仍要求具体主题，不能靠通用词、词片段、期次或发布日期召回', () => {
  const bare = { ...event, date: null, albumTitle: null };
  for (const name of ['校园活动', '2026 年学术交流会', '第十六期讲座', '大学生工作会议', '活动现场', '嘉宾合影', '主会场', '论坛', '2026', '']) {
    assert.deepEqual(rankCandidates({ ...bare, name }, [article(1, { title: name + '圆满举行' })]), []);
  }
  const rows = [article(1, { title: 'ＩＣＡＩＳ 2026 开幕', publishedAt: null }),
    article(2, { title: 'ICAIS 2025 开幕' }), article(3, { title: 'ICAISLAND 2026' }),
    article(4, { title: 'Welcome to ICAIS 2026' }), article(5, { title: 'ICAIS 开幕', publishedAt: '2025-08-20' }),
    article(6, { title: '大会报道', plainText: 'ICAIS 2025 在京召开' })];
  assert.deepEqual(ids(rankCandidates({ ...bare, name: 'ICAIS 2026' }, rows)).sort(), [1, 4]);
});

test('先规范网址再排除和择优去重，同标题不同链接保留，排序稳定且不修改入参', () => {
  const rows = Object.freeze([
    article(1, { title: '讲堂预告', plainText: '零一大讲堂第16期', url: url(2) + '#from' }),
    article(2), article(3, { url: url(3) + '#history' }), article(4, { url: '无效网址' }),
    article(5, { url: url(5) + '#from' }), article(6, { revisionId: 0 }), article(7, { title: ' ' }),
  ].map(Object.freeze));
  const excluded = new Set([url(3)]);
  const result = rankCandidates(event, rows, excluded);
  assert.deepEqual(ids(result).sort(), [2, 5]);
  assert.deepEqual(result.map(item => item.url).sort(), [url(2), url(5)]);
  assert.deepEqual(rankCandidates(event, [...rows].reverse(), excluded), result);
  assert.deepEqual([...excluded], [url(3)]);
  assert.equal(rankCandidates(event, Array.from({ length: 60 }, (_, i) => article(i + 1))).length, 20);
});

test('受信报道以独立 SHA-256 键返回，按规范网址排除、去重并稳定排序', () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const external = { reportKey: a, title: congressName, publishedAt: '2026-07-15', summary: '活动要点',
    channel: '其他', url: 'https://example.org/news/1' };
  const rows = [
    { ...external, channel: '官网新闻', url: external.url + '?utm_source=test' },
    { ...external, reportKey: b, url: 'https://example.org/news/2' },
    { ...external, reportKey: 'c'.repeat(64), url: external.url + '#share' },
    ...[null, 'a'.repeat(63), 'z'.repeat(64), 'A'.repeat(64), [a]].map((reportKey, i) => ({
      ...external, reportKey, url: 'https://example.org/bad/' + i,
    })),
    { ...report(3), reportKey: b }, { ...external, intelId: 1, version: a, url: 'https://example.org/bad/mixed' },
  ];
  const result = rankCandidates(congress, rows);
  assert.deepEqual(result.map(item => item.reportKey), [a, b]);
  assert.deepEqual(result[0], { ...external, reason: result[0].reason });
  assert.match(result[0].reason, /第1次/);
  assert.deepEqual(rankCandidates(congress, rows.reverse()), result);
  assert.deepEqual(rankCandidates(congress, rows, new Set([external.url])), result.slice(1));
});

test('纯匹配保留其他渠道，忽略损坏的记录，原因由证据重新生成', () => {
  const items = rankCandidates(event, [
    article(1, { channel: '官网新闻', url: 'https://example.org/news/1?utm_source=share', reason: '虚构依据' }),
    article(2, { publishedAt: '2026-02-29' }),
    article(3, { articleId: Number.MAX_SAFE_INTEGER + 1 }),
  ]);
  assert.deepEqual(ids(items), [1]);
  assert.equal(items[0].channel, '官网新闻');
  assert.equal(items[0].url, 'https://example.org/news/1');
  assert.doesNotMatch(items[0].reason, /虚构依据/);
});

// 只在内存构造观察库的必要列。执行原查询，确保两个入口都校验当前版本及其文章归属。
function monitor(t) {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-01T00:00:00+08:00'));
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE wechat_monitor_articles (id INTEGER PRIMARY KEY, scope_key TEXT, title TEXT,
      source_url TEXT, published_at INTEGER, current_revision_id INTEGER);
    CREATE INDEX ix_wechat_monitor_article_scope ON wechat_monitor_articles(scope_key, published_at, id);
    CREATE TABLE wechat_monitor_revisions (id INTEGER PRIMARY KEY, article_id INTEGER, plain_text TEXT);
  `);
  const insert = sqlite.prepare('INSERT INTO wechat_monitor_articles VALUES (?, ?, ?, ?, ?, ?)');
  const version = sqlite.prepare('INSERT INTO wechat_monitor_revisions VALUES (?, ?, ?)');
  const calls = [];
  return {
    add(id, { scope = '1:2', title = '零一大讲堂第十六期', source = url(id), time = '2026-09-23T00:00:00+08:00',
      text = '活动要点', owner = id, revision = id + 100 } = {}) {
      insert.run(id, scope, title, source, Date.parse(time), revision);
      version.run(id + 100, owner, text);
    },
    version, calls,
    revise(id, revision, text) {
      version.run(revision, id, text);
      sqlite.prepare('UPDATE wechat_monitor_articles SET current_revision_id = ? WHERE id = ?').run(revision, id);
    },
    db: { async query(sql, params) {
      assert.match(sql, /^\s*SELECT\b/i);
      const rows = sqlite.prepare(sql).all(...params);
      calls.push({ sql, count: rows.length });
      return [rows];
    } },
  };
}

test('列表与单条校验只读取同空间、当前且归属正确的版本，返回相同快照', async t => {
  const { db, add, version } = monitor(t);
  add(1, { source: url(1).replace('https:', 'http:') + '#share', text: '9月23日，\n 举办讲座。' });
  version.run(99, 1, '历史版本');
  add(2, { scope: '1:3' });
  add(3, { scope: '2:2' });
  add(4, { owner: 1 });
  add(5, { revision: null });
  add(6, { time: '2026-12-02T00:00:00+08:00' });
  add(7, { source: '无效链接' });
  add(8, { source: 'https://example.org/s/other' });
  const [candidate, ...rest] = await findCandidates(db, '1:2', event, new Set());
  assert.deepEqual(rest, []);
  assert.deepEqual(candidate, { articleId: 1, revisionId: 101, title: '零一大讲堂第十六期', url: url(1),
    channel: '公众号', publishedAt: '2026-09-23', summary: '9月23日， 举办讲座。', reason: candidate.reason });
  const current = await readCandidate(db, '1:2', 1, 101);
  assert.ok(current.reason);
  assert.deepEqual({ ...current, reason: candidate.reason }, candidate);
  assert.deepEqual(await findCandidates(db, '1:2', event, new Set([url(1)])), []);
  for (const [id, revision] of [[1, 99], [1, 102], [2, 102], [3, 103], [4, 104], [5, 105], [6, 106], [7, 107], [8, 108], [0, 101], [1, null]]) {
    assert.equal(await readCandidate(db, '1:2', id, revision), null);
  }
});

test('观察库列表和复核都截掉独立的推荐栏，保留正文里提到往期回顾的普通句子', async t => {
  const { db, add } = monitor(t);
  const lead = '往期回顾中提到的嘉宾，再次受邀参加零一大讲堂第十六期。';
  add(1, { title: '嘉宾分享', text: lead + '\r\n【往期推荐】\r\n7月16日，零一大讲堂第十三期' });
  add(2, { title: '校园招聘会', text: '岗位介绍\n相关阅读：零一大讲堂第16期' });
  const result = await findCandidates(db, '1:2', event);
  assert.deepEqual(ids(result), [1]);
  assert.equal(result[0].summary, lead);
  assert.equal((await readCandidate(db, '1:2', 1, 101)).summary, lead);
});

test('按北京时间包含前14天至后30天的完整自然日，纯匹配与召回边界一致', async t => {
  const { db, add } = monitor(t);
  const days = ['2026-09-08', '2026-09-09', '2026-10-23', '2026-10-24'];
  days.forEach((day, i) => add(i + 1, { time: day + (i % 2 ? 'T00:00:00+08:00' : 'T23:59:59.999+08:00') }));
  const result = await findCandidates(db, '1:2', event);
  assert.deepEqual(result.map(row => row.publishedAt), days.slice(1, 3));
  assert.deepEqual(ids(rankCandidates(event, days.map((publishedAt, i) => article(i + 1, { publishedAt })))), [2, 3]);
});

test('列表返回后文章更新，按旧版本复核失效，新版本可直接通过资料字段校验', async t => {
  const { db, add, revise } = monitor(t);
  add(1, { title: '零一大讲堂第16期' + '讲座'.repeat(140) });
  const [shown] = await findCandidates(db, '1:2', event);
  revise(1, 201, '更新后的要点' + '介绍'.repeat(200));
  assert.equal(await readCandidate(db, '1:2', shown.articleId, shown.revisionId), null);
  const current = await readCandidate(db, '1:2', 1, 201);
  assert.equal(current.revisionId, 201);
  assert.match(current.summary, /^更新后的要点/);
  const { articleId, revisionId, reason, ...fields } = current;
  assert.deepEqual(assetValues(current), fields);
});

test('无日期也限量读正文和结果，无有效线索不查库', async t => {
  const { db, add, calls } = monitor(t);
  for (let i = 1; i <= 350; i++) add(i, { text: '正文'.repeat(2000) });
  assert.deepEqual(await findCandidates(db, '1:2', { ...event, name: '活动现场', albumTitle: null }), []);
  assert.equal(calls.length, 0);
  const result = await findCandidates(db, '1:2', { ...event, date: null });
  assert.equal(result.length, 20);
  assert.ok(result.every(row => row.summary.length <= 240 && !('plainText' in row)));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].count <= 200);
  assert.match(calls[0].sql, /SUBSTR\(r\.plain_text,\s*1,\s*\d+\)/i);
});

test('描述日期让本地观察库按历史活动日限量召回，同名异日和正文后段不作证', async t => {
  const { db, add, calls } = monitor(t);
  add(1, { title: congressName, time: '2026-07-15T00:01:00+08:00', text: '7月14日下午，大会召开。' });
  add(2, { title: congressName, time: '2026-07-16T00:01:00+08:00', text: '7月15日上午，大会召开。' });
  for (let i = 3; i <= 350; i++) add(i, { title: '校园资讯' });
  const result = await findCandidates(db, '1:2', congress);
  assert.deepEqual(ids(result), [1]);
  assert.match(result[0].reason, /相册描述.*2026-07-14/);
  assert.equal(calls[0].count, 2);
  assert.deepEqual(await findCandidates(db, '1:2', congress, new Set([url(1)])), []);
  assert.deepEqual(rankCandidates(event, [article(1, { title: '学院动态', plainText: '字'.repeat(2000) + '零一大讲堂第十六期' })]), []);
});

test('高发稿量时优先读活动日前后的文章，不让较远日期挤掉预告和当日报道', async t => {
  const { db, add, calls } = monitor(t);
  add(1);
  add(2, { time: '2026-09-20T12:00:00+08:00' });
  for (let i = 3; i <= 550; i++) {
    add(i, { title: '其他文章', time: i % 2 ? '2026-10-22T00:00:00+08:00' : '2026-09-10T00:00:00+08:00' });
  }
  assert.deepEqual(ids(await findCandidates(db, '1:2', event)), [1, 2]);
  assert.ok(calls.reduce((sum, call) => sum + call.count, 0) <= 200);
});

test('只有年份时按活动名里的年份取历史记录，允许跨年发布', async t => {
  const { db, add } = monitor(t);
  const title = '北纬诺贝巅峰对话回顾';
  add(1, { title, time: '2025-12-25T00:00:00+08:00' });
  add(2, { title, time: '2026-01-03T00:00:00+08:00' });
  for (let i = 3; i <= 250; i++) add(i, { title });
  const result = await findCandidates(db, '1:2', { ...event, name: '北纬诺贝巅峰对话 2025', date: null });
  assert.deepEqual(ids(result), [2, 1]);
});

test('系列赛合集从同一句核对相册说明中的杯名、届次、赛种和举办日', () => {
  const album = { name: '新生杯比赛', albumTitle: '新生杯比赛', date: '2026-11-07',
    albumDescription: '【第一届“启程杯”羽毛球迎新赛】\n欢迎报名。' };
  const section = '03 “启程杯”羽毛球 2026年11月7日下午，北京中关村学院第一届“启程杯”羽毛球赛在体育馆开拍。';
  const story = (id, text, extra) => article(id, { title: '2026迎新系列赛圆满收官', publishedAt: '2026-11-20',
    summary: '10月16日台球新生杯开赛。', plainText: '10月24日第三届“金石杯”足球赛开赛。' + text, ...extra });
  const results = rankCandidates(album, [
    story(1, section),
    story(2, section.replace('羽毛球赛', '篮球赛')),
    story(3, section.replace('第一届', '第二届')),
    story(4, section.replaceAll('启程杯', '新锐杯')),
    story(5, '11月7日举行台球赛。' + section.replace('7日', '8日')),
    story(6, section.replace('7日下午，', '7日。')),
    story(7, section, { title: '比赛预告' }),
    story(8, section, { publishedAt: '2026-11-06' }),
    story(9, '新生杯比赛于11月7日举办。'),
  ]);
  assert.deepEqual(ids(results), [1]);
  assert.match(results[0].reason, /启程杯.*羽毛球.*11月7日/);
  for (const override of [{ sectionId: 7 }, { date: null }, { albumDescription: '' }, { name: '迎新晚会' }]) {
    assert.deepEqual(rankCandidates({ ...album, ...override }, [story(1, section)]), []);
  }
});

test('年份和通用赛事名不够区分不同学校的比赛', () => {
  const match = article(1, { title: '2026人大新生足球赛', publishedAt: '2026-11-12' });
  assert.deepEqual(rankCandidates({ name: '2026新生足球赛' }, [match]), []);
  assert.deepEqual(ids(rankCandidates({ name: '2026人大新生足球赛' }, [match])), [1]);
});
