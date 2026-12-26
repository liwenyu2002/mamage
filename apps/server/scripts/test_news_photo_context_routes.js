const assert = require('node:assert/strict');
const { test } = require('node:test');
process.env.AI_TEXT_ALLOW_MOCK = '1';
const express = require('express');
const mock = (name, exports) => {
  const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports };
};
const jobs = [], batches = [], receipts = new Map();
let completedRevision = null;
let reservations = 0, faceAllowed = true, personName = '当前人物';
let galleryHasActivity = true, photoShared = true;
const db = { query: async (sql, args) => {
  if (sql.includes('SELECT ph.id,')) return [photoShared && args[0].every(id => id === 1) ? [{ id: 1, project_id: 10, organization_id: 1, unit_id: 2 }] : []];
  if (sql.startsWith('SELECT id, unit_id, restricted_to_user_id FROM projects')) return [[{ id: 10, unit_id: 2 }]];
  if (sql.startsWith('SELECT id, organization_id')) return [[{ id: 10, organization_id: 1, unit_id: 2 }]];
  if (sql.includes('SELECT p.id,p.project_id')) return [[{ id: 1, project_id: 10, original_filename: 'DSC001.jpg',
    description: galleryHasActivity ? '服务器摘要：学生展示自制工具。' : '镜头展示身穿黑衣的人。',
    detailed_description: galleryHasActivity ? '服务器详细描述' : '旁边有人手持话筒。' }]];
  if (sql.includes('SELECT id,name,description,tags')) return [[{ id: 10, name: '服务器相册：学生交流会',
    event_date: '2026-11-03', description: galleryHasActivity ? '服务器背景：学生分组讨论改进方案。' : '' }]];
  if (sql.includes('FROM project_timeline_sections')) return [[{ id: 11, project_id: 10, name: '服务器环节', sort_order: 1 }]];
  if (sql.includes('FROM face_search_grants')) return [[{ college_wide: faceAllowed ? 1 : 0 }]];
  if (sql.includes('FROM org_presets')) return [[]];
  if (sql.startsWith('SELECT user_id, organization_id, unit_id, request_hash')) return [[receipts.get(args.join(':'))].filter(Boolean)];
  if (sql.startsWith('SELECT id,options')) return [[]];
  if (sql.startsWith('SELECT extra FROM ai_results WHERE job_id=')) return [[{ extra: completedRevision?.extra }]];
  if (sql.startsWith('SELECT j.id,j.status,j.error')) return [completedRevision ? [completedRevision] : []];
  if (sql.startsWith('INSERT INTO ai_news_job_receipts')) {
    const [user_id, operation, key, organization_id, unit_id, request_hash, job_id] = args;
    receipts.set([user_id, operation, key].join(':'), { user_id, organization_id, unit_id, request_hash, job_id });
    return [{}];
  }
  if (sql.startsWith('INSERT INTO ai_job_batches')) { batches.push(args); return [{ insertId: 1 }]; }
  if (sql.startsWith('INSERT INTO ai_jobs')) {
    jobs.push(args); return [{ insertId: jobs.length }];
  }
  throw Error(`Unexpected SQL: ${sql}`);
} };
db.getConnection = async () => ({ query: db.query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} });
mock('../db', { pool: db });
mock('../lib/ai_job_worker', { enqueueJob: async () => {} });
mock('../lib/permissions', { requirePermission: () => (_req, _res, next) => next() });
mock('../lib/ai_quota', { checkAndReserveQuota: async () => { reservations++; } });
mock('../lib/channel_templates', { ...require('../lib/channel_templates'), getActiveTemplates: async () => [{ channel_key: 'wechat_article', name: '公众号' }] });
mock('../lib/news_auto_references', { selectReferences: async (_db, _space, form) => ({ form, text: '', status: 'none' }) });
mock('../lib/shared_runtime_state', { createSharedStore: () => ({ withLock: async (_key, run) => run() }) });
mock('../lib/news_preview_renderer', {});
mock('../lib/photo_person_observations', {
  loadPhotoFaces: async () => [{ id: 9, photoId: 1 }], readObservations: async () => new Map(),
  presentPeople: () => [{ faceId: 9, faceNo: 1, personId: 21, personName, identityStatus: 'auto', status: 'not-analyzed' }],
});
const access = require('../lib/workspace_access');
const news = require('../routes/ai_news');
const wechat = express.Router();
require('../routes/wechat_layout').registerWechatLayoutRoutes(wechat, { pool: db,
  requirePermission: () => (_req, _res, next) => next(), resolveWorkspace: access.resolveWorkspace,
  sendWorkspaceError: access.sendWorkspaceError, enqueueJob: async () => {}, checkAndReserveQuota: async () => { reservations++; } });
async function submit(router, path, body) {
  const handler = router.stack.find(layer => layer.route?.path === path && layer.route.methods.post).route.stack.at(-1).handle;
  const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await handler({ user: { id: 5, organization_id: 1 }, workspace: { enabled: true, userId: 5, orgId: 1, unitId: 2, role: 'editor' },
    body, query: {}, get() {} }, res);
  return res;
}
const material = { selectedPhotos: [{ id: 1, description: '浏览器伪造摘要', faceNames: ['过期姓名'] }], form: { sourceMaterial: '活动现场' },
  channels: ['wechat_article'], photoContext: { rules: '客户端伪造上下文' } };
const revision = { ...material, source: { title: '文章', blocks: [{ uid: 'b-1', type: 'paragraph', text: '活动现场。' }] },
  mode: 'polish', instruction: '润色', clientRequestId: 'news-hydration-revision-1' };
const paragraph = { ...material, markdown: '活动现场。', start: 0, end: 5, mode: 'polish', clientRequestId: 'news-hydration-paragraph-1' };
const containsContext = prompt => {
  assert.match(prompt, /服务器摘要/); assert.match(prompt, /服务器详细描述/); assert.match(prompt, /服务器环节/);
  assert.match(prompt, /当前人物/); assert.doesNotMatch(prompt, /浏览器伪造摘要|过期姓名|客户端伪造上下文/);
};

test('preview, generate and batch send authorized authoritative context even for fullPrompt', async () => {
  for (const fullPrompt of [undefined, '用户自定义写作要求']) {
    const result = await submit(news, '/preview', { ...material, fullPrompt });
    assert.equal(result.statusCode, 200); containsContext(result.body.assembledPrompt);
    assert.equal((await submit(news, '/generate', { ...material, fullPrompt })).statusCode, 202);
    containsContext(jobs.at(-1)[5]);
    assert.deepEqual(JSON.parse(jobs.at(-1)[6]).selectedPhotos.map(p => p.id), [1]);
  }
  assert.equal((await submit(news, '/generate/batch', material)).statusCode, 202);
  containsContext(jobs.at(-1)[5]);
  assert.equal(JSON.parse(batches.at(-1)[3]).selectedPhotos, undefined);
  assert.deepEqual(JSON.parse(batches.at(-1)[4]), [1]);
});

test('a photo-only WeChat draft prompts for event coverage and keeps photo evidence available', async () => {
  const response = await submit(news, '/generate/batch', { ...material, form: {} });
  assert.equal(response.statusCode, 202);
  const prompt = jobs.at(-1)[5];
  assert.match(prompt, /使用图库材料按所选体裁起稿/);
  assert.match(prompt, /优先用相册描述中明确记载的本次活动经过/);
  assert.match(prompt, /用时间线梳理环节顺序/);
  assert.match(prompt, /只有通知、计划或议程时，保留原时态/);
  assert.match(prompt, /照片补充对应环节的可见行动/);
  assert.match(prompt, /同一环节的图片可以成组/);
  assert.match(prompt, /extra\.reviewNotes/);
  assert.doesNotMatch(prompt, /起草简短的照片记录/);
  assert.match(prompt, /服务器背景/);
  containsContext(prompt);
});

test('single generation and batch use hydrated evidence, with legacy explicit prompt support', async () => {
  galleryHasActivity = false;
  const payload = { ...material, form: {}, selectedPhotos: [{ id: 1, description: '浏览器声称学生演示机器人。' }],
    photoContext: { albums: [{ description: '伪造材料：同学在现场组装机器。' }] } };
  const before = [jobs.length, batches.length, reservations];
  try {
    for (const path of ['/generate', '/generate/batch']) {
      const reply = await submit(news, path, payload);
      assert.equal(reply.statusCode, 422);
      assert.match(reply.body.message, /补充一句活动要点/);
      const rewrite = await submit(news, path, { ...payload, form: { writingMode: 'rewrite', sourceMaterial: '  ' },
        fullPrompt: '仅提供润色要求' });
      assert.equal(rewrite.statusCode, 422);
      assert.match(rewrite.body.message, /粘贴需要润色的原稿/);
    }
    assert.deepEqual([jobs.length, batches.length, reservations], before);
    assert.equal((await submit(news, '/generate', { ...payload, fullPrompt: '请按用户的旧版提示写作' })).statusCode, 202);
    assert.match(jobs.at(-1)[5], /^请按用户的旧版提示写作/);
    assert.equal((await submit(news, '/generate', { ...payload, form: { sourceMaterial: '学生签到。' } })).statusCode, 202);
    assert.match(jobs.at(-1)[5], /学生签到/);
    assert.equal((await submit(news, '/generate', { ...payload, fullPrompt: '请保留原意',
      form: { writingMode: 'rewrite', sourceMaterial: '学生完成签到。' } })).statusCode, 202);
    assert.match(jobs.at(-1)[5], /待润色原稿：\n学生完成签到/);
  } finally { galleryHasActivity = true; }
  assert.equal((await submit(news, '/generate', payload)).statusCode, 202);
  assert.match(jobs.at(-1)[5], /使用图库材料按所选体裁起稿/);
  assert.equal((await submit(news, '/generate/batch', { channels: ['wechat_article'], projectId: 10 })).statusCode, 202);
  assert.match(jobs.at(-1)[5], /学生分组讨论改进方案/);
});

test('single and batch drafts reject isolated metadata without creating jobs, receipts or reservations', async () => {
  const before = [jobs.length, batches.length, reservations];
  const metadata = { eventDate: '2026-11-25', location: '报告厅', organizer: '学生会', participants: '张老师' };
  for (const path of ['/generate', '/generate/batch']) {
    const payload = { channels: ['wechat_article'] };
    for (const form of [...Object.entries(metadata).map(([key, value]) => ({ [key]: value })), metadata]) {
      const reply = await submit(news, path, { ...payload, form });
      assert.equal(reply.statusCode, 422, JSON.stringify({ path, form }));
      assert.deepEqual(reply.body, { message: '现有材料不足以起稿。请补充一句活动要点，或选择有现场内容的照片。' });
    }
  }
  assert.deepEqual([jobs.length, batches.length, reservations], before);

  for (const path of ['/generate', '/generate/batch']) {
    for (const [form, source] of [
      [{ ...metadata, eventName: '秋日拾光' }, '秋日拾光'],
      [{ ...metadata, highlights: '学生签到。' }, '学生签到'],
    ]) {
      assert.equal((await submit(news, path, { channels: ['wechat_article'], form })).statusCode, 202);
      assert.match(jobs.at(-1)[5], new RegExp(source, 'u'));
      assert.doesNotMatch(jobs.at(-1)[5], /使用图库材料按所选体裁起稿/);
    }
    assert.equal((await submit(news, path, { channels: ['wechat_article'], form: metadata, selectedPhotos: [{ id: 1 }] })).statusCode, 202);
    assert.match(jobs.at(-1)[5], /使用图库材料按所选体裁起稿/);
  }
  assert.deepEqual([jobs.length, batches.length, reservations], [before[0] + 6, before[1] + 3, before[2] + 6]);
});

test('both revision routes hydrate selected photos without turning AI context into confirmed facts', async () => {
  assert.equal((await submit(wechat, '/revision', revision)).statusCode, 202);
  containsContext(jobs.at(-1)[5]);
  const options = JSON.parse(jobs.at(-1)[6]);
  assert.doesNotMatch(options.revision.sourceText, /当前人物|服务器详细描述/);
  assert.equal((await submit(news, '/rewrite', paragraph)).statusCode, 202);
  containsContext(jobs.at(-1)[5]);
  assert.doesNotMatch(JSON.parse(jobs.at(-1)[6]).rewrite.sourceText, /当前人物|服务器详细描述/);
});

test('inaccessible or deleted photos fail every route before quota reservation or jobs', async () => {
  const beforeJobs = jobs.length, beforeQuota = reservations;
  for (const [router, path, body] of [[news, '/preview', material], [news, '/generate', { ...material, fullPrompt: 'test' }],
    [news, '/generate/batch', material], [wechat, '/revision', revision], [news, '/rewrite', paragraph]]) {
    assert.equal((await submit(router, path, { ...body, selectedPhotos: [{ id: 999 }] })).statusCode, 404, path);
  }
  assert.equal(jobs.length, beforeJobs); assert.equal(reservations, beforeQuota);
});

test('server grant removal suppresses face metadata in model inputs and batch snapshot', async () => {
  faceAllowed = false;
  try {
    assert.equal((await submit(news, '/generate/batch', material)).statusCode, 202);
    assert.doesNotMatch(jobs.at(-1)[5], /当前人物|过期姓名/);
    assert.doesNotMatch(batches.at(-1)[3], /当前人物|过期姓名|faceNames/);
    assert.deepEqual(JSON.parse(batches.at(-1)[4]), [1]);
    assert.equal((await submit(wechat, '/revision', { ...revision, clientRequestId: 'news-hydration-face-revoked-1' })).statusCode, 202);
    assert.doesNotMatch(jobs.at(-1)[5], /当前人物|过期姓名/);
  } finally { faceAllowed = true; }
});

test('revisions rehydrate current names instead of browser snapshots', async () => {
  personName = '改名后的当前人物';
  try {
    assert.equal((await submit(wechat, '/revision', { ...revision, clientRequestId: 'news-hydration-face-renamed-1' })).statusCode, 202);
    assert.match(jobs.at(-1)[5], /改名后的当前人物/);
  } finally { personName = '当前人物'; }
});

test('oversized combined context fails preview and generation rather than truncating it', async () => {
  const before = jobs.length;
  for (const path of ['/preview', '/generate']) {
    assert.equal((await submit(news, path, { ...material, fullPrompt: 'x'.repeat(99999) })).statusCode, 413);
  }
  assert.equal(jobs.length, before);
});


test('revision delivery rechecks withdrawn photos in current and legacy receipts', async () => {
  const workspace = { enabled: true, userId: 5, orgId: 1, unitId: 2, role: 'editor' };
  const id = 'news-revision-source-recheck-001';
  const accepted = await submit(wechat, '/revision', { ...revision, clientRequestId: id });
  assert.equal(accepted.statusCode, 202);
  const prompt = jobs.at(-1)[5];
  const { newsSourceScope } = JSON.parse(jobs.at(-1)[6]);
  assert.deepEqual(newsSourceScope, { photoIds: [1], photoProjects: [[1, 10]], albumIds: [10], faceSearch: true });
  const handler = wechat.stack.find(layer => layer.route?.path === '/revision/:clientRequestId').route.stack.at(-1).handle;
  const get = async () => {
    const res = { statusCode: 200, set() { return this; }, status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; return this; } };
    await handler({ user: { id: 5, organization_id: 1 }, workspace, params: { clientRequestId: id } }, res);
    return res.body;
  };
  try {
    for (const source of [{ newsSourceScope: JSON.stringify(newsSourceScope) },
      { newsSourceScope: JSON.stringify({ ...newsSourceScope, photoProjects: undefined }), prompt_text: prompt },
      { prompt_text: prompt }]) {
      completedRevision = { id: accepted.body.jobId, status: 'succeeded', extra: { plan: '合成旧配图内容' }, ...source };
      photoShared = true;
      assert.equal((await get()).status, 'succeeded');
      photoShared = false;
      const revoked = await get();
      assert.equal(revoked.errorCode, 'ACTIVITY_SOURCE_UNAVAILABLE');
      assert.equal(revoked.result, null);
      assert.equal(revoked.status, 'failed');
    }
  } finally { photoShared = true; completedRevision = null; }
});
