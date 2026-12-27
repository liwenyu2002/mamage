const test = require('node:test');
const assert = require('node:assert/strict');
const {
  albumContext, datedEvent, supportFor, evidenceRecord, evidenceRefs, readRefs, readSceneRefs,
} = require('../lib/activity_web_context');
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


test('近似连拍只提示场景，按输入顺序保留两张，不能补足确切匹配或环节数', () => {
  const mixed = albumContext(photos.map(p => p.id === 3 ? { ...p, day: null, sectionId: 11 } : p));
  const support = (ids, sceneIds) => supportFor(mixed, plainText, ids, date, sceneIds);
  const sceneRefs = [3, 1].map(id => mixed.byId.get(id).ref);
  assert.deepEqual(support([], [3, 1]), { refs: [], sceneRefs, signals: { ...signal([]), scenePhotos: 2 } });
  assert.deepEqual(supportFor(context, plainText, [], date, [3, 1]), support([]), '不同环节的照片不能组成连拍');
  assert.deepEqual(support([99], [3, 1]), support([], [3, 1]));
  assert.deepEqual(support([2], [3, 1]), support([2]));
  for (const pair of [null, '12', [1], [1, 1], [1, 99], [1, '2'], [1, 2, 3]]) {
    assert.deepEqual(support([], pair), support([]));
  }
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = albumContext([{ ...photos[0], id }, photos[1]]);
    assert.deepEqual(supportFor(invalid, plainText, [], date, [id, 2]), support([]));
  }
  assert.deepEqual(supportFor(mixed, plainText, [], '2026-06-02', [3, 1]), support([]));
});

test('三张相似配图无需人脸权限，独立三帧按配图顺序固定版本，任一失效均不可降为连拍', () => {
  const rows = photos.slice(0, 3).map(p => ({ ...p, sectionId: 11, photoVersion: 10 + p.id }));
  const source = { ...albumContext(rows), rotating: true };
  const ids = [3, 1, 2], sceneRefs = ids.map(id => source.byId.get(id).ref);
  const empty = evidenceRecord(source, []);
  const support = supportFor(source, plainText, [], date, ids, null, true);
  assert.deepEqual(support, { refs: [], sceneRefs, signals: { ...signal([]), similarPhotos: 3 } });
  const record = evidenceRecord(source, [], support.sceneRefs, null, true);
  assert.deepEqual(record, { ...empty, sceneSet: true, sceneRefs, sceneVersions: [13, 11, 12],
    pins: [[1, 11], [2, 12], [3, 13]] });
  assert.deepEqual(readSceneRefs(source, JSON.parse(JSON.stringify(record))), ids);
  assert.deepEqual(readRefs(source, record), []);
  for (const id of ids) {
    assert.deepEqual(readSceneRefs(albumContext(rows.filter(p => p.id !== id)), record), []);
    assert.deepEqual(readSceneRefs(albumContext(rows.map(p => p.id === id ? { ...p, photoVersion: 99 } : p)), record), []);
  }
  const [a, b] = sceneRefs;
  for (const change of [{ sceneSet: undefined }, { sceneSet: 'true' }, { groupRevision: 'ab'.repeat(32) },
    { sceneVersions: [13, 11] }, { sceneVersions: [11, 13, 12] }, { sceneVersions: [13, 11, 99] },
    { sceneRefs: [a, b, 'unknown'] }, { sceneRefs: [a, b, b], sceneVersions: [13, 11, 11] },
    { sceneRefs: [a, b], sceneVersions: [13, 11] }]) {
    assert.deepEqual(readSceneRefs(source, { ...record, ...change }), []);
  }
  for (const [frames, multiple, revision] of [[ids], [ids, 'true'], [ids, true, 'ab'.repeat(32)],
    [[3, 1], true], [[3, 1, 1], true], [[3, 1, 99], true]]) {
    const refs = frames.map(id => source.byId.get(id)?.ref || 'unknown');
    assert.deepEqual(supportFor(source, plainText, [], date, frames, revision, multiple), supportFor(source, plainText, [], date));
    assert.deepEqual(evidenceRecord(source, [], refs, revision, multiple), empty);
  }
  assert.deepEqual(supportFor(context, plainText, [], date, ids, null, true), supportFor(context, plainText, [], date));
  assert.deepEqual(supportFor(source, plainText, [1], date, ids, null, true), supportFor(source, plainText, [1], date));
  assert.deepEqual(evidenceRecord(source, [a], sceneRefs, null, true), evidenceRecord(source, [a]));
});

test('单张合影只在修订值合法时提示场景，确切匹配仍优先', () => {
  const revision = 'ab01'.repeat(16);
  const sceneRefs = [context.byId.get(2).ref];
  const support = (sceneIds, rev, ids = []) => supportFor(context, plainText, ids, date, sceneIds, rev);
  const empty = evidenceRecord(context, []);
  const record = evidenceRecord(context, [], sceneRefs, revision);
  assert.deepEqual(support([2], revision), { refs: [], sceneRefs, signals: { ...signal([]), scenePhotos: 1 } });
  assert.deepEqual(support([2], revision, [1]), support([], null, [1]));
  assert.deepEqual(evidenceRecord(context, sceneRefs, sceneRefs, revision), evidenceRecord(context, sceneRefs));
  assert.deepEqual(supportFor(context, plainText, [], '2026-06-02', [2], revision), support([]));
  for (const rev of [undefined, null, revision.toUpperCase(), revision.slice(1), revision + '0', 'z'.repeat(64), [revision]]) {
    assert.deepEqual(support([2], rev), support([]));
    assert.deepEqual(evidenceRecord(context, [], sceneRefs, rev), empty);
    assert.deepEqual(readSceneRefs(context, { ...record, groupRevision: rev }), []);
  }
  for (const id of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = albumContext([{ ...photos[1], id }]);
    const refs = [invalid.byId.get(id).ref];
    assert.deepEqual(supportFor(invalid, plainText, [], date, [id], revision), support([]));
    assert.deepEqual(evidenceRecord(invalid, [], refs, revision), evidenceRecord(invalid, []));
    assert.deepEqual(readSceneRefs(invalid, { ...record, sceneRefs: refs }), []);
  }
});

test('有修订值的单张与双张场景按版本完整往返，残缺连拍不能降为单张', () => {
  const groupRevision = 'a0'.repeat(32);
  const source = albumContext(photos.map(p => ({ ...p, photoVersion: p.id + 10 })));
  const empty = evidenceRecord(source, []);
  const [a, b] = [2, 1].map(id => source.byId.get(id).ref);
  for (const ids of [[2], [2, 1]]) {
    const { sceneRefs } = supportFor(source, plainText, [], date, ids, groupRevision);
    const record = evidenceRecord(source, [], sceneRefs, groupRevision);
    assert.deepEqual(record, { ...empty, sceneRefs: [a, b].slice(0, ids.length),
      sceneVersions: [12, 11].slice(0, ids.length), groupRevision });
    assert.deepEqual(readSceneRefs(source, JSON.parse(JSON.stringify(record))), ids);
    assert.deepEqual(readRefs(source, record), []);
    assert.deepEqual(readSceneRefs(context, record), []);
    for (const change of [{ refs: [a] }, { mediaVersion: 0 }, { sceneVersions: [] }, { sceneVersions: [11] },
      { sceneVersions: ids.length === 1 ? [12, 11] : [12] }, { sceneRefs: ids.length === 1 ? [a, b] : [a] }]) {
      assert.deepEqual(readSceneRefs(source, { ...record, ...change }), []);
    }
  }
  for (const ids of [[99], [2, 99], [2, 2], [2, 3]]) {
    assert.deepEqual(supportFor(source, plainText, [], date, ids, groupRevision), supportFor(source, plainText, [], date));
  }
  for (const refs of [['unknown'], [a, 'unknown'], [a, a]]) {
    assert.deepEqual(evidenceRecord(source, [], refs, groupRevision), empty);
    assert.deepEqual(readSceneRefs(source, { ...empty, groupRevision, sceneRefs: refs, sceneVersions: refs.map(() => 12) }), []);
  }
});

test('场景证据独立往返，旧记录、混合引用和不完整的证据均不能恢复场景', () => {
  const { sceneRefs } = supportFor(context, plainText, [], date, [2, 1]);
  const [a, b] = sceneRefs;
  const empty = evidenceRecord(context, []);
  const record = evidenceRecord(context, [], sceneRefs);
  assert.deepEqual(record, { ...empty, sceneRefs, sceneVersions: [0, 0] });
  assert.deepEqual(readSceneRefs(context, JSON.parse(JSON.stringify(record))), [2, 1]);
  assert.deepEqual(evidenceRefs(record), []);
  assert.deepEqual(readRefs(context, record), []);
  assert.deepEqual(evidenceRecord(context, [a], sceneRefs), evidenceRecord(context, [a]));
  for (const refs of [[a], [a, a], [a, 'unknown'], [a, b, a]]) {
    assert.deepEqual(evidenceRecord(context, [], refs), empty);
    assert.deepEqual(readSceneRefs(context, { ...record, sceneRefs: refs }), []);
  }
  for (const old of [null, sceneRefs, empty, { ...record, refs: [a] }, { ...record, mediaVersion: undefined },
    { ...record, sceneVersions: undefined }, { ...record, sceneVersions: [0] }]) {
    assert.deepEqual(readSceneRefs(context, old), []);
  }
});

test('连拍任一张被替换、删除或移出授权环节时整对失效，其他照片编辑无影响', () => {
  const source = photos.map(p => ({ ...p, photoVersion: p.id + 10 }));
  const original = albumContext(source);
  const { sceneRefs } = supportFor(original, plainText, [], date, [2, 1]);
  const record = evidenceRecord(original, [], sceneRefs);
  assert.deepEqual(record.sceneVersions, [12, 11]);
  const read = rows => readSceneRefs(albumContext(rows), record);
  assert.deepEqual(read(source.slice(0, 2)), [2, 1]);
  assert.deepEqual(read(source.map(p => p.id === 3 ? { ...p, photoVersion: 20 } : p)), [2, 1]);
  assert.deepEqual(read(source.slice(1)), []);
  for (const change of [{ photoVersion: 13 }, { thumbUrl: 'new-thumb' }, { sectionId: 12 }]) {
    assert.deepEqual(read([{ ...source[0], ...change }, ...source.slice(1)]), []);
  }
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
  assert.deepEqual(readRefs(legacy, [photo.ref]), [1]);
  assert.deepEqual(readRefs(replaced, [photo.ref]), []);
});
