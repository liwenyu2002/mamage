const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkActivityClaims } = require('../lib/news_activity_claims');

const congress = Object.freeze({
  eventId: 7, assetId: 31, eventName: '2026 团代会', eventDate: '2026-07-14',
  title: '共青团春山学院第一次代表大会胜利召开', channel: '校报', url: '',
  text: '7月14日下午，共青团春山学院第一次代表大会在报告厅召开。120名代表参加会议。',
  partial: false, stale: false,
});
const forum = Object.freeze({
  ...congress, eventId: 8, assetId: 32, eventName: '云海论坛', eventDate: null,
  title: '海岚大学第十六期云海论坛举行', text: '第16期云海论坛圆满举办。',
});
const article = (text, assetId = 40) => ({ ...forum, assetId, title: '现场速写', text });
const check = (markdown, reports = [congress], title = '') => checkActivityClaims({ title, markdown, reports });
function one(issues, type, assetId) {
  assert.equal(issues.length, 1, JSON.stringify(issues));
  const [issue] = issues;
  assert.equal(issue.type, type);
  assert.equal(issue.assetId, assetId);
  assert.match(issue.message, /核对/);
  for (const key of ['found', 'expect', 'snippet', 'evidence']) assert.ok(issue[key]?.length > 0 && issue[key].length <= 160);
  return issue;
}

test('团代会简称不带届次时，引用确有正式名称的那篇，分别标记标题与导语，同一字段内去重', () => {
  const title = '共青团春山学院第二次代表大会胜利召开';
  const other = { ...congress, assetId: 30, title: '团代会快讯', text: '团代会在礼堂召开。' };
  const issues = check(title + '。' + title + '。', [other, congress], title);
  assert.deepEqual(issues.map(hit => [hit.type, hit.assetId, hit.target]),
    [['activity_edition', 31, 'title'], ['activity_edition', 31, 'body']]);
  const [issue] = issues;
  assert.equal(issue.found, '共青团春山学院第二次代表大会');
  assert.match(issue.expect, /第一次代表大会/);
  assert.ok([congress.title, congress.text].some(line => line.includes(issue.evidence)));
});

test('同届次仍可核查学校或大会类别，兼容正式团名、简称、全角数字和无届次标题', () => {
  for (const title of ['共青团云洲大学第一次代表大会', '春山学院第一次学生代表大会']) {
    one(check('', [congress], title), 'activity_name', 31);
  }
  for (const title of ['中国共产主义青年团春山学院第１次团员代表大会', '春山学院第1次团代会', '我院第一次团代会', '团代会', '春山学院团代会']) {
    assert.deepEqual(check('', [congress], title), []);
  }
});

test('论坛期次和全名分开比较，简称、同届和不同计数单位不误报', () => {
  one(check('**第十七期云海论坛**在海岚大学举办。', [forum]), 'activity_edition', 32);
  one(check('', [forum], '海岚大学第16期星河论坛举行'), 'activity_name', 32);
  for (const title of ['云海论坛（第16期）', '第十六期云海论坛', '第3届云海论坛', '云海论坛', '第十六期论坛']) {
    assert.deepEqual(check('', [forum], title), []);
  }
  const first = { ...forum, eventName: '人文论坛', title: '首届人文论坛', text: '嘉宾合影。' };
  assert.deepEqual(check('第1届人文论坛举行。', [first]), []);
  one(check('第二届人文论坛举行。', [first]), 'activity_edition', 32);
});

test('回顾、筹备、出席别校活动、委员会编号和分论坛均不作为本次活动', () => {
  for (const markdown of [
    '自第二次团代会以来，学院取得新的成绩。', '回顾共青团云洲大学第三次代表大会。',
    '春山学院代表出席共青团云洲大学第三次代表大会。', '第二次团代会筹备会举行。',
    '大会选举产生第二届委员会。', '去年7月3日，第二届青年论坛举行。',
    '大会期间，第二届学术分论坛举办。', '7月13日，代表团报到。7月15日，大会闭幕。',
  ]) assert.deepEqual(check(markdown), [], markdown);
});

test('仅核对明确的举办日期，优先保留同篇报道原句，不以发稿时间为依据', () => {
  const report = { ...congress, publishedAt: '2026-07-17', text: '发布时间：7月17日。' + congress.text };
  for (const markdown of ['7月17日上午，团代会召开。', '本次大会于2026年7月13日举行。']) {
    const issue = one(check(markdown, [report]), 'activity_date', 31);
    assert.equal(issue.expect, '2026-07-14');
    assert.ok(issue.evidence.includes('7月14日下午，共青团春山学院第一次代表大会在报告厅召开。'));
  }
  const [wrongYear] = check('活动时间：2025-07-14', [report]);
  assert.equal(wrongYear.type, 'activity_date');
  assert.equal(wrongYear.expect, '2026-07-14');
  assert.equal(wrongYear.evidenceSource, 'activity_record');
  assert.equal(wrongYear.assetId, undefined);
  for (const markdown of [
    '7月14日，团代会举行。', '7月17日发布了团代会召开的报道。', '报名日期：7月11日。',
    '7月13日至15日，团代会举行。', '7月13日、14日，团代会举行。', '7月11日，筹备会议举行。',
    '7月17日，张明在讲话中表示要勇于创新。', '2025年，学校首次提出方案。', '7月15日，专题会议举行。',
  ]) assert.deepEqual(check(markdown, [report]), [], markdown);
});

test('缺少活动日期时不从发布日期和文章页眉推断，明确的举办句只比较已知月日', () => {
  const empty = { ...forum, title: '云海论坛快讯', text: '2026-07-17\n校报讯，活动现场气氛热烈。', publishedAt: '2026-07-17' };
  assert.deepEqual(check('7月10日，云海论坛举行。', [empty]), []);
  const lead = { ...empty, text: '7月9日，云海论坛在海岚大学举行。' };
  assert.deepEqual(check('2025年7月9日，云海论坛举行。', [lead]), []);
  const issue = one(check('7月10日，云海论坛举办。', [lead]), 'activity_date', 32);
  assert.equal(issue.evidence, lead.text);
  assert.equal(issue.expect, '7月9日');
});

test('只提示有对应证据的嘉宾职务和身份，精确关联节选中的原句', () => {
  const sentence = '校党委书记张明、校长王芳、副院长李华出席会议。';
  const source = { ...article(sentence + '学生代表刘洋发言。', 71), partial: true, stale: true };
  const issues = check('校长张明、党委书记王芳、院长李华出席会议。教师代表刘洋发言。', [article('现场合影。'), source]);
  assert.deepEqual(issues.map(issue => issue.expect), ['党委书记张明', '校长王芳', '副院长李华', '学生代表刘洋']);
  assert.ok(issues.every(issue => issue.type === 'activity_role' && issue.assetId === 71 && source.text.includes(issue.evidence)));
  assert.equal(issues[0].evidence, sentence);
  assert.equal(issues[0].found, '校长张明');
  assert.deepEqual(check('张明书记讲话。王芳教授发言。刘洋同学参会。副院长李华出席会议。', [source]), []);
});

test('同名不同单位、仅被提及、曾任、兼任或缺乏对照均不推断', () => {
  const source = article('云洲大学副校长张明发言。李华出席会议。教授王芳出席会议。原校长刘洋出席。');
  const draft = '春山学院校长张明发言。校长李华致辞。副院长王芳参会。副校长刘洋参会。';
  assert.deepEqual(check(draft, [source]), []);
  assert.deepEqual(check('校长李华出席。', [article('副校长李华强出席。')]), []);
  assert.deepEqual(check('副校长张明出席。', [article('党委书记、校长张明致辞。副校长张明发言。')]), []);
});

const speech = '青年应当在实践中锤炼过硬本领';
test('发言内容与明确署名匹配，支持引语前后署名、转述、不同标点和已知复姓', () => {
  const text = '大会现场气氛热烈。校长王芳在致辞中指出：“青年应当在实践中，锤炼过硬本领。”';
  for (const markdown of ['李华表示，' + speech + '。', '李华说：“' + speech + '。”', '“' + speech + '。”李华强调。']) {
    const issue = one(check(markdown, [article('李华也参会。'), article(text, 88)]), 'activity_speaker', 88);
    assert.equal(issue.found, '李华');
    assert.equal(issue.expect, '王芳');
    assert.equal(issue.evidence, text.slice(text.indexOf('校长')));
    assert.ok(issue.snippet.includes(speech));
  }
  const issues = checkActivityClaims({ markdown: '欧阳子安表示，' + speech + '。', personNames: ['欧阳子安', '王芳'],
    reports: [article('“' + speech + '。”王芳说。')] });
  one(issues, 'activity_speaker', 40);
});

test('不猜测无署名、共同发言、引用他人或近似表述，不重复通用规则', () => {
  const source = article('王芳强调，' + speech + '。王芳表示：“谢谢大家。”');
  for (const draft of [
    '李华、张明共同表示，' + speech + '。', '王芳表示，' + speech + '。', '他强调，' + speech + '。',
    '李华表示，青年不应当在实践中锤炼过硬本领。', '李华说：“谢谢大家。”',
    '李华引用王芳的话说：“' + speech + '。”', '李华说：“这句话并没有出现在报道中。”',
    '活动吸引了300人参加。“' + speech + '。”',
  ]) assert.deepEqual(check(draft, [source]), [], draft);
});

test('多篇对同一事实有分歧时不多数表决，独立一致的事实仍可核对', () => {
  const a = { ...article('校长王芳表示，' + speech + '。副院长李华发言。'), title: '第十六期云海论坛举行', eventDate: '2026-04-20' };
  const b = { ...article('副校长王芳参加。刘洋表示，' + speech + '。', 42), title: '第15期云海论坛举行', eventDate: '2026-04-21' };
  const draft = '4月22日，第17期云海论坛举行。校长王芳参加。张明指出，' + speech + '。院长李华发言。';
  for (const reports of [[a, b], [b, a, { ...a, assetId: 43 }]]) {
    const issue = one(check(draft, reports), 'activity_role', 40);
    assert.equal(issue.expect, '副院长李华');
  }
  assert.deepEqual(check('4月22日，云海论坛举行。', [a, { ...b, title: a.title }]), []);
  assert.deepEqual(check('4月22日，云海论坛举行。', [{ ...a, text: '4月21日，云海论坛举行。' }]), []);
  assert.deepEqual(check(draft, [a, congress]), []);
});

test('空材料、不可定位证据和超预算材料安全跳过，不修改输入', () => {
  assert.deepEqual(checkActivityClaims(), []);
  for (const reports of [null, [], [null, {}], [{ ...congress, assetId: null }], [article('')], Array(33).fill(congress),
    [{ ...congress, text: '甲'.repeat(320001) }]]) {
    assert.deepEqual(check('共青团春山学院第二次代表大会举行。', reports), []);
  }
  const input = Object.freeze({ reports: Object.freeze([congress]), personNames: Object.freeze(['王芳']), title: '第二次团代会' });
  assert.deepEqual(checkActivityClaims(input), checkActivityClaims(input));
});

test('重复差异去重，提示数量与证据片段有界', () => {
  const names = ['张明', '李华', '刘洋', '王芳', '赵青', '陈晨', '许文', '邓一', '孙亮', '吴彤'];
  const source = article(names.map(name => '副院长' + name + '发言。').join(''));
  const draft = names.map(name => '院长' + name + '发言。').join('');
  const issues = check(draft.repeat(20), [source]);
  assert.equal(issues.length, 8);
  assert.equal(new Set(issues.map(issue => issue.found)).size, 8);
  const long = '在场师生认真听讲，'.repeat(25) + '副院长李华出席。';
  const issue = one(check('院长李华出席。', [article(long)]), 'activity_role', 40);
  assert.match(issue.evidence, /副院长李华/);
});

test('举办单位前置或后置时都能核对日期，发稿页眉与配套论坛不参与', () => {
  const report = { ...forum, eventDate: '2026-07-14' };
  for (const draft of ['7月15日，海岚大学举办第16期云海论坛。', '第十六期云海论坛于7月15日在海岚大学举行。']) {
    const [issue] = check(draft, [report]);
    assert.equal(issue.type, 'activity_date');
    assert.equal(issue.found, '7月15日');
    assert.equal(issue.evidenceSource, 'activity_record');
    assert.equal(issue.assetId, undefined);
  }
  assert.deepEqual(check('7月15日，专题论坛举行。', [report]), []);
  const header = { ...forum, text: '2026-07-17 第16期云海论坛举办。' };
  assert.deepEqual(check('7月15日，云海论坛举行。', [header]), []);
});

test('两位嘉宾连续发言时保留各自的引语和职务证据', () => {
  const first = '张明指出：“让每个学生都能参与学校治理。”';
  const second = '李华说：“青年要在实践中砥砺坚强意志。”';
  const report = article('校党委书记张明、校团委书记李华到场。' + first + second);
  const draft = '校团委书记张明、校党委书记李华到场。' + first.replace('张明', '李华') + second.replace('李华', '张明');
  const issues = check(draft, [report]);
  assert.deepEqual(issues.map(issue => issue.type), ['activity_role', 'activity_role', 'activity_speaker', 'activity_speaker']);
  assert.deepEqual(issues.slice(2).map(issue => issue.evidence), [first, second]);
});

test('不同报道给出不同全称、届次或同名嘉宾单位时跳过对应提示', () => {
  const report = { ...forum, title: '第十六期星河论坛举行', text: '第16期星河论坛举行。', assetId: 51 };
  assert.deepEqual(check('第16期北辰论坛举行。', [forum, report]), []);
  assert.deepEqual(check('第18期云海论坛举行。', [forum, { ...forum, assetId: 52, title: '第17期云海论坛', text: '会场速写。' }]), []);
  const sources = [article('春山学院副院长李华出席。'), article('海滨学院副院长李华讲话。', 53)];
  assert.deepEqual(check('院长李华发言。', sources), []);
});

test('团代会表态发言允许长句按完整分句截取，前后都须有明确署名', () => {
  const words = '将坚持在学院党委领导和团区委指导下，把思想引领做进科研现场';
  const original = '新当选委员代表王婧琦作表态发言，表示' + words + '，把组织体系建到青年身边。';
  const draft = '任一丁表示，' + words + '。';
  const report = { ...congress, text: original, assetId: 99 };
  const issue = one(check(draft, [report]), 'activity_speaker', 99);
  assert.equal(issue.found, '任一丁');
  assert.equal(issue.expect, '王婧琦');
  assert.equal(issue.evidence, original);
  assert.equal(issue.snippet, draft);
  for (const text of ['他表示，', '她指出，', '任一丁出席。她指出，', '任一丁作表态发言，她指出，', '王婧琦表示，']) {
    assert.deepEqual(check(text + words + '。', [report]), [], text);
  }
  for (const text of ['她表示，', '王婧琦出席。她指出，', '王婧琦、张明共同表示，']) {
    assert.deepEqual(check(draft, [{ ...report, text: text + words + '。' }]), [], text);
  }
  assert.deepEqual(check(draft, [report, { ...report, assetId: 100, text: '张明表示，' + words + '。' }]), []);
  assert.deepEqual(check('任一丁表示，将坚持在学院党委领导和团区委指导下，把思想引领做进科研。', [report]), []);
});

test('同一主体的本次举办句可同时提示届次、日期，往届回顾和异校不借用日期', () => {
  const draft = '7月15日，共青团春山学院第二次代表大会在报告厅召开。';
  const issues = check(draft);
  assert.deepEqual(issues.map(issue => issue.type), ['activity_edition', 'activity_date']);
  assert.ok(issues.every(issue => issue.assetId === 31 && issue.snippet === draft));
  assert.equal(issues[1].expect, '2026-07-14');
  assert.deepEqual(check('回顾往届，' + draft), []);
  assert.deepEqual(check('回顾上届共青团春山学院第二次代表大会于7月15日召开。'), []);
  one(check(draft.replace('春山学院', '云洲大学')), 'activity_name', 31);
});

test('人工原始材料可核对发言，往届、摘要和过期报道不替代当次归属', () => {
  const markdown = '李华表示：“' + speech + '。”';
  const original = '王芳表示：“' + speech + '。”';
  const manual = checkActivityClaims({ markdown, sourceMaterials: [original] });
  assert.equal(manual[0]?.type, 'activity_speaker');
  assert.equal(manual[0]?.evidence, original);
  assert.equal(manual[0]?.assetId, undefined);
  assert.deepEqual(checkActivityClaims({ title: markdown, markdown, sourceMaterials: [original] })
    .map(issue => [issue.type, issue.target, issue.evidenceSource]),
  [['activity_speaker', 'title', 'writing_material'], ['activity_speaker', 'body', 'writing_material']]);
  for (const report of [article('去年，' + original), { ...article(original), summaryOnly: true },
    { ...article(original), stale: true }]) {
    const issues = checkActivityClaims({ markdown, sourceMaterials: [markdown], reports: [report] });
    assert.ok(!issues.some(issue => issue.expect === '王芳'));
  }
  const disagreement = checkActivityClaims({ markdown, sourceMaterials: [markdown, original], reports: [article(original)] });
  assert.equal(disagreement[0]?.type, 'activity_speaker_uncertain');
  assert.equal(disagreement[0]?.expect, undefined);
});

test('档案日期与报道原文各自保留出处', () => {
  const report = { ...forum, eventDate: '2026-07-14', text: '师生参加现场交流。' };
  const draft = '7月15日，云海论坛举行。';
  const [metadata] = check(draft, [report]);
  assert.equal(metadata?.type, 'activity_date');
  assert.equal(metadata?.assetId, undefined);
  assert.equal(metadata?.evidenceSource, 'activity_record');
  assert.match(metadata?.message, /活动档案.*2026-07-14/);
  const original = '7月14日，云海论坛举行。';
  assert.equal(one(check(draft, [{ ...report, text: original }]), 'activity_date', report.assetId).evidence, original);
});

test('同名不同单位及共同发言只提示核对，不给替代署名', () => {
  const spoken = '表示：“' + speech + '。”';
  for (const [markdown, source] of [
    ['云洲大学校长王芳' + spoken, '海岚大学校长王芳' + spoken],
    ['李华' + spoken, '王芳、李华共同' + spoken],
    ['她' + spoken, '王芳' + spoken],
  ]) {
    const [issue] = checkActivityClaims({ markdown, sourceMaterials: [source] });
    assert.equal(issue?.type, 'activity_speaker_uncertain');
    assert.equal(issue?.expect, undefined);
    assert.equal(issue?.assetId, undefined);
  }
});
