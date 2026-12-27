const test = require('node:test');
const assert = require('node:assert/strict');
const { albumContext, datedEvent, supportFor, evidenceRecord, readRefs } = require('../lib/activity_web_context');
const { buildQuery, assess } = require('../lib/activity_web_policy');

const date = '2026-06-01', organization = '海岚大学';
const event = { organization, name: '活动现场', date };
const title = '海岚大学举办深海科技交流日';
const plainText = '6月1日，海岚大学举行深海科技交流日。师生参观了海洋实验室。';
const row = { title, plainText, publishedAt: '2026-06-02' };
const verdict = { index: 0, sameEvent: true, evidence: title };
const photos = [1, 2, 3, 4].map(id => ({
  id, thumbUrl: 'thumb-' + id, sectionId: id <= 2 ? 11 : 12, day: date,
  sectionName: id <= 2 ? '水下声学报告' : '潜航器实操', ocrText: '高校海洋装备论坛\n会场联系信息',
}));
const context = albumContext(photos, date);
const signal = ids => supportFor(context, plainText, ids, date).signals;

test('无拍摄日期时从分隔的有效年月日恢复活动日期，裸编号、冲突或私密内容仍跳过', () => {
  const from = (name, day) => datedEvent({ organization, name }, { day });
  const result = from('20260601 海洋科技论坛');
  assert.equal(result.date, date);
  assert.equal(result.name, '海洋科技论坛');
  assert.match(buildQuery(result, []), /海洋科技论坛 2026年/);
  for (const name of ['20260229 海洋科技论坛', '202606012 海洋科技论坛', '20260601 内部工作论坛']) {
    assert.equal(buildQuery(from(name), []), '');
  }
  assert.equal(buildQuery(from('20260601 海洋科技论坛', '2026-06-02'), []), '');
});

test('采用整册统计日期补缺并保留活动原日期，不从配图样本另行推断', () => {
  const undated = { name: event.name, organization };
  assert.equal(datedEvent(undated, context).date, date);
  assert.equal(datedEvent({ ...event, date: '2026-05-30' }, context).date, '2026-05-30');
  assert.equal(datedEvent({ ...undated, name: '2025 交流日' }, context).date, undefined);
  assert.equal(datedEvent(undated, albumContext(photos)).date, undefined);
  const mixed = photos.map(p => p.id < 3 ? p : { ...p, day: '2026-06-15' });
  assert.equal(albumContext(mixed).day, null);
  assert.equal(supportFor(albumContext(mixed), plainText, [1, 3], date).signals.photos, 1);
});

test('匿名相册按机构、日期和活动类别找不同标题的报道，不外发照片文字或环节原文', () => {
  assert.equal(buildQuery(event, [], 0), '');
  const broad = buildQuery(event, [], 0, context);
  assert.equal(broad, '海岚大学 2026年6月1日 论坛');
  for (const name of ['20260601', '0601']) {
    const dated = { ...event, name };
    assert.equal(buildQuery(dated, [], 0), '');
    assert.equal(buildQuery(dated, [], 0, context), broad);
    assert.ok(assess(dated, [], row, verdict, signal([1, 3])));
  }
  assert.equal(buildQuery({ ...event, name: '20260602' }, [], 0, context), '');
  assert.doesNotMatch(broad, /装备|联系|潜航器|报告/);
  const named = { ...event, name: '蓝鲸行动' };
  assert.match(buildQuery(named, [], 0, context), /蓝鲸行动/);
  assert.equal(buildQuery(named, [], 3, context), '海岚大学 2026年6月1日 新闻');
  for (const change of [{ name: '内部会议' }, { name: '活动现场 禁止外发' }, { name: 'site:example.org' },
    { organization: '' }, { sectionName: '保密' }, { date: null }, { name: '2025年 活动照片' }]) {
    const privateEvent = { ...event, ...change };
    assert.equal(buildQuery(privateEvent, [], 0, context), '');
    assert.equal(assess(privateEvent, [], row, verdict, signal([1, 3])), null);
  }
  assert.equal(buildQuery(event, [], 0, albumContext(photos.slice(0, 2))), '');
});

test('多图覆盖不同环节且顺序一致，支持别名；单图、无关活动和事实冲突不放宽', () => {
  for (const activity of [event, { ...event, name: '蓝鲸行动' }]) {
    const check = (ids, changes = {}, vote = verdict) =>
      assess(activity, [], { ...row, ...changes }, vote, signal(ids));
    assert.match(check([1, 3]).reason, /本册匹配 2 张配图，覆盖 2 个环节且顺序一致/);
    for (const ids of [[], [1], [1, 1], [1, 99], [1, 2], [3, 1], [1, 3, 2]]) assert.equal(check(ids), null);
    for (const changes of [{ publishedAt: '2025-06-01' }, { plainText: plainText.replace('6月1日', '6月2日') },
      { plainText: '报道未说明何时举办。' }, { plainText: '6月1日，星港大学举办夏季论坛。' }]) {
      assert.equal(check([1, 3], changes), null);
    }
    for (const vote of [{ sameEvent: false }, { evidence: '不存在的证据' }, { evidence: organization }]) {
      assert.equal(check([1, 3], {}, { ...verdict, ...vote }), null);
    }
  }
  const other = { ...event, name: '蓝鲸行动第八届' };
  assert.equal(assess(other, [], { ...row, plainText: plainText + '第九届交流日。' }, verdict, signal([1, 3])), null);
  assert.equal(assess({ ...event, sectionName: '决赛' }, [], row, verdict, signal([1, 3])), null);
});

test('同一环节的两张图还需重复活动文字或正文中的有序流程，对相册外照片和原文后推荐无效', () => {
  const check = (text, ids) => assess(event, [], { ...row, plainText: text }, verdict, supportFor(context, text, ids, date).signals);
  const agenda = plainText + '开场为水下声学报告。老师带领学生做潜航器实操。';
  assert.match(check(agenda, [1, 2]).reason, /正文与相册环节顺序吻合/);
  assert.equal(check(agenda, [1]), null);
  assert.equal(check(plainText + '潜航器实操后回顾水下声学报告。', [1, 2]), null);
  assert.match(check(plainText + '高校海洋装备论坛同期举办。', [1, 2]).reason, /照片中的活动文字/);
  assert.equal(check(plainText + '\n推荐阅读\n高校海洋装备论坛', [1, 2]), null);
  const { refs } = supportFor(context, agenda, [1, 3], date);
  assert.deepEqual(readRefs(context, refs), [1, 3]);
  const changed = albumContext([{ ...photos[0], sectionId: null }, { ...photos[2], thumbUrl: 'other' }]);
  assert.deepEqual(readRefs(changed, refs), []);
});


test('pre-upgrade evidence compares the legacy timestamp and newly pinned refs use the media version', () => {
  const base = { id: 1, thumbUrl: 'media-fixture.jpg', sectionId: null };
  const legacy = albumContext([{ ...base, photoVersion: 0, legacyPhotoVersion: 42 }]);
  const [photo] = legacy.byId.values();
  const legacyRecord = { refs: [photo.ref], versions: [42] };
  assert.deepEqual(readRefs(legacy, legacyRecord), [1]);
  const pinned = evidenceRecord(legacy, [photo.ref]);
  const metadataEdit = albumContext([{ ...base, photoVersion: 0, legacyPhotoVersion: 43 }]);
  assert.deepEqual(readRefs(metadataEdit, pinned), [1]);
  assert.equal(evidenceRecord(metadataEdit, []).sample, pinned.sample);
  const replaced = albumContext([{ ...base, photoVersion: 44 }]);
  assert.deepEqual(readRefs(replaced, legacyRecord), []);
  assert.deepEqual(readRefs(replaced, pinned), []);
  assert.deepEqual(readRefs(replaced, [photo.ref]), [1]);
});
