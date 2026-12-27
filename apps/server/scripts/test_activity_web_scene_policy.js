const test = require('node:test');
const assert = require('node:assert/strict');
const { albumContext, supportFor } = require('../lib/activity_web_context');
const { buildQuery, verificationTarget, assess } = require('../lib/activity_web_policy');

const event = { organization: '海岚大学', name: '云帆', date: '2026-06-01' };
const photos = [1, 2].map(id => ({
  id, thumbUrl: 'thumb-' + id, day: null, ocrText: '云帆智能制造论坛\n来访人员签到表',
}));
const context = albumContext(photos);
const lead = '2026年6月1日，海岚大学师生走访云帆科技';
const report = {
  title: '访企拓岗，走进智能制造一线', publishedAt: '2026-06-02',
  plainText: lead + '。双方就实习岗位和联合培养交换意见。',
};
const { signals } = supportFor(context, report.plainText, [], event.date, [1, 2]);

function check({ activity = event, row = {}, evidence = lead, support = signals, groupVerified = false } = {}) {
  return assess(activity, [], { ...report, ...row }, { index: 0, sameEvent: true, evidence },
    support, { groupVerified });
}

test('两张无拍摄日的缩图可按登记日和学校检索，两字简称与重复 OCR 不进入查询或核验目标', () => {
  assert.deepEqual(context.recurring, ['云帆智能制造论坛']);
  const activity = { ...event, ocrText: photos[0].ocrText };
  for (const round of [0, 1, 2, 3]) {
    assert.match(buildQuery(activity, [report], round, context), /^海岚大学 2026年6月1日 (?:活动|现场|报道|新闻|论坛)$/);
  }
  assert.deepEqual(verificationTarget(activity), { name: '活动', organization: event.organization, date: event.date });
});

test('两字简称不能绕过独立缩图数量、整册日期和单张拍摄日期校验', () => {
  const otherDay = '2026-06-02';
  for (const sample of [
    undefined, albumContext(photos.slice(0, 1)), albumContext([photos[0], { ...photos[0], id: 2 }]),
    albumContext(photos, otherDay), albumContext([photos[0], { ...photos[1], day: otherDay }]),
  ]) assert.equal(buildQuery(event, [], 0, sample), '');
  assert.equal(buildQuery({ ...event, name: '活动现场' }, [], 0, context), '');
});

test('缺少登记日或机构、无效日期和不安全字段均不检索也不采信同场线索', () => {
  for (const change of [
    { date: null }, { organization: '' }, { date: '2026-02-30' }, { name: '内部' },
    { organization: '海岚大学 site:example.org' }, { sectionName: '内部合照' },
  ]) {
    const activity = { ...event, ...change };
    assert.equal(buildQuery(activity, [], 0, context), '', JSON.stringify(change));
    assert.equal(check({ activity }), null, JSON.stringify(change));
  }
});

function assertSuspected(result) {
  assert.ok(result);
  assert.deepEqual(Object.keys(result), ['reason']);
  assert.match(result.reason, /疑似同场/);
  assert.doesNotMatch(result.reason, /本册匹配|刊用|采用|原图|确认同场/);
}

test('正文连续写明日期、机构和走访行动，两张场景相似照片仅支持疑似同场', () => {
  assert.equal(signals.scenePhotos, 2);
  assert.equal(signals.photos, 0);
  assertSuspected(check());
  assertSuspected(check({ row: { publishedAt: null } }));
});

test('两字简称遇公众号多行短标题，按首句走访日期区分三张同图与三张相似配图', () => {
  const album = albumContext([...photos, { id: 3, thumbUrl: 'thumb-3' }]);
  const ids = [1, 2, 3];
  const banner = '访企拓岗\n走进智能制造一线\n校企合作\n实践纪实\n';
  const visit = lead.slice(5);
  const body = (evidence = visit, prefix = banner) => prefix + evidence + '。双方就实习岗位交换意见。';
  const plainText = body();
  const exact = supportFor(album, plainText, ids, event.date).signals;
  const similar = supportFor(album, plainText, [], event.date, ids, null, true).signals;
  const verify = (support, evidence = visit, prefix) =>
    check({ support, evidence, row: { plainText: body(evidence, prefix) } });
  assert.match(verify(exact).reason, /本册匹配 3 张配图/);
  assert.equal(verify(supportFor(album, plainText, [1, 2], event.date).signals), null);
  assert.equal(similar.similarPhotos, 3);
  const hit = verify(similar);
  assertSuspected(hit);
  assert.match(hit.reason, /3 个不同画面分别与本册照片高度相似/);
  assert.doesNotMatch(hit.reason, /同图|人脸|站位/);
  for (const change of [{ similarPhotos: 2 }, { similarPhotos: '3' }, { scenePhotos: 2 }]) {
    assert.equal(verify({ ...similar, ...change }), null);
  }
  for (const support of [exact, similar]) {
    assert.equal(verify(support, visit.replace('6月1日', '6月2日')), null);
    assert.equal(verify(support, '2025年' + visit), null);
    assert.equal(check({ support, evidence: visit, row: { plainText, publishedAt: '2027-06-01' } }), null);
    assert.equal(verify(support, visit, banner.replace('校企合作', '往届回顾')), null);
    assert.equal(verify(support, visit, banner.replace('访企拓岗', '校园快讯')), null);
    assert.equal(check({ support, row: { partial: true } }), null);
  }
});

test('企业成立和启动设计的年份不影响走访日期，仍排除同月日跨年及回顾', () => {
  const activity = { ...event, name: '云帆科技' };
  const profile = '云帆科技公司成立于2012年。云帆科技自2019年启动机器人设计。';
  const row = { plainText: report.plainText + profile };
  assertSuspected(check({ activity, row }));
  for (const extra of ['2025年6月1日，海岚大学师生走访云帆科技。', '云帆科技2025年走访活动回顾。']) {
    assert.equal(check({ activity, row: { plainText: row.plainText + extra } }), null, extra);
  }
});

test('三图线索不能推翻取消公告，也不取代原有的独立标题命中', () => {
  const support = { photos: 0, similarPhotos: 3 };
  for (const row of [
    { title: report.title + '（取消通知）' }, { title: '活动延期' },
    { plainText: report.plainText + '因天气原因，本次走访活动已取消。' },
  ]) assert.equal(check({ row, support }), null);
  const byTitle = { activity: { ...event, name: '云帆科技' }, evidence: '云帆科技', row: { title: '走访云帆科技' } };
  const plain = check({ ...byTitle, support: {} });
  assert.ok(plain);
  assert.deepEqual(check({ ...byTitle, support }), plain);
  assert.doesNotMatch(plain.reason, /同场|配图|合影/);
});

test('完整原句保留正文句号也能核验', () => {
  assertSuspected(check({ evidence: lead + '。' }));
});

test('单张明确匹配须有完整年月日、机构和活动原句，不能混用连拍证据', () => {
  const support = supportFor(context, report.plainText, [1], event.date).signals;
  const one = check({ support });
  assert.match(one.reason, /本册匹配 1 张配图/);
  assert.doesNotMatch(one.reason, /合影|疑似同场/);
  const sampled = supportFor({ ...context, rotating: true }, report.plainText, [1], event.date).signals;
  assert.equal(sampled.sampled, true);
  assert.match(check({ support: sampled }).reason, /抽样相似 · 1 张配图/);
  assert.doesNotMatch(check({ support: sampled }).reason, /本册匹配|刊用/);
  for (const evidence of [lead.slice(5), lead.replace('海岚大学', ''), lead.replace('2026', '2025'), lead.replace('走访', '关注')]) {
    assert.equal(check({ evidence, support, row: { plainText: evidence } }), null, evidence);
  }
  assert.equal(check({ support, row: { partial: true } }), null);
  assert.equal(check({ support, row: { plainText: '资料图。' + lead } }), null);
  assert.equal(check({ support, activity: { ...event, sectionName: '讲座' } }), null);
});

test('跨年回顾与预告中的简写日期不能误用今年的年份，站位相同也不例外', () => {
  const evidence = '6月1日，海岚大学师生走访云帆科技';
  for (const prefix of ['以下是2025年的活动回顾。', '去年。', '往届同学参访。', '活动预告。', '活动已取消。']) {
    const row = { plainText: prefix + evidence };
    assert.equal(check({ row, evidence, groupVerified: true }), null, prefix);
  }
  assertSuspected(check({ row: { plainText: evidence }, evidence }));
});

test('相同布景不能单独覆盖具体活动主题的差异', () => {
  const activity = { ...event, name: '研发沙龙' };
  const evidence = '2026年6月1日，海岚大学举办营销沙龙';
  const row = { plainText: evidence, title: '营销沙龙活动回顾' };
  assert.equal(check({ activity, evidence, row }), null);
});

test('单张相似合影只在本地多人站位核验通过且原文写明同日活动时支持同场', () => {
  const support = { ...signals, scenePhotos: 1 };
  const vote = { support, groupVerified: true };
  const hit = check(vote);
  assertSuspected(hit);
  assert.match(hit.reason, /多人及站位相符/);
  assert.equal(check({ support }), null);
  assert.equal(check({ support: { ...support, groupVerified: true } }), null);
  assert.equal(check({ ...vote, groupVerified: 'true' }), null);
  assert.equal(check({ ...vote, row: { partial: true } }), null);
  for (const evidence of [lead.replace('6月1日', '6月2日'), lead.replace('师生走访', '师生将于月底走访'),
    lead.replace('海岚大学', '海洋学院'), '报名截止日期为2026年6月1日']) {
    assert.equal(check({ ...vote, evidence, row: { plainText: evidence } }), null, evidence);
  }
});

test('无合影核验的场景线索必须恰好两张且无直接匹配，未完整加载或跨环节均不放行', () => {
  for (const support of [
    { photos: 0 }, { photos: 0, scenePhotos: 1 }, { photos: 0, scenePhotos: 3 },
    { photos: 1, scenePhotos: 2 }, { scenePhotos: 2 }, { photos: 0, scenePhotos: '2' },
  ]) assert.equal(check({ support }), null, JSON.stringify(support));
  assert.equal(check({ row: { partial: true } }), null);
  assert.equal(check({ activity: { ...event, sectionName: '签约仪式' } }), null);
});

test('摘要、标题、拼接引用或仅摘取日期及行动的一部分不能代替正文原句', () => {
  const plainText = '校企双方就实习岗位交换意见。';
  assert.equal(check({ row: { summary: lead, plainText } }), null);
  assert.equal(check({ row: { title: lead, plainText } }), null);
  for (const evidence of ['海岚大学师生走访云帆科技', '2026年6月1日，海岚大学师生', lead.replace('师生', '')]) {
    assert.equal(check({ evidence }), null, evidence);
  }
});

test('截断走访对象的片段不能独立作证', () => {
  assert.equal(check({ evidence: '2026年6月1日，海岚大学师生走访' }), null);
});

test('错校、邻日、错年、仅发布日期、往届回顾和报名截止均不能证明当天走访', () => {
  for (const evidence of [
    lead.replace('海岚', '山岚'), lead.replace('6月1日', '6月2日'), lead.replace('2026', '2025'),
    '海岚大学师生走访云帆科技', '发布时间：2026年6月1日，海岚大学师生走访云帆科技',
    '往届回顾：' + lead, '报名截止日期为2026年6月1日，海岚大学将组织师生走访云帆科技',
  ]) {
    assert.equal(check({ evidence, row: { plainText: evidence + '。', publishedAt: event.date } }), null, evidence);
  }
});

test('原句不能掩盖标题中的往届回顾', () => {
  assert.equal(check({ row: { title: '往届回顾｜访企拓岗' } }), null);
});

test('同日同校的走访也不能覆盖相册与报道的届次冲突', () => {
  const activity = { ...event, name: '第三届｜云帆' };
  const title = '第三届访企拓岗交流周';
  assertSuspected(check({ activity, row: { title } }));
  assert.equal(check({ activity, row: { title: title.replace('三', '四') } }), null);
});

test('跨年发稿不能把元旦走访算作前一天的活动', () => {
  const activity = { ...event, date: '2026-12-31' };
  const evidence = '1月1日，海岚大学师生走访云帆科技';
  assert.equal(check({ activity, evidence, row: { publishedAt: '2027-01-01', plainText: evidence } }), null);
});

test('核实合影后可从标题取得机构，正文仍须连续写明同日行动', () => {
  const title = '海岚大学访企拓岗纪实';
  const visit = '2026年6月1日，师生代表走访云帆科技';
  const group = (evidence, heading = title) => check({
    evidence, row: { title: heading, plainText: evidence + '。' }, groupVerified: true,
  });
  assert.equal(check({ evidence: visit, row: { title, plainText: visit } }), null);
  assertSuspected(group(visit));
  assert.equal(group(visit, '山岚大学访企拓岗纪实'), null);
  assert.equal(group(visit.replace('6月1日', '6月2日')), null);
  assert.equal(group('师生代表走访云帆科技'), null);
  assert.equal(group('2026年6月1日，师生代表与企业负责人合影'), null);
});

test('合影已核实且标题含本校，正文明确由另一所学校走访仍须拒绝', () => {
  const evidence = lead.replace('海岚大学', '山岚大学');
  const row = { title: '海岚大学校企合作周报', plainText: evidence + '。' };
  assert.equal(check({ evidence, row, groupVerified: true }), null);
});
