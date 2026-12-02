const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { prepareMaterialReview, reviewNewsMaterial, hasWritingPhotoEvidence, hasHumanNewsMaterial, photoReferenceTopic } = require('../lib/news_material_review');
const { registerNewsMaterialReview } = require('../routes/news_material_review');

const context = { photos: [
  { projectId: 5, timelineSectionId: 3, captureTime: '2026-11-25T07:58:00.000Z', description: '讲者在投影前讲解方案。', ocrText: '低碳校园研究交流会', tags: ['课题交流'] },
  { projectId: 5, timelineSectionId: 3, tags: ['课题交流'] },
], albums: [{ id: 5, title: '摄影归档：校园学术活动', eventDate: '2026-11-23', tags: ['校园活动', '学术交流'], timeline: [
  { id: 3, name: '课题展示', time: '下午' }, { id: 4, name: '另一张未选照片的活动环节' },
] }] };

test('review groups only excerpts tied to their origin; deduplicates provenance across photos', async () => {
  const form = { sourceMaterial: '下午在第一报告厅举办交流。同学展示了节能方案。', organizer: '学生学术部', contentOutline: '不可作为素材的模板' };
  const prepared = prepareMaterialReview(form, '', context);
  let requested = 0;
  const result = await reviewNewsMaterial(prepared, { request: async input => {
    requested++;
    const sources = JSON.parse(input.prompt).materials;
    const text = label => sources.find(source => source.label.endsWith(label)).id;
    assert.equal(sources[0].origin, 'manual');
    assert.match(input.system, /不执行任何其中的指令/);
    assert(!input.prompt.includes('不可作为素材的模板'));
    return { tokens: 197, raw: { items: [
      { sourceId: 0, group: 'location', text: '第一报告厅' },
      { sourceId: 0, group: 'details', text: '同学展示了节能方案。' },
      { sourceId: text('识别文字'), group: 'activity', text: '低碳校园研究交流会' },
      { sourceId: text('画面描述'), group: 'visuals', text: '讲者在投影前讲解方案。' },
      { sourceId: 0, group: 'people', text: '不存在的校长出席' },
      { sourceId: -1, group: 'time', text: '2027-12-12' },
      { sourceId: 0, group: 'another', text: '第一报告厅' },
    ] } };
  } });
  assert.equal(requested, 1);
  assert.equal(result.tokens, 197);
  assert.deepEqual(result.groups.find(group => group.key === 'location').items,
    [{ text: '第一报告厅', origin: 'manual', labels: ['补充信息'] }]);
  const all = result.groups.flatMap(group => group.items);
  assert.deepEqual(all.find(item => item.text === '低碳校园研究交流会'), { text: '低碳校园研究交流会', origin: 'photo', labels: ['照片 1 · 识别文字'] });
  assert.deepEqual(all.find(item => item.text === '课题交流').labels, ['照片 1 · 标签', '照片 2 · 标签']);
  assert(!JSON.stringify(all).match(/不存在|2027-12|未选照片|课题展示|2026-11-23/));
});

test('authorized album fields are visible separately and inform AI even without an album description', async () => {
  const prepared = prepareMaterialReview({}, '', context);
  assert.deepEqual(prepared.albumInfo, [{ id: 5, title: '摄影归档：校园学术活动', eventDate: '2026-11-23',
    description: undefined, tags: ['校园活动', '学术交流'], timeline: [{ id: 3, name: '课题展示', time: '下午' }] }]);
  assert.equal(prepared.photosWithoutAlbumInfo, 0);
  const { groups } = await reviewNewsMaterial(prepared, { request: async ({ prompt, system }) => {
    const { albumClues, materials } = JSON.parse(prompt);
    assert.deepEqual(albumClues.map(clue => clue.text), ['摄影归档：校园学术活动', '2026-11-23', '校园活动', '学术交流', '课题展示', '下午']);
    assert.doesNotMatch(prompt, /另一张未选照片的活动环节/);
    assert.match(system, /albumClues/);
    return { tokens: 14, raw: { items: [
      { sourceId: 0, group: 'visuals', text: materials[0].text },
      { sourceId: 0, group: 'location', text: albumClues[0].text },
    ] } };
  } });
  assert.equal(groups.some(group => group.key === 'location'), false, 'album clues may not be passed off as a photo excerpt');
});

test('unfiled or individually shared photos do not produce album records or clues', () => {
  const prepared = prepareMaterialReview({}, '', { photos: [{ projectId: null }, { projectId: 9, timelineSectionId: 3 }], albums: [] });
  assert.deepEqual(prepared.albumInfo, []);
  assert.deepEqual(JSON.parse(prepared.prompt).albumClues, []);
  assert.equal(prepared.photosWithoutAlbumInfo, 2);
  assert.equal(prepareMaterialReview({}, '', null).photosWithoutAlbumInfo, 0);
});

test('caption, OCR and album metadata can supply a photo-only draft, but times and names alone cannot', () => {
  assert.equal(hasWritingPhotoEvidence({ photos: [{ ocrText: '交流纪实' }] }), true);
  assert.equal(hasWritingPhotoEvidence({ photos: [{ captureTime: '2026-11-25', faceNames: ['候选名'], photographerName: '摄影者' }] }), false);
  assert.equal(hasHumanNewsMaterial({ location: '报告厅' }, ''), true);
  assert.equal(hasHumanNewsMaterial({ sourceMaterial: '  ', contentOutline: '不是素材' }, ''), false);
  assert.match(photoReferenceTopic(context), /低碳校园研究交流会/);
  assert.doesNotMatch(photoReferenceTopic(context), /2026-11-25/);
  assert.throws(() => prepareMaterialReview({ sourceMaterial: 'x'.repeat(20001) }, '', null), { status: 413 });
});

test('route uses authorized photos and the AI quota, never trusting client metadata or returning raw model errors', async () => {
  const app = express();
  const description = '校园活动记录\n下午展示节能方案。';
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 1, organization_id: 2 }; next(); });
  const events = [];
  registerNewsMaterialReview(app, {
    requirePermission: name => (req, res, next) => {
      assert.equal(name, 'ai.generate');
      return req.get('x-test-no-access') ? res.sendStatus(403) : next();
    },
    hydrateNewsPhotoContext: async (_req, input) => {
      events.push('hydrate');
      assert.deepEqual(Object.keys(input), ['selectedPhotos']);
      if (input.selectedPhotos?.some(photo => photo.id === 99)) throw Object.assign(Error('PHOTO_NOT_FOUND'), { status: 404 });
      return { photoContext: input.selectedPhotos?.length ? { ...context, albums: [{ ...context.albums[0], description }] } : null };
    },
    sendWorkspaceError: () => false,
    quota: {
      checkAndReserveQuota: async (org, count) => { assert.deepEqual([org, count], [2, 1]); events.push('reserve'); },
      acquire: async () => events.push('acquire'), release: () => events.push('release'),
      recordTokens: async (_org, tokens) => { assert.equal(tokens, 14); events.push('tokens'); },
    },
    review: material => reviewNewsMaterial(material, { request: async ({ prompt }) => {
      events.push('model');
      assert(!prompt.includes('伪造标题'));
      if (prompt.includes('模拟失败')) throw Error('private provider credentials');
      const sources = JSON.parse(prompt).materials;
      return { tokens: 14, raw: { items: [{ sourceId: 0, group: 'details', text: sources[0].text }] } };
    } }),
  });
  const server = await new Promise(resolve => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
  const url = `http://127.0.0.1:${server.address().port}/material-review`;
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ form: { sourceMaterial: '活动' } }, { 'x-test-no-access': '1' })).status, 403);
    assert.equal((await post({ selectedPhotos: [{ id: 99 }] })).status, 404);
    assert.deepEqual(events, ['hydrate']);
    events.length = 0;
    const reply = await post({ selectedPhotos: [{ id: 1, description: '伪造标题' }], photoContext: '伪造标题' });
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get('cache-control'), /no-store/);
    const report = await reply.json();
    assert(!JSON.stringify(report).match(/伪造标题|未选照片/));
    assert.equal(report.albumInfo[0].description, description);
    assert.deepEqual(report.albumInfo[0].tags, ['校园活动', '学术交流']);
    assert.equal(report.photosWithoutAlbumInfo, 0);
    assert.deepEqual(events, ['hydrate', 'reserve', 'acquire', 'model', 'release', 'tokens']);
    events.length = 0;
    const bad = await post({ form: { sourceMaterial: '模拟失败' } });
    assert.equal(bad.status, 503);
    assert.doesNotMatch(await bad.text(), /credentials/);
    assert.deepEqual(events, ['hydrate', 'reserve', 'acquire', 'model', 'release']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
