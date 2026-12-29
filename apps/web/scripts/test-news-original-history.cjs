const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { test } = require('node:test');

const hooks = registerHooks({
  resolve(name, context, next) {
    if (!name.startsWith('.') || !context.parentURL?.match(/\/apps\/web\/(?:scripts|src)\//)) return next(name, context);
    return { ...next(/\.m?js$/.test(name) ? name : name + '.js', context), format: 'module' };
  },
});
const { newsDraftKey, NEWS_EDIT_LIMIT, recordNewsEdit, stepNewsEdit } = require('../src/utils/newsWriterState.js');
const { serializeNewsDraft } = require('../src/useNewsDraftStorage.js');
const { unpackNewsDraft } = require('../src/utils/newsDraftCodec.js');
const { editSocialNote, socialNote } = require('../src/utils/socialNote.js');
hooks.deregister();

function imported(label, body) {
  return { manual: true, title: '', markdownText: body, original: { label, title: '', body },
    photos: [], extra: { plainBody: true, deliveryPhotoIds: [], hashtags: [] } };
}

for (const channel of ['weibo', 'xiaohongshu']) {
  test(channel + ' 精简转入稿后用同文文件替换，保存再撤销、重做仍能选取各自原稿', () => {
    const key = newsDraftKey(71, 82, channel);
    const reopen = content => {
      const raw = serializeNewsDraft({ selectedChannels: [channel], activeChannelKey: channel,
        channelContent: { [channel]: content } }, key);
      return unpackNewsDraft(JSON.parse(raw), key).channelContent[channel];
    };
    const source = imported('新闻稿', '上午开放参观。\n\n下午另有座谈。');
    let current = source;
    // Push the full text out of the undo stack, leaving only the shared original.
    for (let i = 0; i <= NEWS_EDIT_LIMIT; i++) {
      current = recordNewsEdit(current, editSocialNote(current, socialNote(current, channel), { text: '精简稿' + i }));
    }
    assert.ok(current.history.every(entry => entry.sameOriginal && !entry.original));
    const local = imported('精简.txt', current.markdownText);
    const saved = reopen(recordNewsEdit(current, local));
    assert.equal(saved.history.length, NEWS_EDIT_LIMIT);
    const undo = reopen(stepNewsEdit(saved, 'undo'));
    assert.deepEqual(undo.original, source.original);
    assert.equal(undo.markdownText, current.markdownText);
    assert.deepEqual(stepNewsEdit(undo, 'undo').original, source.original);
    assert.deepEqual(stepNewsEdit(undo, 'redo').original, local.original);
  });
}

test('同名文件原文变动也可撤销，重复导入相同原稿保留重做栈', () => {
  const before = imported('活动.txt', '原本的长文');
  const short = recordNewsEdit(before, { ...before, markdownText: '摘要' });
  const next = imported('活动.txt', '摘要');
  const undo = stepNewsEdit(recordNewsEdit(short, next), 'undo');
  assert.deepEqual(undo.original, before.original);
  const full = stepNewsEdit(undo, 'undo');
  const repeated = recordNewsEdit(full, imported('活动.txt', before.markdownText));
  assert.deepEqual(repeated.history, full.history);
  assert.equal(repeated.redoHistory.length, 2);
  assert.deepEqual(stepNewsEdit(stepNewsEdit(repeated, 'redo'), 'redo').original, next.original);
});

test('仅来源标签改变也单独记入历史，不与连续输入合并', () => {
  const before = imported('新闻稿', '开放日');
  const edited = recordNewsEdit(before, { ...before, markdownText: '开放日。' }, { group: 'text', now: 100 });
  const next = recordNewsEdit(edited, { ...edited, original: { ...edited.original, label: '工作简报' } },
    { group: 'text', now: 200 });
  const undo = stepNewsEdit(next, 'undo');
  assert.equal(undo.markdownText, edited.markdownText);
  assert.deepEqual(undo.original, before.original);
});
