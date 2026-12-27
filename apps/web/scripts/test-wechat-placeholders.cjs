const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { test } = require('node:test');

// Resolve the template module's extensionless imports as the web app does.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== '../utils/escapeHtml' && name !== './imagePlaceholders') return next(name, context);
    return { ...next(name + '.js', context), format: 'module' };
  },
});
const { draftPlaceholders, extractPlaceholders, ARTICLE_TEMPLATES } = require('../src/wechat/articleTemplates.js');
hooks.deregister();

function original({ title, digest, doc }) {
  return extractPlaceholders([title, digest, ...doc.flatMap(b => [b.html, b.content, b.caption])].join('\n'));
}

test('与全文匹配保持相同的顺序、去重、跨字段换行和长度边界', () => {
  for (const template of ARTICLE_TEMPLATES) {
    const draft = { title: template.titleTemplate, digest: template.digestTemplate, doc: [{ html: template.markdown }] };
    assert.deepEqual(draftPlaceholders(draft), original(draft));
  }
  const doc = [{ html: '}} {{会场}} {{ 主持人 }}', content: '{{跨', caption: '字段}} {{末尾' }, {}, { html: '接续}}' }];
  for (const size of [0, 1, 38, 39, 40, 41]) {
    const draft = { title: '{{会场}} {{校园', digest: '活动}} {{  }} {{' + '字'.repeat(size), doc };
    assert.deepEqual(draftPlaceholders(draft), original(draft));
  }
  doc[0].caption = '字段}}';
  assert.deepEqual(draftPlaceholders({ doc }), original({ doc }));
});

test('复用同一对象时逐字段失效，调整顺序与改动返回值不污染后续结果', () => {
  const block = { html: '{{标题}}', content: '{{内容}}', caption: '{{图说}}' };
  const draft = { doc: [block, { html: '{{时间}} {{内容}}' }] };
  draftPlaceholders(draft).pop();
  assert.deepEqual(draftPlaceholders(draft), original(draft));
  for (const field of ['html', 'content', 'caption']) {
    block[field] = '{{新' + field + '}}';
    assert.deepEqual(draftPlaceholders(draft), original(draft));
  }
  draft.doc.reverse();
  assert.deepEqual(draftPlaceholders(draft), original(draft));
});

test('300 块稿件连续输入 12 字，重复扫描量与未编辑的内嵌图大小无关', t => {
  const doc = Array.from({ length: 300 }, () => ({ html: '校园活动报道' }));
  doc[2].html = '<img src="data:image/jpeg;base64,' + 'A'.repeat(1024 * 1024) + '">';
  doc[3].html = '{{会场}}';
  const matchAll = String.prototype.matchAll;
  let scanned = 0;
  t.mock.method(String.prototype, 'matchAll', function (pattern) {
    scanned += this.length;
    return matchAll.call(this, pattern);
  });
  assert.deepEqual(draftPlaceholders({ doc }), ['会场']);
  assert.ok(scanned >= 1024 * 1024, '确认探针能计入首次扫描');
  scanned = 0;
  for (let i = 1; i <= 12; i++) {
    const next = doc.slice();
    next[0] = { html: '新'.repeat(i) + '{{新稿}}' };
    assert.deepEqual(draftPlaceholders({ doc: next }), ['新稿', '会场']);
  }
  t.diagnostic('12 次编辑的 matchAll 输入字符数 ' + scanned);
  assert.ok(scanned < 1024, '只需重新扫描改动的短段落及标题摘要');
});
