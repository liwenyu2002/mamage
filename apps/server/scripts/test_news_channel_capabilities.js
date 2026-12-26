const assert = require('node:assert/strict');
const { test } = require('node:test');

function mock(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let templateRows = [], templateError, modelReply;
const modelCalls = [], jobs = [], batches = [], quota = [], referenceTopics = [];
const db = {
  async query(sql, values) {
    if (sql.includes('FROM channel_templates')) {
      if (templateError) throw templateError;
      return [templateRows];
    }
    if (sql.includes('INSERT INTO ai_job_batches')) {
      batches.push(values);
      return [{ insertId: 10 }];
    }
    if (sql.includes('INSERT INTO ai_jobs')) {
      jobs.push({ channel: values[9], prompt: values[5], options: JSON.parse(values[6]) });
      return [{ insertId: jobs.length }];
    }
    throw new Error('Unexpected query');
  },
  async getConnection() {
    return { query: this.query, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
  },
};

mock('../db', { pool: db });
mock('openai', { OpenAI: class {
  constructor(config) {
    this.chat = { completions: { create: async request => {
      modelCalls.push({ config, request });
      return { choices: [{ message: { content: modelReply }, finish_reason: 'stop' }] };
    } } };
  }
} });
mock('../lib/ai_job_worker', { enqueueJob: async () => {} });
mock('../lib/permissions', { requirePermission(permission) {
  assert.equal(permission, 'ai.generate');
  return (req, res, next) => req.canGenerate ? next() : res.status(403).json({});
} });
mock('../lib/ai_quota', { checkAndReserveQuota: async (_org, count) => quota.push(count) });
mock('../lib/news_preview_renderer', {});
mock('../lib/news_photo_context', {
  hydrateNewsPhotoContext: async (_req, body) => ({ workspace: { enabled: false }, selectedPhotos: body.selectedPhotos || [],
    photoContext: body.photoContext || null }),
  photoContextPrompt: () => '',
});
mock('../lib/news_auto_references', {
  selectReferences: async (_db, _workspace, form, text, _interview, _limit, topic) => {
    referenceTopics.push({ topic, template: form.contentTemplate });
    return { text, form, status: 'no_match' };
  },
});

const { BUILTIN_TEMPLATES, getActiveTemplates } = require('../lib/channel_templates');
const adapter = require('../ai_function/ai_for_news/ai_for_news');
const router = require('../routes/ai_news');

function configure(t, values = {}) {
  const keys = ['AI_TEXT_API_KEY', 'OPENAI_API_KEY', 'AI_NEWS_MODEL', 'AI_TEXT_MODEL', 'AI_TEXT_ALLOW_MOCK',
    'AI_JSON_MAX_ATTEMPTS', 'AI_TEXT_BASE_URL', 'DASHSCOPE_BASE_URL', 'NODE_ENV'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', ...values });
  templateRows = [];
  templateError = null;
  jobs.length = batches.length = quota.length = modelCalls.length = referenceTopics.length = 0;
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

async function call(method, path, { canGenerate = true, body = {} } = {}) {
  const layer = router.stack.find(entry => entry.route?.path === path && entry.route.methods[method]);
  const req = { canGenerate, body, user: { id: 7 } };
  const res = {
    statusCode: 200, status(value) { this.statusCode = value; return this; },
    set(name, value) { this[name] = value; return this; },
    json(value) { this.body = value; return this; },
  };
  const run = index => layer.route.stack[index].handle(req, res, () => run(index + 1));
  await run(0);
  return res;
}

const capabilities = options => call('get', '/capabilities', options);
const batch = body => call('post', '/generate/batch', { body });
const templateFor = key => BUILTIN_TEMPLATES.find(template => template.channel_key === key);

test('capabilities uses the same permission and publishes only enabled keys plus a public model status', async t => {
  configure(t);
  assert.equal((await capabilities({ canGenerate: false })).statusCode, 403);
  const empty = await capabilities();
  assert.equal(empty.body.channels.length, 5);
  assert.equal(empty.body.generationAvailable, false);
  assert.match(empty.body.reason, /联系管理员/);
  assert.equal(empty['Cache-Control'], 'private, no-store');

  templateRows = [
    { ...templateFor('weibo'), version: 2, is_active: 0 },
    templateFor('xiaohongshu'), templateFor('weibo'),
  ];
  process.env.OPENAI_API_KEY = 'fixture-legacy-key';
  process.env.DASHSCOPE_BASE_URL = 'http://model.fixture.invalid/v1';
  const configured = await capabilities();
  assert.deepEqual(configured.body, {
    channels: [{ key: 'xiaohongshu', name: '小红书笔记' }], generationAvailable: true, reason: '',
  });
  process.env.AI_TEXT_BASE_URL = 'file:///private/fixture';
  const wrongEndpoint = await capabilities();
  assert.equal(wrongEndpoint.body.generationAvailable, false);
  assert.doesNotMatch(wrongEndpoint.body.reason, /fixture|file:/);
  templateError = Object.assign(new Error('internal details'), { code: 'UNAVAILABLE' });
  const unavailable = await capabilities();
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.body.channels, []);
  assert.doesNotMatch(unavailable.body.reason, /internal|UNAVAILABLE/);
  assert.equal(modelCalls.length, 0);
});

test('empty local fallback never writes, supplements existing templates or revives disabled channels', async t => {
  configure(t, { AI_TEXT_ALLOW_MOCK: '1' });
  assert.equal((await getActiveTemplates()).length, 5);
  assert.equal(templateRows.length, 0);
  process.env.NODE_ENV = 'production';
  assert.deepEqual(await getActiveTemplates(), []);
  assert.equal((await capabilities()).body.generationAvailable, false);
  assert.equal(templateRows.length, 0);
  templateRows = [{ ...templateFor('weibo'), is_active: '0' }];
  process.env.NODE_ENV = 'test';
  assert.deepEqual(await getActiveTemplates(), []);
  assert.equal(templateRows.length, 1);
  assert.equal((await capabilities()).body.generationAvailable, false);
  assert.equal((await batch({ channels: ['weibo'] })).statusCode, 400);
  assert.equal(jobs.length, 0);
});

test('batch submission fails before quota when no model is configured and accepts explicit local mock', async t => {
  configure(t);
  const body = { channels: ['press_release'], form: { eventName: '讨论会' } };
  assert.equal((await batch(body)).statusCode, 503);
  assert.deepEqual(quota, []);
  assert.deepEqual(jobs, []);
  process.env.AI_TEXT_ALLOW_MOCK = '1';
  assert.equal((await capabilities()).body.generationAvailable, true);
  assert.equal((await batch(body)).statusCode, 202);
  assert.deepEqual(quota, [1]);
  assert.equal(modelCalls.length, 0);
});

test('mixed channels use their own defaults and one selected channel honors manual writing settings', async t => {
  configure(t, { AI_TEXT_ALLOW_MOCK: '1' });
  const form = { sourceMaterial: '编辑记录了工作坊。', usage: '给校友的专栏', tone: '平实', targetWords: '235' };
  assert.equal((await batch({ channels: ['weibo', 'xiaohongshu', 'press_release'], form })).statusCode, 202);
  assert.match(jobs[0].prompt, /用途：机构微博短讯.*约140/);
  assert.match(jobs[1].prompt, /用途：小红书图文笔记.*随素材与写法/);
  assert.match(jobs[2].prompt, /用途：官网正式报道.*500-800/);
  assert.doesNotMatch(jobs[0].prompt, /校友的专栏|组织导语|导语先写/);
  assert.doesNotMatch(jobs[1].prompt, /不要主动添加表情/);
  assert.equal(jobs[1].options.newsPlainTextEmoji, undefined);
  assert(jobs[0].options.maxTokens < jobs[2].options.maxTokens);
  assert.equal((await batch({ channels: ['weibo'], form })).statusCode, 202);
  assert.match(jobs.at(-1).prompt, /用途：给校友的专栏；文风：平实；目标字数：235/);
  assert.match(jobs.at(-1).prompt, /字数仅供参考/);
  assert.equal((await batch({ channels: ['weibo', 'xiaohongshu'], form, writingRequirements: '写作形式按素材选',
    channelSettings: { xiaohongshu: { usage: '招生预告', tone: '直接', targetWords: 950 } } })).statusCode, 202);
  assert.match(jobs.at(-1).prompt, /用途：招生预告；文风：直接；目标字数：950/);
  assert.match(jobs.at(-1).prompt, /写作形式按素材选/);
  assert.match(jobs.at(-2).prompt, /用途：机构微博短讯/);
});

test('all channels reject insufficient shared evidence before saving a receipt or reserving quota', async t => {
  configure(t, { AI_TEXT_ALLOW_MOCK: '1' });
  const channels = BUILTIN_TEMPLATES.map(template => template.channel_key);
  const photo = { id: 1, title: 'DSC018.jpg', originalFilename: 'DSC018.jpg', description: '近景镜头里有人身穿黑色训练服。' };
  for (const keys of [...channels.map(key => [key]), channels]) {
    const reply = await batch({ channels: keys, form: { contentTemplate: 'lecture' }, selectedPhotos: [photo],
      photoContext: { photos: [photo], albums: [{ title: '学生展示交流会', eventDate: '2026-09-20' }] },
      referenceArticle: '上一篇报道的文风范例。', writingRequirements: '请写展示活动。' });
    assert.equal(reply.statusCode, 422);
    assert.match(reply.body.message, /补充一句活动要点/);
  }
  assert.equal((await batch({ channels: ['wechat_article', 'weibo'], form: {} })).statusCode, 422);
  assert.deepEqual([quota, jobs, batches, referenceTopics], [[], [], [], []]);
  assert.equal(modelCalls.length, 0);
  await assert.rejects(adapter.generateFromPrompt({ options: { requiresWechatPhotoEvidence: true } }), /照片线索还不足/);
  assert.equal(modelCalls.length, 0);
});

test('gallery evidence enables all built-in and configured channels using their own writing formats', async t => {
  configure(t, { AI_TEXT_ALLOW_MOCK: '1' });
  const channels = BUILTIN_TEMPLATES.map(template => template.channel_key);
  const albumContext = { albums: [{ description: '学生展示自制机器人。' }], photos: [{ id: 1 }] };
  for (const key of channels) {
    assert.equal((await batch({ channels: [key], form: {}, photoContext: albumContext })).statusCode, 202);
  }
  assert.equal((await batch({ channels, form: { contentTemplate: 'lecture' }, selectedPhotos: [{ id: 1 }],
    photoContext: { photos: [{ id: 1, ocrText: '脑机接口现场对谈' }] } })).statusCode, 202);
  assert.deepEqual(quota, [1, 1, 1, 1, 1, 5]);
  assert.deepEqual(jobs.slice(-5).map(job => job.channel), channels);
  for (const job of jobs) {
    assert.match(job.prompt, /使用图库材料按所选体裁起稿/);
    assert.equal(job.options.requiresWechatPhotoEvidence, undefined);
  }
  const wechat = jobs.slice(-5).find(job => job.channel === 'wechat_article');
  const weibo = jobs.at(-1);
  assert.equal(wechat.options.contentTemplate.id, 'lecture');
  assert.match(wechat.prompt, /内容结构要求/);
  assert.equal(weibo.options.contentTemplate, undefined);
  assert.doesNotMatch(weibo.prompt, /内容结构要求|包含标题、导语/);
  templateRows = [{ ...templateFor('weibo'), channel_key: 'campus_bulletin', name: '校园公告' }];
  assert.equal((await batch({ channels: ['campus_bulletin'], photoContext: albumContext })).statusCode, 202);
  assert.match(jobs.at(-1).prompt, /按照〈校园公告〉/);
  assert.equal(modelCalls.length, 0);
});

test('rewrite requires a pasted original and short manual notes are sufficient to draft', async t => {
  configure(t, { AI_TEXT_ALLOW_MOCK: '1' });
  const channel = ['wechat_article', 'weibo'];
  for (const channels of [[channel[0]], channel]) {
    const reply = await batch({ channels, form: { writingMode: 'rewrite', highlights: '补充修改要点' },
      interviewText: '附录采访记录。', photoContext: { albums: [{ description: '同学展示机器人。' }] } });
    assert.equal(reply.statusCode, 422);
    assert.match(reply.body.message, /粘贴需要润色的原稿/);
  }
  assert.deepEqual([quota, jobs, batches], [[], [], []]);
  assert.equal((await batch({ channels: channel, form: { writingMode: 'rewrite', sourceMaterial: '同学展示机器人。' } })).statusCode, 202);
  assert(jobs.every(job => job.prompt.includes('润色已有稿件')));
  assert.equal((await batch({ channels: channel, form: { sourceMaterial: '学生签到。' } })).statusCode, 202);
  assert.deepEqual(quota, [2, 2]);
  assert.equal(modelCalls.length, 0);
});

test('social and WeChat drafts use selected photos without forcing extras, honoring administrator limits', async t => {
  configure(t, { OPENAI_API_KEY: 'fixture-legacy-key', DASHSCOPE_BASE_URL: 'https://model.fixture.invalid/v1',
    AI_NEWS_MODEL: 'fixture-news', AI_TEXT_MODEL: 'fixture-text', AI_JSON_MAX_ATTEMPTS: '1' });
  const selectedPhotos = Array.from({ length: 30 }, (_, index) => ({ id: index + 1 }));
  const generate = (channelKey, channelTemplate = templateFor(channelKey)) => adapter.generateFromPrompt({ prompt: 'fixture',
    options: { batchChannelKey: channelKey, channelTemplate, selectedPhotos } });
  modelReply = JSON.stringify({ markdown: '交流现场。\n\n![实图](PHOTO:2)\n\n![另图](PHOTO:1)\n\n![外图](PHOTO:99)',
    photos: [], extra: { hashtags: ['#校园#', '校园', 7, '＃讲座＃', '报告', '额外话题'], reviewNotes: ['待确认'] } });
  const weibo = await generate('weibo');
  assert.deepEqual(weibo.placeholders.map(photo => photo.id), ['2', '1']);
  assert.doesNotMatch(weibo.markdown, /PHOTO:99/);
  assert.deepEqual(weibo.extra.hashtags, ['校园', '讲座', '报告', '额外话题']);
  assert.deepEqual(weibo.extra.reviewNotes, ['待确认']);
  assert.equal(modelCalls[0].request.max_tokens, 600);
  assert.equal(modelCalls[0].request.model, 'fixture-news');
  assert.equal(modelCalls[0].config.baseURL, 'https://model.fixture.invalid/v1');
  assert.doesNotMatch(modelCalls[0].request.messages[0].content, /导语|所有已选图片都必须/);
  const wechat = await generate('wechat_article');
  assert.equal(wechat.placeholders.length, 2);
  assert.deepEqual(wechat.extra.photoCoverage, { selected: 30, included: 2, completed: 0 });
  assert.match(modelCalls[1].request.messages[0].content, /零至 30 张/);
  const pictures = selectedPhotos.slice(0, 12).map(({ id }) => `![实图](PHOTO:${id})`).join('\n\n');
  modelReply = JSON.stringify({ markdown: `图文笔记。\n\n${pictures}`, photos: [] });
  assert.equal((await generate('xiaohongshu')).placeholders.length, 12);
  const stored = { ...templateFor('xiaohongshu'), prompt_fragments: { maxPhotos: 4, systemRules: [
    '建议从已选图片中挑选 3-9 张放入 photos 数组。', '遵循本账号的图片署名规则。',
  ] } };
  assert.equal((await generate('xiaohongshu', stored)).placeholders.length, 4);
  const system = modelCalls.at(-1).request.messages[0].content;
  assert.match(system, /零至 4 张|本账号的图片署名规则/);
  assert.doesNotMatch(system, /3-9 张/);
  modelReply = JSON.stringify({ markdown: '纯文字笔记。', photos: [{ id: 3 }] });
  assert.deepEqual((await generate('xiaohongshu')).placeholders, []);
  modelReply = '[{"text":"不是稿件"}]';
  await assert.rejects(generate('weibo'), /稿件格式异常/);
});

test('model topics are never promoted to titles and valid social topics are retained', async t => {
  configure(t, { AI_TEXT_API_KEY: 'fixture-only' });
  const channelTemplate = templateFor('xiaohongshu');
  modelReply = JSON.stringify({ title: '#第一个话题#', markdown: '#第二个话题 #第三个话题\n\n# 一次开放讨论\n\n欢迎分享你的看法。\n\n# #第四个话题#',
    photos: [], extra: { hashtags: ['第五个话题', '#第六个话题#', '第七个话题', '第八个话题', '#第六个话题#', 7] } });
  const result = await adapter.generateFromPrompt({ prompt: 'fixture', options: { channelTemplate, selectedPhotos: [] } });
  assert.equal(result.title, '一次开放讨论');
  assert.equal(result.markdown, '# 一次开放讨论\n\n欢迎分享你的看法。');
  assert.equal(result.extra.hashtags.length, 8);
  modelReply = JSON.stringify({ markdown: '#只有话题#', photos: [] });
  await assert.rejects(adapter.generateFromPrompt({ prompt: 'fixture', options: { channelTemplate } }), /有效正文/);
});
