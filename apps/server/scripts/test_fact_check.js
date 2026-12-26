// lib/news_fact_check.js 冒烟测试：人名一字之差 / 日期不符 / 地点弱提醒 / 数字改写 /
// 禁用词命中 / 图说拼装，全部纯本地断言，无需 DB、无需模型。
// 用法：node scripts/test_fact_check.js

const assert = require('assert');
const { checkFacts, checkForbiddenWords, generateCaptions } = require('../lib/news_fact_check');

let passed = 0, total = 0;
function check(name, fn) {
  total += 1;
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error('      ', e && e.message ? e.message : e);
    process.exitCode = 1;
  }
}

check('核对完整数字、单位、小数和千位分隔符', () => {
  const flags = (markdown, sourceText) => checkFacts({markdown, sourceText}).issues.filter(issue => issue.type === 'unsupported_number').map(issue => issue.found);
  assert.deepEqual(flags('来了20人。', '实际到场120人。'), ['20人']);
  assert.deepEqual(flags('提供15万元。', '预算为1.5万元。'), ['15万元']);
  assert.deepEqual(flags('有120人。', '活动共120人次。'), ['120人']);
  assert.deepEqual(flags('展出1,250项，完成率５０％。', '汇总 1250 项，完成率50%。'), []);
  assert.deepEqual(flags('展出1,250项。', '清单列出250项。'), ['1,250项']);
});

check('图片识别仅为同指标同单位的待核对线索，明确材料冲突优先', () => {
  const checkNumbers = (markdown, materials, photoOcr) =>
    checkFacts({ markdown, sourceText: materials.join('\n'), numberEvidence: { materials, photoOcr } }).issues;
  const ocr = ['到场人数：１２０人'];
  assert.deepEqual(checkNumbers('到场人数120人。', [], ocr).map(i => [i.type, i.evidenceStatus, i.found]),
    [['number_ocr', 'ocr_unverified', '120人']]);
  assert.deepEqual(checkNumbers('报名人数120人，实际到场人数120人。', ['报名人数120人。'], ocr).map(i => i.type),
    ['unsupported_number']);
  for (const markdown of ['报名人数120人。', '到场人数120人次。', '到场人数20人。', '计划到场人数120人。']) {
    assert.deepEqual(checkNumbers(markdown, [], ocr).map(i => i.type), ['unsupported_number']);
  }
  assert.deepEqual(checkNumbers('现场共有120人到场。', [], ['现场共有120人报名。']).map(i => i.type),
    ['unsupported_number']);
  assert.deepEqual(checkNumbers('到场人数120人左右。', [], ocr).map(i => i.type), ['unsupported_number']);
  assert.deepEqual(checkNumbers('拟120名学生参加。', [], ['已120名学生参加。']).map(i => i.type),
    ['unsupported_number']);
  assert.deepEqual(checkFacts({ title: '到场人数120人', markdown: '到场人数120人。', sourceText: '',
    numberEvidence: { photoOcr: ocr } }).issues.map(i => [i.type, i.target]),
    [['number_ocr', 'title'], ['number_ocr', 'body']]);
  assert.deepEqual(checkNumbers('到场人数120人。', [], [...ocr, '到场人数130人']).map(i => i.type),
    ['unsupported_number']);
  assert.deepEqual(checkNumbers('到场人数120人。', ['到场人数130人。'], ocr).map(i => [i.type, i.expect, i.found]),
    [['number', '130人', '120人']]);
  assert.deepEqual(checkNumbers('到场人数120人。', ['到场人数120人。'], ['到场人数130人']), []);
  assert.deepEqual(checkNumbers('到场人数120人。', ['到场人数120人。', '到场人数130人。'], ocr).map(i => i.type),
    ['number_evidence_conflict']);
  assert.deepEqual(checkNumbers('实际到场120人。', ['报名120人。'], []).map(i => i.type),
    ['unsupported_number']);
  assert.deepEqual(checkNumbers('预算1.5万元。', ['预算15万元。'], []).map(i => [i.type, i.expect]),
    [['number', '15万元']]);
});

check('直接引语必须有同一出处的原文，不能拼接材料或把转述当原话', () => {
  const quote = '青年应当在实践中锤炼过硬本领';
  for (const sourceText of ['青年应当在实践中。\n锤炼过硬本领。', '王芳表示，' + quote + '。']) {
    assert.ok(checkFacts({ markdown: '王芳表示：“' + quote + '。”', sourceText }).issues
      .some(issue => issue.type === 'unsupported_quote'));
  }
  assert.ok(checkFacts({ title: '王芳：“' + quote + '”', sourceText: '' }).issues
    .some(issue => issue.type === 'unsupported_quote'));
  assert.ok(!checkFacts({ markdown: '王芳表示：“' + quote + '。”', sourceText: '王芳表示：“' + quote + '。”' }).issues.length);
});

check('表单日期只对照举办陈述，不误报报名、报道和往届日期', () => {
  const form = { eventDate: '2026-07-14', eventName: '星河论坛' };
  const markdown = '7月15日，星河论坛举行。7月9日，海岚论坛举行。7月12日是报名截止日。7月17日发布活动报道。去年7月10日，星河论坛举行。';
  assert.deepEqual(checkFacts({ markdown, form }).issues.filter(issue => issue.type === 'date').map(issue => issue.found),
    ['7月15日']);
});

// 1. 人名一字之差 -> 应报 suspect；精确匹配 -> 不应报
check('人名核对：一字之差报 issue，精确匹配不报', () => {
  const withTypo = checkFacts({
    markdown: '开幕式由李朋校长主持，现场气氛热烈。',
    form: {},
    personNames: ['李明'],
  });
  const nameIssues = withTypo.issues.filter((i) => i.type === 'name');
  assert.strictEqual(nameIssues.length, 1, '应报出 1 条人名 issue');
  assert.strictEqual(nameIssues[0].expect, '李明');
  assert.ok(nameIssues[0].found.includes('李朋'), 'found 应包含疑似错字候选');

  const exact = checkFacts({
    markdown: '开幕式由李明校长主持，现场气氛热烈。',
    form: {},
    personNames: ['李明'],
  });
  assert.strictEqual(exact.issues.filter((i) => i.type === 'name').length, 0, '精确匹配不应报 issue');
});

// 2. 日期不符 -> 报；日期一致 -> 不报
check('时间核对：日期不符报 issue，一致不报', () => {
  const mismatch = checkFacts({
    markdown: '活动于2026年7月11日在校园举行。',
    form: { eventDate: '2026-07-10' },
    personNames: [],
  });
  const dateIssues = mismatch.issues.filter((i) => i.type === 'date');
  assert.strictEqual(dateIssues.length, 1);
  assert.strictEqual(dateIssues[0].expect, '2026-07-10');
  assert.strictEqual(dateIssues[0].found, '2026年7月11日');

  const same = checkFacts({
    markdown: '活动于2026年7月10日在校园举行。',
    form: { eventDate: '2026-07-10' },
    personNames: [],
  });
  assert.strictEqual(same.issues.filter((i) => i.type === 'date').length, 0);
});

// 3. 地点弱提醒 -> 表单地点未在文中出现才报
check('地点核对：未出现报弱提醒，出现则不报', () => {
  const missing = checkFacts({
    markdown: '活动在操场举行，同学们热情参与。',
    form: { location: '大礼堂' },
    personNames: [],
  });
  const locIssues = missing.issues.filter((i) => i.type === 'location');
  assert.strictEqual(locIssues.length, 1);
  assert.strictEqual(locIssues[0].expect, '大礼堂');

  const present = checkFacts({
    markdown: '活动在大礼堂举行，同学们热情参与。',
    form: { location: '大礼堂' },
    personNames: [],
  });
  assert.strictEqual(present.issues.filter((i) => i.type === 'location').length, 0);
});

// 4. 数字被改写 -> 同上下文内数字不一致应报；数字一致不应报
check('数字抽查：同上下文数字被改写报 issue', () => {
  const changed = checkFacts({
    markdown: '本次活动参与学生130人，现场气氛热烈。',
    form: { participants: '', highlights: '参与学生120人现场氛围热烈' },
    personNames: [],
  });
  const numIssues = changed.issues.filter((i) => i.type === 'number');
  assert.strictEqual(numIssues.length, 1);
  assert.strictEqual(numIssues[0].expect, '120');
  assert.strictEqual(numIssues[0].found, '130');

  const unchanged = checkFacts({
    markdown: '本次活动参与学生120人，现场气氛热烈。',
    form: { participants: '', highlights: '参与学生120人现场氛围热烈' },
    personNames: [],
  });
  assert.strictEqual(unchanged.issues.filter((i) => i.type === 'number').length, 0);
});

// 5. 禁用词命中 -> 全部命中都要返回
check('禁用词校验：多次命中全部返回', () => {
  const { hits } = checkForbiddenWords('这是最好的活动，堪称第一，绝对最好。', ['最好', '第一']);
  assert.strictEqual(hits.length, 3, '最好命中2次+第一命中1次=3');
  assert.ok(hits.every((h) => typeof h.index === 'number' && h.snippet.includes(h.word)));
});

check('标题与正文各自核对禁用词，索引相对于命中的字段', () => {
  const title = '第一现场';
  const markdown = '这里是第一现场';
  const hits = checkForbiddenWords({ title, markdown }, ['第一']).hits;
  assert.deepEqual(hits.map(hit => [hit.word, hit.target, hit.index, hit.snippet]),
    [['第一', 'title', 0, title], ['第一', 'body', 3, markdown]]);
  assert.deepEqual(checkForbiddenWords(markdown, ['第一']).hits, [hits[1]]);
  assert.deepEqual(checkForbiddenWords({ title: '第', markdown: '一' }, ['第一']).hits, []);
});

check('标题与正文各自定位人名、日期、无依据引语和表单数字', () => {
  const quote = '“青年应当在实践中锤炼过硬本领”';
  const title = '李朋校长：' + quote;
  const { issues } = checkFacts({ title, markdown: title, personNames: ['李明'], sourceText: '' });
  for (const type of ['name', 'unsupported_quote']) {
    const matches = issues.filter(issue => issue.type === type);
    assert.deepEqual(matches.map(issue => issue.target), ['title', 'body']);
    assert.ok(matches.every(issue => !issue.snippet.includes('\n')));
  }
  const dated = checkFacts({ title: '7月15日，星河论坛举行', markdown: '7月15日，星河论坛举行。',
    form: { eventDate: '2026-07-14' } }).issues;
  assert.deepEqual(dated.map(issue => [issue.type, issue.target]), [['date', 'title'], ['date', 'body']]);
  const numbered = checkFacts({ title: '作品编号130', markdown: '作品编号130',
    form: { highlights: '作品编号120' }, numberEvidence: {} }).issues;
  assert.deepEqual(numbered.map(issue => [issue.type, issue.target]), [['number', 'title'], ['number', 'body']]);
  assert.deepEqual(checkFacts({ title: '报告厅举行论坛', markdown: '师生参加。',
    form: { location: '报告厅' } }).issues, []);
});

// 6. 图说拼装 -> 字段齐全 / 字段缺省 两种场景，长度都要 <=50
check('图说生成：字段齐全与缺省场景均 <=50 字', () => {
  const captions = generateCaptions({
    photos: [
      {
        id: 1,
        description: '同学们在操场上激烈地进行接力赛跑，气氛十分热烈。',
        personNames: ['张三', '李四', '王五', '赵六'],
        sectionName: '开幕式',
        photographerName: '陈老师',
      },
      {
        id: 2,
        description: '嘉宾合影留念',
      },
    ],
  });
  assert.strictEqual(captions.length, 2);

  const c1 = captions[0];
  assert.strictEqual(c1.photoId, 1);
  assert.ok(c1.caption.startsWith('图为张三、李四、王五等在开幕式环节'), c1.caption);
  assert.ok(c1.caption.endsWith('（摄影：陈老师）'), c1.caption);
  assert.ok(c1.caption.length <= 50, `长度=${c1.caption.length}: ${c1.caption}`);

  const c2 = captions[1];
  assert.strictEqual(c2.photoId, 2);
  assert.strictEqual(c2.caption, '图为嘉宾合影留念');
  assert.ok(c2.caption.length <= 50);
});

console.log(`\n${passed}/${total} passed`);
if (process.exitCode) {
  console.error('存在失败用例');
} else {
  console.log('全绿');
}
