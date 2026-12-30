const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const ai = require('../lib/ai_photo_search');
const { resolveSearchIntent, equivalents } = require('../lib/photo_search_intent');
const people = [{ id: 11, name: '甲老师', photoCount: 5 }, { id: 12, name: '乙老师', photoCount: 3 }];
const options = { orgId: 2, unitId: 7, userId: 47, workspaceEnabled: true, faceSearchAllowed: true };
const mock = (name, exports) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
let interpretation;
let queries;
let totals;
let streamPhotos;
let visualReview;
let indexedCandidates;
function reset(plan, { degraded = false, counts = [0] } = {}) {
  queries = [];
  totals = counts.slice();
  streamPhotos = null;
  indexedCandidates = [101];
  interpretation = { plan: ai.normalizePhotoSearchPlan(plan), aiUsed: !degraded, cached: true,
    fallbackReason: degraded ? 'timeout' : null };
}
mock('../db', { pool: { query: async (sql, params = []) => {
  const unquoted = sql.replace(/'(?:''|[^'])*'/g, '');
  assert.equal((unquoted.match(/\?/g) || []).length, params.length, 'every SQL value is bound');
  queries.push({ sql, params });
  if (sql.includes('FROM face_persons fp\n')) return [people.filter(person => params.at(-1).includes(person.name.toLowerCase()))];
  if (sql.includes('AS visualCandidateId')) return [sql.includes('p.id > ?')
    ? indexedCandidates.filter(id => id > params.at(-2)).slice(0, params.at(-1)).map(visualCandidateId => ({ visualCandidateId }))
    : indexedCandidates.map(visualCandidateId => ({ visualCandidateId }))];
  if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: totals.shift() ?? 0 }]];
  if (sql.includes('AS relevanceScore')) return [streamPhotos
    ? streamPhotos.slice(params.at(-1), params.at(-1) + params.at(-2))
    : [{ id: 101, type: 'image', description: '红色外套', tags: '[]' }]];
  if (sql.includes('JOIN LATERAL')) return [[{ photoId: 103, startSeconds: 189.25, endSeconds: 194, spoken: '今天给大家介绍校准流程' }]];
  if (sql.includes('SELECT DISTINCT pf.photo_id AS photoId')) return [[{ photoId: 101, personId: 11, name: '甲老师' }]];
  throw Error('Unexpected SQL');
} } });
let resolveMedia = value => value;
mock('../lib/media_access', { buildMediaUrl: (...args) => resolveMedia(...args) });
mock('../lib/ai_photo_search', { ...ai, interpretPhotoSearch: async () => interpretation });
mock('../lib/search_visual_index', { ...require('../lib/search_visual_index'),
  reviewCandidates: async request => visualReview(request) });
const { searchPhotos } = require('../lib/photo_search');

test('named album intent keeps the album year and garment even when the model splits the name or generalizes clothing', () => {
  const q = 'ALICE　 CHEN 2026年 青舟青年发展协会年度交流会 穿红色外套';
  const plan = resolveSearchIntent(q, {
    people: ['Alice Chen'], projects: ['青舟青年发展协会年度交流会'],
    mustTerms: ['Alice', 'Chen', '红色衣服'], dateFrom: '2026-01-01', dateTo: '2026-12-31',
    termGroups: [['红色外套', '红色衣服', '红色夹克']],
  }, [{ id: 21, name: 'Alice Chen' }]);
  assert.deepEqual(plan.people, ['Alice Chen']);
  assert.equal(plan.albumYear, 2026);
  assert.equal(plan.dateFrom, null);
  assert.equal(plan.dateTo, null);
  assert.deepEqual(plan.mustTerms, ['红色外套']);
  assert.deepEqual(plan.termGroups, [['红色外套', '红色夹克']]);
});

test('quality search uses mutually exclusive stored-label buckets with the same score cutoffs as album culling', async () => {
  for (const quality of ['medium', 'rejected', 'recommended']) {
    reset({ quality });
    await searchPhotos({ ...options, q: '', enableAi: false });
    const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.ok(count);
    assert.doesNotMatch(count.sql, /ai_score\s*(?:>=|<)\s*55/,
      '41-54 point medium photos must not also match rejected search');
    assert.match(count.sql, /CASE[\s\S]+END = \?/);
    assert.ok(count.params.includes(quality));
  }
});

test('anonymous clothing reads all scoped stored candidates in bounded batches without a 128-photo recall cap', async () => {
  process.env.SEARCH_VISUAL_ENABLED = '1';process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED = '1';
  try {
    reset({ mustTerms: ['白衣服'] }, { counts: [300] });
    indexedCandidates = Array.from({ length: 300 }, (_, i) => i + 501);
    const reviews = [];
    visualReview = async request => { reviews.push(request);return { matchedIds: request.candidates.map(p => p.id), unknownIds: [], candidateCount: request.candidates.length, pending: 0, uncertain: 0, checked: request.candidates.length, rejected: 0, queued: 0, unavailable: false }; };
    const result = await searchPhotos({ ...options, q: '白衣服', projectIds: [76] });
    assert.equal(result.total, 300);assert.equal(result.search.visual.truncated, false);
    assert.equal(reviews.length, 2);assert.deepEqual(reviews.map(r => r.candidates.length), [256, 44]);
    assert.ok(reviews.every(r => r.request.anonymous && r.request.personId === null && r.enqueue === false));
    for (const candidate of queries.filter(q => q.sql.includes('AS visualCandidateId'))) {
      assert.match(candidate.sql, /p.project_id IN \(\?\)/);assert.match(candidate.sql, /COALESCE\(pr.unit_id, p.unit_id\) = \?/);
      assert.ok(!candidate.params.some(value => typeof value === 'string' && value.includes('白')));
    }
    const count = queries.find(q => q.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.ok(count.params.some(value => Array.isArray(value) && value.length === 300));
  } finally { delete process.env.SEARCH_VISUAL_ENABLED;delete process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED; }
});

test('ordinary content search includes detailed descriptions without altering any permission predicates', async () => {
  reset({ mustTerms: ['羽绒服'] });
  await searchPhotos({ ...options, q: '羽绒服' });
  const count = queries.find(q => q.sql.startsWith('SELECT COUNT(*) AS total'));
  assert.match(count.sql, /p.detailed_description/);
  assert.match(count.sql, /p.organization_id = \?/);
  assert.match(count.sql, /restricted_to_user_id/);
});

test('asset-only literals cannot expand to a photographer, album, transcript, or hidden faces in selection mode', async () => {
  const q = '赵星河';
  reset({ people: [q], photographers: [q], projects: [q], termGroups: [[q, '活动']] });
  const result = await searchPhotos({ ...options, q, ownPhotosOnly: true, related: true,
    collegeWindow: { scope: { orgId: 2, unitId: 7 }, workspace: { userId: 47, ownPhotosOnly: true }, excluded: [] } });
  assert.deepEqual(result.search.plan.termGroups, [[q]]);
  assert.equal(result.search.notice, null);
  assert.equal(result.search.matchType, 'strict');
  assert.deepEqual(result.search.matchedPeople, []);
  const count = queries.find(({ sql }) => sql.startsWith('SELECT COUNT(*) AS total'));
  assert.match(count.sql, /p\.photographer_id = \?/);
  assert.match(count.sql, /p\.detailed_description/);
  assert.ok(count.params.includes('%赵星河%'));
  assert.doesNotMatch(count.sql, /1 = 0|pr\.description|pr\.name|pts\.name|u\.name|photo_video_semantics|photo_faces|face_persons/);
});

test('activity scope survives related candidates and semantic verification of a registered subject', async () => {
  const q = '甲老师 招新 红衣服';
  const model = { people: ['甲老师'], mustTerms: ['红衣服'], shouldTerms: ['招新'], projects: ['招新'] };
  const checkActivity = ({ sql, params }) => {
    assert.match(sql, /pf_person\.person_id IN/);
    assert.match(sql, /pr\.description/);
    assert.ok(params.includes('%招新%'));
    assert.ok(!params.includes('%红衣服%'));
  };
  reset(model);
  const related = await searchPhotos({ ...options, q, related: true });
  checkActivity(queries.find(({ sql }) => sql.startsWith('SELECT COUNT(*) AS total')));
  assert.equal(related.search.relaxed, true);
  assert.doesNotMatch(related.search.relaxedHint, /招新/);
  process.env.SEARCH_VISUAL_ENABLED = '1';
  process.env.SEARCH_VISUAL_SEMANTIC_ENABLED = '1';
  try {
    reset(model);
    let reviewed;
    visualReview = async ({ request }) => { reviewed = request; return { matchedIds: [], unknownIds: [101] }; };
    await searchPhotos({ ...options, q, unconfirmed: true });
    assert.deepEqual(reviewed.positive, [{ kind: 'color', value: 'red' }]);
    checkActivity(queries.find(({ sql }) => sql.includes('AS visualCandidateId')));
    checkActivity(queries.find(({ sql }) => sql.startsWith('SELECT COUNT(*) AS total')));
  } finally {
    delete process.env.SEARCH_VISUAL_ENABLED;
    delete process.env.SEARCH_VISUAL_SEMANTIC_ENABLED;
  }
});

test('analysis coverage is requested only on the first empty album content search', async () => {
  let reads = 0;
  const progress = {visiblePhotos:4, pendingPhotos:2};
  const album = {...options, projectId:17, q:'学术报告横幅', readAlbumAnalysisProgress:async () => { reads++; return progress; }};
  for (const [extra, plan, count] of [
    [{page:2}, {mustTerms:['横幅']}, 0],
    [{projectId:null}, {mustTerms:['横幅']}, 0],
    [{q:'DSC9999.jpg'}, {}, 0],
    [{q:'甲老师'}, {people:['甲老师']}, 0],
    [{q:'视频'}, {mediaType:'video'}, 0],
    [{q:'画面中只有一人拿着横幅'}, {personCount:1, mustTerms:['横幅']}, 0],
    [{q:'独自举着横幅'}, {peopleOnly:true, mustTerms:['横幅']}, 0],
    [{q:'上月的横幅'}, {dateFrom:'2026-11-01', dateTo:'2026-11-30', mustTerms:['横幅']}, 0],
    [{q:'报到环节的横幅'}, {timelineSections:['报到'], mustTerms:['横幅']}, 0],
    [{q:'编辑推荐的照片'}, {}, 0],
    [{}, {mustTerms:['横幅']}, 1],
  ]) {
    reset(plan, {counts:[count]});
    const result = await searchPhotos({...album, ...extra});
    assert.equal(result.search.analysisProgress, undefined, extra.q || album.q);
  }
  assert.equal(reads, 0);
  reset({mustTerms:['横幅']});
  assert.deepEqual((await searchPhotos(album)).search.analysisProgress, progress);
  assert.equal(reads, 1);
});

test('search cards cite the matching field on each photo and omit unverified sources', async () => {
  reset({ mustTerms: ['接力赛'] }, { counts: [8] });
  streamPhotos = [
    { id: 101, tags: ['接力赛'] }, { id: 102, ocrText: '第六届接力赛' },
    { id: 103, description: '接力赛交接棒' }, { id: 104, projectName: '学院接力赛' },
    { id: 105, tags: ['观众'] },
    { id: 106, evidenceDescription: '🏅'.repeat(30) + '甲组接力赛交棒' + '🏃'.repeat(30) },
    { id: 107, evidenceAlbumDescription: '本相册收录校园接力赛决赛' },
    { id: 108, evidenceAlbumTags: '["校园接力赛","运动会"]' },
  ];
  const result = await searchPhotos({ ...options, q: '接力赛' });
  assert.deepEqual(result.list.map(row => row.matchEvidence?.source),
    ['tag', 'ocr', 'description', 'album', undefined, 'description', 'albumDescription', 'albumTag']);
  assert.ok(result.list.slice(0,4).every(row => row.matchEvidence.text === '接力赛'));
  assert.match(queries.find(q => q.sql.includes('AS relevanceScore')).sql, /p.detailed_description AS evidenceDescription/);
  assert.equal(result.list[1].matchEvidence.excerpt, '第六届接力赛');
  const excerpt = result.list[5].matchEvidence.excerpt;
  assert.ok(excerpt.startsWith('…') && excerpt.endsWith('…') && excerpt.isWellFormed());
  assert.match(excerpt, /甲组接力赛交棒/);
  assert.equal(result.list[5].evidenceDescription, undefined);
  assert.equal(result.list[5].detailedDescription, undefined);
  assert.deepEqual(result.list[6].matchEvidence, { source: 'albumDescription', text: '接力赛', excerpt: '本相册收录校园接力赛决赛' });
  assert.deepEqual(result.list[7].matchEvidence, { source: 'albumTag', text: '接力赛', excerpt: '校园接力赛' });
  assert.equal(result.list[6].evidenceAlbumDescription, undefined);
  assert.equal(result.list[7].evidenceAlbumTags, undefined);
  reset({ mustTerms: ['接力赛'] }, { counts: [1] });
  await searchPhotos({ ...options, userId: null, q: '接力赛' });
  assert.doesNotMatch(queries.find(q => q.sql.includes('AS relevanceScore')).sql, /AS evidence(?:Description|AlbumDescription|AlbumTags)/);

});

test('only visible video hits missing a stronger explanation read a timed transcript excerpt', async () => {
  const run = async overrides => {
    reset({ mustTerms: ['校准'] }, { counts: [3] });
    streamPhotos = [{ id: 101, type: 'image' }, { id: 102, type: 'video', tags: ['校准'] }, { id: 103, type: 'video' }];
    return searchPhotos({ ...options, q: '校准', faceSearchAllowed: false, ...overrides });
  };
  const result = await run({});
  assert.deepEqual(result.list[2].matchEvidence, { source: 'transcript', text: '校准', excerpt: '今天给大家介绍校准流程', startSeconds: 189.25, endSeconds: 194 });
  assert.deepEqual(queries.find(query => query.sql.includes('JOIN LATERAL')).params.at(-1), [103]);
  await run({ userId: null });
  assert.ok(!queries.some(query => query.sql.includes('JOIN LATERAL')));
  await run({ collegeWindow: { scope: { orgId: 2, unitId: 7 }, workspace: { userId: 47 }, excluded: [] } });
  assert.ok(!queries.some(query => query.sql.includes('JOIN LATERAL')));
});

test('own-only search filters real photo rows and totals even with requested people access or shared albums', async () => {
  reset({ mustTerms: ['活动'] }, { counts: [1] });
  await searchPhotos({ ...options, ownPhotosOnly: true, q: '活动', includeSharedAlbums: true, scope: { type: 'workspace' } });
  const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  const list = queries.find(query => query.sql.includes('AS relevanceScore'));
  for (const query of [count, list]) {
    assert.match(query.sql, /p\.photographer_id = \?/);
    assert.match(query.sql, /p\.organization_id = \?/);
    assert.match(query.sql, /FROM internal_shares s/);
    assert.ok(query.params.includes(47));
  }
  assert.ok(queries.every(query => !query.sql.includes('FROM face_persons')));
});

test('generic single-person photos use an exact usable-face count, never literal caption keywords', async () => {
  for (const q of ['单人照', '单人照片', '请帮我找单人照', '照片里只有一个人', '独照']) {
    reset(ai.heuristicPhotoSearchPlan(q), { counts: [1] });
    const result = await searchPhotos({ ...options, q, enableAi: false });
    assert.equal(result.search.plan.personCount, 1, q);
    assert.deepEqual(result.search.plan.mustTerms, [], q);
    assert.ok(result.search.chips.includes('单人照'), q);
    const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.match(count.sql, /SELECT COUNT\(\*\) FROM photo_faces pf_count/);
    assert.match(count.sql, /pf_count\.organization_id = p\.organization_id/);
    assert.match(count.sql, /JSON_CONTAINS\(p.tags, '"单人"'\)/);
    assert.match(count.sql, /JSON_CONTAINS\(p.tags, '"多人"'\)/);
    assert.match(count.sql, /legacy_blocked/);
    assert.match(count.sql, /\) = \?/);
    assert.ok(count.params.includes(1));
    assert.ok(!count.params.some(value => typeof value === 'string' && /单人|独照|一个人/.test(value)));
    assert.ok(count.sql.includes('NOT ' + require('../lib/queries/photos').VIDEO_MEDIA_SQL));
    assert.deepEqual(count.params.slice(0, 3), [2, 7, 47]);
  }
});

test('generic single-person filtering keeps face authorization and does not invent counts from model prose', async () => {
  reset(ai.heuristicPhotoSearchPlan('单人照'));
  const denied = await searchPhotos({ ...options, q: '单人照', faceSearchAllowed: false });
  assert.equal(denied.total, 0);
  assert.match(denied.search.notice, /未获授权/);
  assert.ok(queries.every(query => !query.sql.includes('FROM face_persons') && !query.sql.includes('FROM photo_faces pf_count')));
  assert.match(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql, /1 = 0/);
  for (const q of ['只有舞台', '仅有红衣', '不要单人照', '不只有一个人', '单人床', '单人沙发']) {
    const plan = resolveSearchIntent(q, { peopleOnly: true, personCount: 1 }, people);
    assert.equal(plan.personCount, null, q);
  }
  const named = resolveSearchIntent('甲老师单人照', {}, people);
  assert.equal(named.personCount, 1);
  assert.deepEqual(named.people, ['甲老师']);
  const aiProse = resolveSearchIntent('请帮我找单人照', { mustTerms: ['单人'],
    shouldTerms: ['单人照', '独自', '一人', '个人照', '独照', '单个人', '一个人'] }, people);
  assert.deepEqual(aiProse.mustTerms, []);
  assert.deepEqual(aiProse.shouldTerms, []);
});

test('workspace search matches unfiled live shares without matching expired, private or unrelated albums', async () => {
  const q = 'CampusEvent42.JPG', scope = { type: 'workspace' };
  reset({ mustTerms: [q] }, { counts: [4] });
  await searchPhotos({ ...options, q, faceSearchAllowed: false, includeSharedAlbums: true, scope });
  const { sql: count, params } = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  const db = new DatabaseSync(':memory:');
  try {
    db.function('NOW', () => 100);
    db.function('SUBSTRING_INDEX', (value, delimiter, count) => value == null ? null : value.split(delimiter).slice(0, count).join(delimiter));
    db.function('REGEXP', (pattern, value) => value == null ? null : Number(new RegExp(pattern).test(value)));
    db.function('JSON_UNQUOTE', value => value);
    db.function('JSON_SEARCH', { varargs: true }, () => { throw Error('This scope fixture contains no video transcripts'); });
    db.exec(`CREATE TABLE photos(id, photographer_id, project_id, unit_id, organization_id, timeline_section_id,
      title, original_filename, description, detailed_description, ocr_text, tags, type, url, playback_url);
      CREATE TABLE users(id, name, nickname, student_no);
      CREATE TABLE projects(id, name, unit_id, organization_id, restricted_to_user_id, description, tags);
      CREATE TABLE project_timeline_sections(id, name);
      CREATE TABLE photo_video_semantics(photo_id, analysis_json);
      CREATE TABLE internal_shares(id, project_id, organization_id, source_unit_id, target_unit_id, target_user_id,
        share_type, mode, revoked_at, expires_at, folder_share_id);
      CREATE TABLE folder_shares(id, organization_id, source_unit_id, target_unit_id, target_user_id, mode, revoked_at, expires_at);
      INSERT INTO folder_shares VALUES (21,2,8,7,NULL,'read',NULL,NULL),(22,2,8,7,NULL,'read',99,NULL);
      INSERT INTO internal_shares VALUES
        (2,2,2,8,7,NULL,'album','read',NULL,NULL,NULL),
        (3,3,2,8,7,47,'album','collaborate',NULL,101,NULL),
        (4,4,2,8,7,NULL,'album','read',NULL,NULL,21),
        (5,5,2,8,7,48,'album','read',NULL,NULL,NULL),
        (6,6,2,8,7,NULL,'album','read',99,NULL,NULL),
        (7,7,2,8,7,NULL,'album','read',NULL,100,NULL),
        (8,8,2,8,7,NULL,'album','copy',NULL,NULL,NULL),
        (9,9,2,8,6,NULL,'album','read',NULL,NULL,NULL),
        (10,10,3,8,7,NULL,'album','read',NULL,NULL,NULL),
        (11,11,2,8,7,NULL,'album','read',NULL,NULL,NULL),
        (12,12,2,8,7,NULL,'album','read',NULL,NULL,22),
        (13,13,2,6,7,NULL,'album','read',NULL,NULL,NULL),
        (14,2,2,8,7,47,'album','read',NULL,NULL,NULL),
        (15,15,2,8,7,NULL,'album','read',NULL,NULL,NULL);`);
    const insertProject = db.prepare('INSERT INTO projects(id,name,unit_id,organization_id,restricted_to_user_id) VALUES (?,NULL,?,?,?)');
    const insertPhoto = db.prepare('INSERT INTO photos VALUES (?,?,?,?,?,NULL,NULL,?,NULL,NULL,NULL,NULL,?,NULL,NULL)');
    for (let id = 1; id <= 15; id++) {
      if (id !== 1) insertProject.run(id, 8, id === 10 ? 3 : 2, id === 11 ? 48 : null);
      insertPhoto.run(id, id === 1 || id === 3 ? 47 : 48, id === 1 ? null : id,
        id === 1 ? 7 : 8, id === 10 ? 3 : 2, id === 15 ? 'Unrelated.JPG' : q, 'image');
    }
    const ids = db.prepare(count.replace('COUNT(*) AS total', 'p.id AS id') + ' ORDER BY p.id');
    assert.deepEqual(ids.all(...params).map(row => row.id), [1, 2, 3, 4]);

    db.exec(`UPDATE projects SET description='本相册记录社团活动' WHERE id IN (2, 5, 10, 11);
      UPDATE projects SET tags='["学生社团","活动"]' WHERE id IN (3, 9, 12)`);
    const topic = '社团';
    reset({ mustTerms: [topic] });
    await searchPhotos({ ...options, q: topic, mediaType: 'image', faceSearchAllowed: false, includeSharedAlbums: true, scope });
    const albumSearch = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    const albumIds = db.prepare(albumSearch.sql.replace('COUNT(*) AS total', 'p.id AS id') + ' ORDER BY p.id');
    assert.deepEqual(albumIds.all(...albumSearch.params).map(row => row.id), [2, 3], 'Album metadata matches only visible albums');

    db.exec('UPDATE internal_shares SET revoked_at=100 WHERE project_id=2; UPDATE folder_shares SET revoked_at=100 WHERE id=21');
    assert.deepEqual(ids.all(...params).map(row => row.id), [1, 3], 'Revocation is evaluated in the search itself');
    assert.deepEqual(albumIds.all(...albumSearch.params).map(row => row.id), [3], 'An expired grant cannot match album metadata');
  } finally { db.close(); }
});

test('a request cannot expand a folder, album, legacy or anonymous search to other shared albums', async () => {
  for (const scopeOptions of [{ scope: { type: 'folder' }, projectIds: [3] }, { projectId: 3 },
    { unitId: null }, { userId: null }, { workspaceEnabled: false }]) {
    reset({});
    await searchPhotos({ ...options, q: '', scope: { type: 'workspace' }, includeSharedAlbums: true, ...scopeOptions });
    const query = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.doesNotMatch(query.sql, /FROM internal_shares/);
  }
});

test('folder scope applies to counts, streamed batches and visual candidates without weakening person conditions', async () => {
  reset({ people: ['甲老师'], mustTerms: ['红衣服'] }, { counts: [1] });
  const scope = { type: 'folder', id: 'meeting', name: '会议', includeDescendants: true };
  const result = await searchPhotos({ ...options, q: '红衣服的甲老师', projectIds: [83, 84, 83], scope,
    onProgress: async () => {} });
  assert.deepEqual(result.search.scope, scope);
  for (const query of queries.filter(query => query.sql.includes('LEFT JOIN projects pr'))) {
    assert.ok(query.sql.includes('p.project_id IN (?)'));
    assert.ok(query.params.some(value => Array.isArray(value) && JSON.stringify(value) === '[83,84]'));
    assert.ok(query.sql.includes('COALESCE(pr.unit_id, p.unit_id) = ?'));
    if (!query.sql.includes('FROM face_persons fp')) assert.ok(query.sql.includes('pf_person.person_id IN (?)'));
  }
  reset({ people: ['甲老师'] });
  const empty = await searchPhotos({ ...options, q: '甲老师', projectIds: [] });
  assert.equal(empty.total, 0);
  assert.match(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql, /1 = 0/);
});

test('a complete camera filename is literal: no AI identity/date/clothing filters, with ACL and folder scope intact', async () => {
  const q = '2026-10-01_甲老师单人照.MOV';
  reset({ people: ['甲老师'], dateFrom: '2026-10-01', dateTo: '2026-10-01', mustTerms: ['单人照'] }, { counts: [1] });
  streamPhotos = [{ id: 101, type: 'video', originalFilename: q }];
  const result = await searchPhotos({ ...options, q, projectIds: [83, 84] });
  assert.equal(result.search.aiUsed, false);
  assert.deepEqual(result.search.plan.people, []);
  assert.equal(result.search.plan.dateFrom, null);
  assert.equal(result.search.plan.dateTo, null);
  assert.deepEqual(result.search.plan.mustTerms, [q]);
  assert.equal(result.search.plan.peopleOnly, false);
  assert.equal(result.list[0].originalFilename, q);
  assert.ok(queries.every(query => !query.sql.includes('FROM face_persons fp\n')));
  const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  assert.deepEqual(count.params.slice(0, 4), [2, 7, 47, [83, 84]]);
  assert.match(count.sql, /p\.original_filename/);
  assert.ok(count.params.includes('%2026-10-01#_甲老师单人照.mov%'));
});

test('folder references widen only their authorized scope; caller-supplied IDs without server scope are ignored', async () => {
  reset({ mustTerms: ['Original.JPG'] }, { counts: [1] });
  await searchPhotos({ ...options, q: 'Original.JPG', projectIds: [81, 76], sharedProjectIds: [76, 999], scope: { type: 'folder', id: 'business' } });
  for (const query of queries.filter(q => q.sql.includes('LEFT JOIN projects pr'))) {
    assert.match(query.sql, /\(COALESCE\(pr.unit_id, p.unit_id\) = \? OR p.project_id IN \(\?\)\)/);
    assert.ok(query.params.some(value => Array.isArray(value) && JSON.stringify(value) === '[76]'));
    assert.ok(query.params.some(value => Array.isArray(value) && JSON.stringify(value) === '[81,76]'));
    assert.match(query.sql, /pr.restricted_to_user_id = \?/);
  }
  assert.deepEqual(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).params.slice(0, 5), [2, 7, [76], 47, [81, 76]]);
  reset({ mustTerms: ['Original.JPG'] });
  await searchPhotos({ ...options, q: 'Original.JPG', sharedProjectIds: [76] });
  assert.ok(queries.filter(q => q.sql.includes('LEFT JOIN projects pr')).every(q => !q.sql.includes('OR p.project_id IN (?)')));
});

test('registry lookup counts only name-matched people without materializing all usable faces', async () => {
  reset({ people: ['甲老师'], mustTerms: ['红衣服'] }, { counts: [1] });
  await searchPhotos({ ...options, q: '红衣服的甲老师' });
  const registry = queries.find(query => query.sql.includes('FROM face_persons fp\n'));
  assert.ok(registry, 'the real search path must resolve its person registry');
  assert.ok(registry.sql.includes('WHERE photoCount > 0'), 'inactive and inaccessible profiles must be excluded');
  assert.ok(registry.sql.includes('COUNT(DISTINCT pfc.photo_id)'));
  assert.ok(registry.sql.includes('pfc.person_id = fp.id'));
  assert.ok(registry.sql.includes('pfc.organization_id <=> fp.organization_id'));
  assert.match(registry.sql, /COALESCE\(pr.unit_id, p.unit_id\) = \?/);
  assert.match(registry.sql, /pr.restricted_to_user_id = \?/);
  assert.ok(registry.sql.includes("pfc.status NOT IN ('rejected', 'deleted', 'legacy_blocked')"));
  assert.ok(registry.sql.includes('fp.organization_id = ?'));
  assert.match(registry.sql, /LOCATE\(LOWER\(REGEXP_REPLACE\(TRIM\(fp\.name\)/);
  assert.ok(registry.sql.includes('ORDER BY photoCount DESC, updated_at DESC'));
  assert.deepEqual(registry.params, [2, 7, 47, 2, '红衣服的甲老师']);
});

async function personRankedPage(q, plan = {}, overrides = {}) {
  reset(plan);
  // Streaming requests issue the ranked query even when the filter cannot match.
  streamPhotos = [];
  await searchPhotos({ ...options, q, ...overrides, onProgress: async () => {} });
  return queries.find(query => query.sql.includes('AS relevanceScore'));
}

function createRankedPhotoDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE photos(id, uuid, project_id, timeline_section_id, url, thumb_url, playback_url,
    title, original_filename, description, adjustments, tags, description_source, tags_source, ocr_text,
    ai_status, ai_error, ai_started_at, ai_finished_at, ai_score REAL, ai_quality, type, photographer_id,
    capture_time, created_at, updated_at, organization_id, unit_id, detailed_description, copy_origin_id, source_attribution);
    CREATE TABLE users(id, name, nickname);
    CREATE TABLE projects(id, name, unit_id, restricted_to_user_id, description, tags);
    CREATE TABLE project_timeline_sections(id, name, section_time);`);
  return db;
}

function localPhotoSearch(t) {
  const db = createRankedPhotoDb();
  t.after(() => db.close());
  db.function('SUBSTRING_INDEX', (value, delimiter, count) => value?.split(delimiter).slice(0, count).join(delimiter) ?? null);
  db.function('REGEXP', (pattern, value) => Number(new RegExp(pattern).test(value)));
  db.function('REGEXP_REPLACE', (value, pattern, replacement) => value?.replace(new RegExp(pattern, 'giu'), replacement) ?? null);
  const query = t.mock.method(require('../db').pool, 'query', async (sql, params) => [db.prepare(sql).all(...params)]);
  const find = (q, extra = {}) => {
    reset(ai.heuristicPhotoSearchPlan(q), { degraded: true });
    return searchPhotos({ ...options, q, faceSearchAllowed: false, mediaType: 'image', ...extra });
  };
  return { db, query, find };
}

test('photo captions about editors and photography survive while actual credit lines are excluded', async t => {
  const { db, find } = localPhotoSearch(t);
  db.exec(`INSERT INTO photos(id, organization_id, unit_id, title) VALUES
    (1,2,7,'编辑部张老师在台上发言'), (2,2,7,'摄影比赛冠军张老师领奖'), (3,2,7,'摄影：张老师');`);
  const result = await find('张老师');
  assert.equal(result.total, 2);
  assert.deepEqual(result.list.map(row => [row.id, row.matchEvidence]),
    [2, 1].map(id => [id, { source: 'title', text: '张老师' }]));

  db.exec(`INSERT INTO photos(id, organization_id, unit_id, title) VALUES
    (4,2,7,'张老师摄影比赛获奖'), (5,2,7,'张老师（摄影）'), (6,2,7,'张老师摄'),
    (7,2,7,'图文 | 李同学、张老师'), (8,2,7,'编辑 张老师'), (9,2,7,'摄影张老师'),
    (10,2,7,'（摄影：方舟）张老师在会上发言'), (11,2,7,'(摄影:方舟)张老师在会上发言'),
    (12,2,7,'摄影\u3000张老师'), (13,2,7,'（摄影：张老师）方舟在会上发言');`);
  assert.deepEqual((await find('张老师')).list.map(row => row.id), [11, 10, 4, 2, 1]);
});

test('compact name queries cannot match an album description alone when face search and AI are unavailable', async t => {
  const { db, find } = localPhotoSearch(t);
  db.exec(`INSERT INTO projects(id, unit_id, description) VALUES (10,7,'张老师招新，王婧琦发言');
    INSERT INTO photos(id, organization_id, project_id, title) VALUES
      (1,2,10,NULL), (2,2,10,'招新现场'), (3,2,10,'代表发言'), (4,2,10,'摄影：张老师');`);
  const counts = [];
  for (const q of ['张老师招新', '王婧琦发言']) {
    const result = await find(q, { pageSize: 1 });
    counts.push([q, result.total, result.hasMore, result.list.map(row => row.id)]);
  }
  assert.deepEqual(counts, [['张老师招新', 0, false, []], ['王婧琦发言', 0, false, []]]);

  db.exec(`UPDATE photos SET title='张老师' WHERE id=2;
    INSERT INTO projects(id, unit_id, description) VALUES (11,7,'校庆');
    INSERT INTO photos(id, organization_id, project_id, title) VALUES (5,2,11,'张老师');`);
  const hit = await find('张老师招新');
  assert.deepEqual(hit.list.map(row => row.id), [2]);
  assert.deepEqual(hit.list[0].matchEvidence, { source: 'title', text: '张老师' });
});

test('non-person activity queries still match album text without photo captions', async t => {
  const { db, find } = localPhotoSearch(t);
  db.exec(`INSERT INTO projects(id, unit_id) VALUES (10,7);
    INSERT INTO photos(id, organization_id, project_id) VALUES (1,2,10), (2,2,10);`);
  const label = db.prepare('UPDATE projects SET description=?');
  for (const q of ['招新', '摄影比赛', '学生会招新', '文创招新', '文艺部招新', '马拉松招新', '新生代表发言', '文化节发言', '高年级发言']) {
    label.run(q);
    const result = await find(q);
    assert.deepEqual(result.list.map(row => row.id), [2, 1], q);
    assert.equal(result.list[0].matchEvidence.source, 'albumDescription', q);
  }
});

test('surname with a title requires photo evidence before counting and paging an activity album', async t => {
  const { db, query, find } = localPhotoSearch(t);
  db.exec(`INSERT INTO projects(id, unit_id, description) VALUES (10, 7, '招新现场，张老师出席');
    INSERT INTO photos(id, organization_id, project_id, title, ocr_text) VALUES
      (1,2,10,'张老师',NULL), (2,2,10,NULL,NULL), (3,2,10,NULL,'张老师'),
      (4,2,10,'摄影：张老师',NULL), (5,2,10,'张老师',NULL), (6,2,10,NULL,NULL);`);
  const pages = [];
  for (const page of [1, 2, 3]) {
    const { total, hasMore, list } = await find('张老师 招新', { pageSize: 2, page });
    pages.push({ total, hasMore, ids: list.map(photo => photo.id) });
  }
  assert.deepEqual(pages, [
    { total: 3, hasMore: true, ids: [5, 3] },
    { total: 3, hasMore: false, ids: [1] },
    { total: 3, hasMore: false, ids: [] },
  ]);

  query.mock.resetCalls();
  const last = await find('张老师 招新', { pageSize: 2, page: 2, onProgress() {} });
  assert.equal(last.total, 3);
  assert.deepEqual(last.list.map(row => [row.id, row.matchEvidence]), [[1, { source: 'title', text: '张老师' }]]);
  assert.equal(query.mock.callCount(), 1, 'a short streamed page needs only the ranked query');
});

test('required faces earn one ranking bonus per photo without a second face lookup', async () => {
  const db = createRankedPhotoDb();
  try {
    db.exec(`CREATE TABLE photo_faces(photo_id, organization_id, person_id, status);
      INSERT INTO photos(id,organization_id,unit_id,ai_score) VALUES
        (1,2,7,60),(2,2,7,80),(3,2,7,90),(4,2,7,100),(5,2,8,100);
      INSERT INTO photo_faces VALUES
        (1,2,11,'confirmed'),(1,2,11,'confirmed'),(1,2,12,'deleted'),
        (2,2,11,'confirmed'),(2,2,12,'confirmed'),(3,2,12,'confirmed'),
        (4,3,11,'confirmed'),(4,2,11,'rejected'),(4,2,11,'legacy_blocked'),(5,2,11,'confirmed');`);
    async function ranked(q) {
      const { sql, params } = await personRankedPage(q);
      assert.doesNotMatch(sql.split('AS relevanceScore')[0], /photo_faces/);
      return db.prepare(sql.replaceAll('<=>', 'IS')).all(...params.flat()).map(row => [row.id, row.relevanceScore]);
    }
    assert.deepEqual(await ranked('甲老师'), [[2, 52], [1, 51]]);
    assert.deepEqual(await ranked('甲老师和乙老师同框'), [[2, 52]]);
    assert.deepEqual(await ranked('甲老师不要乙老师'), [[1, 51]]);
    assert.deepEqual(await ranked('只有甲老师'), [[1, 51]]);
    assert.deepEqual(await ranked(''), [[4, 5], [3, 4.5], [2, 4], [1, 3]]);
  } finally { db.close(); }
});

test('any-person ranking binds the union once and requires a positive face filter', async () => {
  const any = await personRankedPage('甲老师或乙老师');
  assert.deepEqual(any.params.filter(Array.isArray), [[11, 12]]);
  assert.match(any.sql, /pf_person\.person_id IN \(\?\)/);
  assert.match(any.sql.split('AS relevanceScore')[0], /\b48\b/);

  const mixed = { people: ['甲老师', '不存在的人'] };
  const partial = await personRankedPage('甲老师或不存在的人', mixed);
  assert.deepEqual(partial.params.filter(Array.isArray), [[11]]);
  assert.match(partial.sql, /pf_person\.person_id IN \(\?\)/);
  assert.match(partial.sql.split('AS relevanceScore')[0], /\b48\b/);
  assert.doesNotMatch(partial.sql, /1 = 0/);

  const missing = await personRankedPage('甲老师和不存在的人', mixed);
  const excluded = await personRankedPage('不要乙老师', { excludePeople: ['乙老师'] });
  const denied = await personRankedPage('只有甲老师', { people: ['甲老师'] }, { faceSearchAllowed: false });
  assert.match(missing.sql, /1 = 0/);
  assert.match(excluded.sql, /pf_excluded\.person_id IN/);
  assert.match(denied.sql, /1 = 0/);
  for (const page of [missing, excluded, denied]) {
    assert.doesNotMatch(page.sql, /pf_person|pf_score|\b48\b/);
  }
});

test('query-bound registry names override model hallucinations and recover long sentences', () => {
  const q = '请帮我找一下活动现场里面穿着红色衣服的甲老师的照片';
  const plan = resolveSearchIntent(q, { people: ['乙老师'], mustTerms: ['红衣服'] }, people);
  assert.deepEqual(plan.people, ['甲老师']);
  assert.ok(plan.termGroups[0].includes('红色外套'));
  const fallback = resolveSearchIntent(q, ai.heuristicPhotoSearchPlan(q), people);
  assert.deepEqual(fallback.people, ['甲老师']);
  assert.deepEqual(fallback.mustTerms, ['红色衣服']);
});

test('single-person and negative-person intent survive incorrect AI plans', () => {
  assert.equal(resolveSearchIntent('甲老师单人照', {}, people).peopleOnly, true);
  const single = resolveSearchIntent('只有甲老师的照片', ai.heuristicPhotoSearchPlan('只有甲老师的照片'), people);
  assert.deepEqual(single.mustTerms, []);
  const negative = resolveSearchIntent('甲老师不要乙老师', { people: ['甲老师', '乙老师'] }, people);
  assert.deepEqual(negative.people, ['甲老师']);
  assert.deepEqual(negative.excludePeople, ['乙老师']);
  assert.deepEqual(negative.mustTerms, []);
});

test('unknown co-occurring people cannot be silently dropped or replaced by related candidates', async () => {
  reset({ people: ['甲老师', '不存在的人'], peopleMode: 'all', mustTerms: ['红衣服'] });
  const result = await searchPhotos({ ...options, related: true, q: '甲老师与不存在的人穿红衣服同框' });
  assert.equal(result.total, 0);
  assert.deepEqual(result.search.plan.people, ['甲老师', '不存在的人']);
  assert.deepEqual(result.search.unknownPeople, ['不存在的人']);
  assert.equal(result.search.relatedAvailable, false);
  assert.ok(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql.includes('1 = 0'));
});

test('equivalent terms are grouped, not independent mandatory keywords or unrelated props', () => {
  const plan = resolveSearchIntent('甲老师发言', { people: ['甲老师'], mustTerms: ['发言'],
    shouldTerms: ['麦克风'], termGroups: [['发言', '演讲'], ['未出现的条件', '合影']] }, people);
  assert.equal(plan.termGroups.length, 1);
  assert.ok(plan.termGroups[0].includes('演讲'));
  assert.ok(!plan.termGroups[0].includes('麦克风'));
  assert.ok(equivalents('红衣服').includes('红色外套'));
  assert.ok(!equivalents('红衣服').includes('红色背景'));
});

test('explicit visual conditions cannot be demoted into optional ranking terms', () => {
  const plan = resolveSearchIntent('甲老师穿红衣服', { people: ['甲老师'], shouldTerms: ['红色外套'] }, people);
  assert.deepEqual(plan.mustTerms, ['红衣服']);
  assert.ok(plan.termGroups[0].includes('红色外套'));
});

test('negated clothing stays an exclusion without a positive prose fragment or excluding its wearer', () => {
  for (const q of ['穿的不是黑衣服的甲老师', '甲老师不是穿黑色衣服', '甲老师不穿黑衣服',
    '甲老师没穿黑色上衣', '不是黑色衣服的甲老师', '甲老师穿的并非黑衣服',
    '甲老师，不要黑衣服', '甲老师，不穿黑衣服。']) {
    const fallback = resolveSearchIntent(q, ai.heuristicPhotoSearchPlan(q), people);
    assert.deepEqual(fallback.people, ['甲老师'], q);
    assert.deepEqual(fallback.excludePeople, [], q);
    assert.deepEqual(fallback.mustTerms, [], q);
    assert.ok(fallback.excludeTerms.some(term => equivalents(term).includes('黑色衣服')), q);
    const incorrectModel = resolveSearchIntent(q, { people: ['甲老师'], mustTerms: ['穿的不是衣服'],
      shouldTerms: ['黑色'], excludeTerms: ['黑衣服', '黑色服装'] }, people);
    assert.deepEqual(incorrectModel.mustTerms, [], 'model fragments must not become additional required keywords');
    assert.deepEqual(incorrectModel.shouldTerms, [], 'negated colors must not improve ranking');
  }
});

test('a negated garment does not remove independent positive scene or co-occurrence constraints', () => {
  const q = '甲老师发言，不穿黑衣服';
  const plan = resolveSearchIntent(q, { people: ['甲老师'], mustTerms: ['穿的不是衣服'], excludeTerms: ['黑衣服'] }, people);
  assert.deepEqual(plan.people, ['甲老师']);
  assert.deepEqual(plan.mustTerms, ['发言']);
  assert.ok(plan.termGroups[0].includes('演讲'));
  const cooccurrence = resolveSearchIntent('甲老师和乙老师同框，不穿黑衣服', {}, people);
  assert.deepEqual(cooccurrence.people, ['甲老师', '乙老师']);
  assert.equal(cooccurrence.peopleMode, 'all');
  assert.deepEqual(cooccurrence.mustTerms, []);
  const excludedPerson = resolveSearchIntent('甲老师不穿黑衣服，不要乙老师', {}, people);
  assert.deepEqual(excludedPerson.people, ['甲老师']);
  assert.deepEqual(excludedPerson.excludePeople, ['乙老师']);
  assert.deepEqual(excludedPerson.mustTerms, []);
});

test('negative clothing uses no positive prose SQL and retains person, scope and permission checks', async () => {
  reset({ people: ['甲老师'], mustTerms: ['穿的不是衣服'], excludeTerms: ['黑衣服'] }, { counts: [1] });
  const result = await searchPhotos({ ...options, q: '穿的不是黑衣服的甲老师' });
  assert.deepEqual(result.search.plan.mustTerms, []);
  assert.deepEqual(result.search.plan.people, ['甲老师']);
  assert.ok(result.search.notice.includes('描述'));
  const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  assert.ok(count.sql.includes('pf_person.person_id IN (?)'));
  assert.ok(count.sql.includes('NOT ('));
  assert.ok(count.params.includes('%黑色衣服%'));
  assert.ok(!count.params.some(value => typeof value === 'string' && value.includes('穿的不是')));
  assert.deepEqual(count.params.slice(0, 3), [2, 7, 47]);
  reset({ people: ['甲老师'], excludeTerms: ['黑衣服'] });
  const denied = await searchPhotos({ ...options, faceSearchAllowed: false, q: '甲老师不穿黑衣服' });
  assert.equal(denied.total, 0);
  assert.ok(queries.every(query => !query.sql.includes('FROM face_persons')));
});

test('visual search recalls identity candidates even when old captions omit clothing, and applies verified IDs last', async () => {
  process.env.SEARCH_VISUAL_ENABLED = '1';
  let reviewed;
  try {
    reset({ people: ['甲老师'], mustTerms: ['绿衣服'] }, { counts: [1] });
    visualReview = async request => { reviewed = request; return { matchedIds: [101], unknownIds: [],
      candidateCount: 1, checked: 1, pending: 0, uncertain: 0, unavailable: false }; };
    const result = await searchPhotos({ ...options, q: '甲老师穿绿衣服', projectIds: [83, 84] });
    assert.equal(result.total, 1);
    assert.deepEqual(reviewed.candidates, [{ id: 101 }]);
    const candidate = queries.find(query=>query.sql.includes('AS visualCandidateId'));
    assert.ok(candidate.sql.includes('pf_person.person_id IN (?)'));
    assert.ok(candidate.sql.includes('p.project_id IN (?)'));
    assert.deepEqual(candidate.params[3], [83, 84]);
    assert.deepEqual(candidate.params.slice(0,3), [2,7,47]);
    assert.ok(!candidate.params.some(value=>typeof value === 'string' && value.includes('绿')));
    const count = queries.find(query=>query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.ok(count.sql.includes('p.id IN (?)'));
    assert.deepEqual(count.params.at(-1),[101]);
    assert.equal(result.search.visual.coverageComplete,true);
    assert.equal(result.search.relatedAvailable,false);
  } finally { delete process.env.SEARCH_VISUAL_ENABLED; }
});

test('a named held-object relation survives AI keyword splitting and never uses a neighbour in scene text', async () => {
  process.env.SEARCH_VISUAL_ENABLED = '1';
  process.env.SEARCH_VISUAL_SEMANTIC_ENABLED = '0';
  try {
    reset({ people: ['甲老师'], mustTerms: ['话筒', '举着'],
      termGroups: [['话筒', '麦克风'], ['举着', '举起']] }, { counts: [1] });
    let reviewed;
    visualReview = async request => { reviewed = request; return { matchedIds: [101], unknownIds: [],
      candidateCount: 1, checked: 1, pending: 0, uncertain: 0, unavailable: false }; };
    const result = await searchPhotos({ ...options, q: '举着话筒的甲老师', projectIds: [84] });
    assert.deepEqual(result.list[0].matchEvidence,{source:'visual',person:'甲老师',text:'举着话筒'});
    assert.ok(reviewed, 'the actual search path must verify the subject/action relationship');
    assert.equal(reviewed.request.personId, 11);
    assert.equal(reviewed.request.positive[0].value, '举着话筒');
    assert.deepEqual(reviewed.request.remainingMustTerms, []);
    assert.deepEqual(result.search.plan.mustTerms, ['举着话筒']);
    const candidate = queries.find(query => query.sql.includes('AS visualCandidateId'));
    assert.ok(candidate.sql.includes('pf_person.person_id IN (?)'));
    assert.ok(candidate.sql.includes('p.project_id IN (?)'));
    assert.deepEqual(candidate.params.slice(0, 3), [2, 7, 47]);
    assert.ok(!candidate.params.some(value => typeof value === 'string' && /话筒|举着/.test(value)));
    assert.deepEqual(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).params.at(-1), [101]);
    assert.match(result.search.notice, /人物|动作/);
    assert.doesNotMatch(result.search.notice, /衣着/);
    assert.equal(result.search.matchType, 'strict');
  } finally { delete process.env.SEARCH_VISUAL_ENABLED; delete process.env.SEARCH_VISUAL_SEMANTIC_ENABLED; }
});

test('unconfirmed visual photos reuse search scope and paging without being marked as visual matches', async () => {
  process.env.SEARCH_VISUAL_ENABLED = '1';
  try {
    const query = { ...options, q: '甲老师穿红衣服', projectIds: [83, 84], pageSize: 1 };
    const prepare = (count) => {
      reset({ people: ['甲老师'], mustTerms: ['红衣服'] }, { counts: [count] });
      indexedCandidates = [101, 102, 103, 104];
    };
    prepare(1);
    visualReview = async ({ candidates }) => {
      assert.deepEqual(candidates.map(row => row.id), [101, 102, 103, 104]);
      return { matchedIds: [101], unknownIds: [102, 103], candidateCount: 4, checked: 2, rejected: 1 };
    };
    const confirmed = await searchPhotos(query);
    assert.equal(confirmed.search.visual.unconfirmedCount, 2);
    assert.equal(confirmed.list[0].matchEvidence.source, 'visual');
    const confirmedCount = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));

    prepare(2);
    streamPhotos = [{ id: 102 }, { id: 103 }];
    const classify = visualReview;
    visualReview = async (request) => {
      assert.equal(request.enqueue, false);
      return classify(request);
    };
    const result = await searchPhotos({ ...query, page: 2, unconfirmed: true });
    const unconfirmedCount = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.equal(result.search.matchType, 'unconfirmed');
    assert.equal(result.total, 2);
    assert.deepEqual(result.list.map(row => row.id), [103]);
    assert.notEqual(result.list[0].matchEvidence?.source, 'visual');
    assert.equal(unconfirmedCount.sql, confirmedCount.sql);
    assert.deepEqual(unconfirmedCount.params.slice(0, -1), confirmedCount.params.slice(0, -1));
    assert.deepEqual(unconfirmedCount.params.at(-1), [102, 103]);

    prepare(0);
    const denied = await searchPhotos({ ...query, faceSearchAllowed: false, unconfirmed: true });
    assert.equal(denied.total, 0);
    assert.ok(queries.every(query => !query.sql.includes('AS visualCandidateId')));
    assert.match(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql, /1 = 0/);
  } finally { delete process.env.SEARCH_VISUAL_ENABLED; }
});

test('bounded held-object requests resolve without the text model and preserve independent constraints', () => {
  const { canResolvePhotoSearchLocally } = require('../lib/photo_search_intent');
  for (const q of ['举着话筒的甲老师', '甲老师手持相机', '拿着奖杯的甲老师']) {
    assert.equal(canResolvePhotoSearchLocally(q, people), true, q);
  }
  const combined = resolveSearchIntent('红衣服的甲老师，举着话筒，会议室', {
    people: ['甲老师'], mustTerms: ['红衣服', '话筒', '举着', '会议室'] }, people);
  assert.deepEqual(new Set(combined.mustTerms), new Set(['红衣服', '举着话筒', '会议室']));
  assert.equal(canResolvePhotoSearchLocally('甲老师和乙老师举着话筒', people), false,
    'ambiguous multi-person ownership must not be assigned to either person');
});

test('unknown negative clothing returns pending, not a false non-black hit; visual failure stays closed', async () => {
  process.env.SEARCH_VISUAL_ENABLED = '1';
  try {
    reset({ people: ['甲老师'], excludeTerms: ['黑色衣服'] });
    visualReview = async () => ({ matchedIds: [], unknownIds: [101], candidateCount: 1, pending: 1,
      uncertain: 0, checked: 0, unavailable: false });
    const result = await searchPhotos({ ...options, q: '甲老师不穿黑衣服' });
    assert.equal(result.total,0);
    assert.equal(result.search.visual.pending,1);
    assert.equal(result.search.visual.coverageComplete,false);
    assert.ok(queries.find(query=>query.sql.startsWith('SELECT COUNT(*) AS total')).sql.includes('1 = 0'));
    reset({ people: ['甲老师'], mustTerms: ['红衣服'] });
    visualReview = async () => { throw Error('private model provider failure'); };
    const failed = await searchPhotos({ ...options, q: '甲老师穿红衣服' });
    assert.equal(failed.total,0);
    assert.equal(failed.search.visual.unavailable,true);
    assert.ok(!JSON.stringify(failed).includes('private model'));
    reset({ people: ['甲老师'], mustTerms: ['红衣服'] });
    const denied = await searchPhotos({ ...options, faceSearchAllowed:false, q:'甲老师穿红衣服' });
    assert.equal(denied.total,0);
    assert.ok(queries.every(query=>!query.sql.includes('AS visualCandidateId')));
  } finally { delete process.env.SEARCH_VISUAL_ENABLED; }
});

test('album and photographer constraints do not accidentally become duplicate visual terms', () => {
  const plan = resolveSearchIntent('乙老师拍的甲老师在开学典礼相册里的照片',
    { people: ['甲老师'], projects: ['开学典礼'], photographers: ['乙老师'] }, people);
  assert.deepEqual(plan.people, ['甲老师']);
  assert.deepEqual(plan.mustTerms, []);
  assert.deepEqual(plan.projects, ['开学典礼']);
});

test('an unknown proper name remains a hard constraint even if the model repeats it as a keyword', () => {
  const plan = resolveSearchIntent('甲老师和张三同框', { people: ['甲老师', '张三'], mustTerms: ['张三'] }, people);
  assert.deepEqual(plan.people, ['甲老师', '张三']);
  assert.deepEqual(plan.unknownPeople, ['张三']);
  const alternative = resolveSearchIntent('甲老师或者乙老师', { people: ['甲老师', '乙老师'], peopleMode: 'all' }, people);
  assert.equal(alternative.peopleMode, 'any');
});

test('empty strict results never automatically become full-gallery results', async () => {
  reset({ mustTerms: ['火箭发射'] }, { counts: [0, 5] });
  const result = await searchPhotos({ ...options, q: '火箭发射' });
  assert.equal(result.total, 0);
  assert.deepEqual(result.list, []);
  assert.equal(result.search.relatedAvailable, false);
  assert.equal(queries.filter(query => query.sql.startsWith('SELECT COUNT(*) AS total')).length, 1);
  assert.equal(queries.filter(query => query.sql.includes('AS relevanceScore')).length, 0);
});

test('explicit related search drops only visual terms, preserving all hard filters and model status', async () => {
  reset({ people: ['甲老师'], peopleOnly: true, mustTerms: ['红衣服'], excludeTerms: ['合影'],
    excludePeople: ['乙老师'], mediaType: 'image', quality: 'recommended', dateFrom: '2026-10-01', dateTo: '2026-10-12' },
  { degraded: true, counts: [1] });
  const result = await searchPhotos({ ...options, related: true, q: '甲老师单人照穿红衣服，不要乙老师，不要合影，推荐照片' });
  assert.equal(result.search.matchType, 'related');
  assert.equal(result.search.aiUsed, false);
  assert.equal(result.search.degraded, true);
  const count = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  assert.deepEqual(count.params.slice(0, 3), [2, 7, 47]);
  for (const predicate of ['p.organization_id = ?', 'COALESCE(pr.unit_id, p.unit_id) = ?',
    'pr.restricted_to_user_id = ?', 'pf_person.person_id IN (?)', 'pf_other.person_id NOT IN (?)',
    'pf_excluded.person_id IN (?)', 'DATE_ADD(?, INTERVAL 1 DAY)', 'p.ai_score >= 75']) assert.ok(count.sql.includes(predicate), predicate);
  assert.ok(count.params.includes('%合照%'));
  assert.ok(!count.params.includes('%红衣服%'));
  const page = queries.find(query => query.sql.includes('AS relevanceScore'));
  assert.ok(page.params.includes('%红色外套%'), 'related results retain visual relevance ranking');
  assert.equal(queries.filter(query => query.sql.includes('FROM face_persons fp\n')).length, 1);
});

test('strict zero results offer related candidates without another lookup or selection', async () => {
  reset({ people: ['甲老师'], mustTerms: ['红衣服'] }, { degraded: true });
  const result = await searchPhotos({ ...options, q: '甲老师穿红衣服' });
  assert.equal(result.total, 0);
  assert.equal(result.search.relatedAvailable, true);
  assert.equal(result.search.aiUsed, false);
  assert.equal(result.search.degraded, true);
  assert.equal(queries.filter(query => query.sql.includes('AS relevanceScore')).length, 0);
});

test('a model failure cannot drop an unresolved person in a co-occurrence query', async () => {
  const q = '甲老师和不存在的人同框';
  reset(ai.heuristicPhotoSearchPlan(q), { degraded: true });
  const result = await searchPhotos({ ...options, related: true, q });
  assert.equal(result.total, 0);
  assert.equal(result.search.relatedAvailable, false);
  assert.equal(result.search.matchType, 'strict');
  assert.ok(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql.includes('1 = 0'));
});

test('without face permission no registry or face predicates are used and no broad fallback is possible', async () => {
  reset({ people: ['甲老师'], mustTerms: ['红衣服'] });
  const result = await searchPhotos({ ...options, faceSearchAllowed: false, related: true, q: '甲老师穿红衣服' });
  assert.equal(result.total, 0);
  assert.deepEqual(result.search.matchedPeople, []);
  assert.deepEqual(result.search.unknownPeople, []);
  assert.ok(queries.every(query => !query.sql.includes('photo_faces') && !query.sql.includes('FROM face_persons')));
  assert.ok(queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total')).sql.includes('1 = 0'));
});

test('positive dates include the entire final day; safe terms never enter SQL source', async () => {
  const term = "x%' OR 1=1 --";
  reset({ mustTerms: [term], dateTo: '2026-10-12' });
  await searchPhotos({ ...options, q: term });
  const query = queries.find(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
  assert.ok(!query.sql.includes(term));
  assert.ok(query.sql.includes('< DATE_ADD(?, INTERVAL 1 DAY)'));
  assert.ok(query.params.includes('2026-10-12'));
});

test('streaming exposes authorized photos before the total-count query starts', async () => {
  reset({ people: ['甲老师'] }, { counts: [1] });
  const progress = [];
  const result = await searchPhotos({ ...options, q: '甲老师', pageSize: 24, onProgress: async event => {
    progress.push(event);
    if (event.type === 'results') {
      assert.equal(event.data.total, null, 'unknown totals are not fabricated');
      assert.equal(event.data.list[0].id, 101);
      assert.equal(queries.filter(query => query.sql.startsWith('SELECT COUNT(*) AS total')).length, 0);
    }
  } });
  assert.equal(result.total, 1);
  assert.equal(progress.filter(event => event.type === 'results').length, 1);
  const select = queries.find(query => query.sql.includes('AS relevanceScore'));
  assert.equal(select.params.at(-2), 24, 'ranking reads a single page');
  assert.deepEqual(select.params.slice(-6, -2), [2, 7, 47, [11]], 'streaming retains organization, unit, ACL and identity');
});

test('an empty out-of-range page still reports the actual total; photos-only queries omit transcript reads', async () => {
  reset({ mustTerms: ['校园展台'] }, { counts: [9] });
  streamPhotos = [];
  const result = await searchPhotos({ ...options, q: '校园展台', mediaType: 'image', page: 4, pageSize: 12, onProgress() {} });
  assert.equal(result.total, 9);
  assert.equal(result.hasMore, false);
  assert.ok(queries.every(query => !query.sql.includes('FROM photo_video_semantics')));
});
test('cancelling after the first batch skips counting and further database work', async () => {
  reset({ people: ['甲老师'] }, { counts: [1] });
  const controller = new AbortController();
  await assert.rejects(searchPhotos({ ...options, q: '甲老师', signal: controller.signal, onProgress: async event => {
    if (event.type === 'results') controller.abort();
  } }), { name: 'AbortError' });
  assert.equal(queries.filter(query => query.sql.startsWith('SELECT COUNT(*) AS total')).length, 0);
});

test('multiple streamed batches preserve stable order and a single final result count', async () => {
  reset({ people: ['甲老师'] }, { counts: [80] });
  streamPhotos = Array.from({ length: 80 }, (_, index) => ({ id: index + 1, type: 'image' }));
  const chunks = [];
  const result = await searchPhotos({ ...options, q: '甲老师', pageSize: 80, onProgress: async event => {
    if (event.type === 'results') chunks.push(event.data.list.map(photo => photo.id));
  } });
  assert.deepEqual(chunks.map(chunk => chunk.length), [8, 64, 8]);
  assert.deepEqual(chunks.flat(), streamPhotos.map(photo => photo.id));
  assert.deepEqual(result.list.map(photo => photo.id), streamPhotos.map(photo => photo.id));
  assert.equal(queries.filter(query => query.sql.startsWith('SELECT COUNT(*) AS total')).length, 1);
});

test('streaming infers the exact total after reaching the end in a later batch', async () => {
  for (const total of [32, 41]) {
    reset({ people: ['甲老师'] }, { counts: [total] });
    streamPhotos = Array.from({ length: total }, (_, index) => ({ id: index + 1, type: 'image' }));
    const chunks = [];
    const result = await searchPhotos({ ...options, q: '甲老师', page: 2, pageSize: 24, onProgress(event) {
      if (event.type === 'results') chunks.push(event.data.list.length);
    } });
    assert.deepEqual(chunks, total === 32 ? [8] : [8, 9]);
    assert.deepEqual(result.list.map(photo => photo.id), streamPhotos.slice(24).map(photo => photo.id));
    assert.equal(result.total, total);
    assert.equal(result.hasMore, false);
    const countQueries = queries.filter(query => query.sql.startsWith('SELECT COUNT(*) AS total'));
    assert.equal(countQueries.length, 0, 'a nonempty short page establishes its end');
  }
});

test('video streaming keeps the ranked page when a prior row disappears after the first frame', async () => {
  reset({ mustTerms: ['校准'], mediaType: 'video' });
  streamPhotos = Array.from({ length: 20 }, (_, index) => ({ id: index + 1, type: 'video' }));
  const originalIds = streamPhotos.map(photo => photo.id);
  const chunks = [];
  const result = await searchPhotos({ ...options, q: '校准 视频', mediaType: 'video', projectId: 42, pageSize: 24,
    onProgress(event) {
      if (event.type !== 'results') return;
      chunks.push(event.data.list.map(photo => photo.id));
      if (chunks.length === 1) streamPhotos = streamPhotos.filter(photo => photo.id !== 1);
    },
  });
  assert.deepEqual(chunks.map(chunk => chunk.length), [8, 12]);
  assert.deepEqual(result.list.map(photo => photo.id), originalIds);
  assert.equal(result.total, 20);
  assert.equal(queries.filter(query => query.sql.includes('AS relevanceScore')).length, 1);
});

test('a streamed album verification snapshot only enriches the matching page once', async () => {
  reset({ people: ['甲老师'] }, { counts: [24] });
  streamPhotos = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, type: 'image', projectId: 42 }));
  const chunks = [];
  const result = await searchPhotos({ ...options, q: '甲老师', projectId: 42, pageSize: 24, snapshot: true,
    onProgress(event) { if (event.type === 'results') chunks.push(event.data.list.length); },
  });
  assert.deepEqual(chunks, [8, 16]);
  assert.deepEqual(result.list.map(photo => photo.id), streamPhotos.map(photo => photo.id));
  assert.equal(queries.filter(query => query.sql.includes('AS relevanceScore')).length, 1);
  assert.equal(queries.filter(query => query.sql.includes('SELECT DISTINCT pf.photo_id AS photoId')).length, 1);
});

test('playback aliases share one signed URL from the current search request', async () => {
  reset({}, {counts:[1]});
  streamPhotos = [{id:101,type:'video',url:'/clip.mp4',thumbUrl:'/poster.jpg',playbackUrl:'/play.mp4'}];
  const paths = [];
  resolveMedia = (raw, context) => {
    paths.push(raw);
    assert.deepEqual(context,{userId:options.userId,photoId:101});
    return raw + '?test=' + paths.length;
  };
  try {
    const {list} = await searchPhotos({...options,q:'',mediaType:'video'});
    assert.equal(list[0].playbackUrl,list[0].playback_url);
    assert.deepEqual(paths.sort(), ['/clip.mp4','/play.mp4','/poster.jpg']);
  } finally { resolveMedia = value => value; }
});
