const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { test } = require('node:test');

// Match the web app's extensionless relative imports.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!/^\.\/\w+$/.test(name)) return next(name, context);
    return { ...next(name + '.js', context), format: 'module' };
  },
});
const { relatedNewsDrafts } = require('../src/utils/relatedNewsDrafts.js');
hooks.deregister();

const scope = { userId: 7, workspaceId: 11, channel: 'weibo' };
const key = source => 'mamage.aiNewsWriter.draft.v2:7:11:' + source;
const draft = (weibo, savedAt) => JSON.stringify({ channelContent: { weibo }, savedAt });

function fixture(entries) {
  const calls = [];
  const storage = new Proxy({
    getItem(name) {
      calls.push(name);
      const value = entries[name];
      if (value instanceof Error) throw value;
      return value ?? null;
    },
  }, {
    ownKeys() { calls.push('enumerated'); return []; },
    get(obj, name) {
      if (name !== 'getItem') calls.push(name);
      return obj[name];
    },
  });
  return { calls, find: options => relatedNewsDrafts({ ...scope, storage, ...options }) };
}

test('只读其他入口的准确键，按时间返回目标稿摘要，已有独立稿不参与', () => {
  const { calls, find } = fixture({
    [key('weibo')]: draft({ title: '独立微博' }, 99),
    [key('press_release')]: JSON.stringify({
      activeChannelKey: 'press_release', selectedChannels: ['press_release'], savedAt: 12,
      channelContent: { press_release: { title: '新闻稿' }, weibo: { title: ' 同批微博 ', markdownText: '快讯' } },
    }),
    [key('report_brief')]: draft({ markdownText: '主渠道失败，微博已返回' }, 21),
  });
  assert.deepEqual(find(), [
    { sourceKey: 'report_brief', title: '', savedAt: 21 },
    { sourceKey: 'press_release', title: '同批微博', savedAt: 12 },
  ]);
  assert.deepEqual(calls.sort(), ['press_release', 'report_brief', 'xiaohongshu'].map(key));
});

test('公众号可作为目标，来源仅限四个独立编辑入口', () => {
  const { calls, find } = fixture({
    [key('weibo')]: JSON.stringify({ channelContent: { wechat_article: { title: '待补正文' } } }),
  });
  assert.deepEqual(find({ channel: 'wechat_article' }), [{ sourceKey: 'weibo', title: '待补正文', savedAt: 0 }]);
  assert.deepEqual(calls.sort(), ['press_release', 'report_brief', 'weibo', 'xiaohongshu'].map(key));
});

test('从微博发起时，新闻稿、简报和小红书各自找回对应标签', () => {
  const targets = ['press_release', 'report_brief', 'xiaohongshu'];
  const channelContent = Object.fromEntries(targets.map(name => [name, { title: name, markdownText: '正文' }]));
  const { find } = fixture({ [key('weibo')]: JSON.stringify({ channelContent, savedAt: 32 }) });
  for (const channel of targets) {
    assert.deepEqual(find({ channel }), [{ sourceKey: 'weibo', title: channel, savedAt: 32 }]);
  }
});

test('不列空稿、仅勾选的渠道、待采用结果或格式损坏的稿件', () => {
  const { find } = fixture({
    [key('press_release')]: draft({ title: '  ', markdownText: '\n', manual: true }),
    [key('report_brief')]: JSON.stringify({ selectedChannels: ['report_brief', 'weibo'],
      channelContent: { report_brief: { title: '简报' } }, pendingResults: { weibo: { title: '未采用' } } }),
    [key('xiaohongshu')]: draft({ title: {}, markdownText: [] }),
  });
  assert.deepEqual(find(), []);
});

test('坏记录和读取异常不影响其他来源，重新打开时读取最新状态', () => {
  const entries = {
    [key('press_release')]: '{', [key('report_brief')]: new Error('unavailable'),
    [key('xiaohongshu')]: draft({ title: '快讯' }, 3),
  };
  const { find } = fixture(entries);
  assert.deepEqual(find(), [{ sourceKey: 'xiaohongshu', title: '快讯', savedAt: 3 }]);
  entries[key('xiaohongshu')] = 'null';
  assert.deepEqual(find(), []);
});

test('缺少归属、键注入或非稿件目标均不访问存储，显式 null 只读本账号旧工作空间', () => {
  const { calls, find } = fixture({});
  for (const options of [{ userId: null }, { userId: '7:11' }, { workspaceId: undefined },
    { workspaceId: '11:weibo' }, { channel: 'video_editor' }, { channel: '__proto__' }]) {
    assert.deepEqual(find(options), []);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(find({ userId: '7', workspaceId: null }), []);
  assert.deepEqual(calls.sort(), ['press_release', 'report_brief', 'xiaohongshu'].map(s => key(s).replace(':11:', ':legacy:')));
});
