const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { verifyGroup, groupRevision, preferredGroupPhoto } = require('../lib/activity_web_group');
const hub = require('../lib/hub_inference');

const job = { scope: '2:1', projectId: 110, sectionId: null };
const pair = [77, 88];
const illustration = Buffer.from('public fixture');
const base = 'https://llm.inner.bza.edu.cn/hub';

beforeEach(t => {
  const env = { FACE_INFERENCE_PROVIDER: 'zgcai', FACE_HUB_LEGACY_SPACE_APPROVED: '1', ZGCAI_BASE_URL: '' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  t.mock.method(hub, 'detectFaces', () => { throw Error('unexpected inference'); });
});

function vector(i) {
  const v = Array(512).fill(0);
  v[i] = 1;
  return v;
}

function rows(photo, n = 4) {
  return Array.from({ length: n }, (_, i) => ({
    photo_id: photo, id: photo * 100 + i, status: 'detected', updated_at: 12,
    activity_media_version: 3, peer_version: 1,
    bbox_x: (n > 6 ? (i % 10) * 0.1 : i * 0.15).toFixed(6),
    bbox_y: n > 6 ? (Math.floor(i / 10) * 0.1).toFixed(6) : '0.2',
    bbox_w: '0.1', bbox_h: '0.1',
    detection_score: '0.95', normalized_embedding: i % 2 ? JSON.stringify(vector(i)) : vector(i),
  }));
}

function database(data) {
  const calls = [];
  return { calls, async query(sql, params) {
    calls.push({ sql, params });
    return [data];
  } };
}

function detectFaces() {
  const space = { modelName: 'buffalo_l', modelVersion: null };
  return { ...space, meta: { ...space, backend: 'zgcai', total: 4 }, faces: Array.from({ length: 4 }, (_, i) => ({
    bbox: { left: i * 15 / 100, top: 0.2, width: 0.1, height: 0.1, normalized: true, unit: 'ratio' },
    score: 0.95, ...space, normalizedEmbedding: vector(i),
  })) };
}

function detectedGroup(n, matches = n) {
  const result = detectFaces();
  const face = result.faces[0];
  result.meta.total = n;
  result.faces = rows(77, n).map((row, i) => ({
    ...face, bbox: { ...face.bbox, left: Number(row.bbox_x), top: Number(row.bbox_y) },
    normalizedEmbedding: vector(i < matches ? i : i + 100),
  }));
  return result;
}

test('one bounded statistics read prefers 17 faces over a higher-scoring scene, breaking ties by similarity', async () => {
  const stats = [{ photo_id: 77, usable: 4 }, { photo_id: 88, usable: 17 }, { photo_id: 99, usable: 17 }];
  const db = database(stats);
  const event = { ...job, sectionId: 12 };
  assert.equal(await preferredGroupPhoto(db, event, Object.freeze([77, 99, 88]), new AbortController().signal), 99);
  assert.equal(db.calls.length, 1);
  const [{ sql, params }] = db.calls;
  assert.deepEqual(params, [77, 99, 88, 110, 2, 1, 12]);
  for (const clause of ['p.id IN (?,?,?)', 'p.project_id=?', 'p.organization_id=?', 'p.unit_id=?',
    'pr.restricted_to_user_id IS NULL', 's.project_id=p.project_id', 'p.timeline_section_id=?',
    'MAX_EXECUTION_TIME(3000)', 'JOIN LATERAL', 'f.photo_id=p.id', 'f.organization_id=p.organization_id',
    'f.project_id=p.project_id', "f.status IN ('detected','clustered','confirmed','suspect')",
    "CAST(f.model_name AS BINARY)='buffalo_l'", 'f.model_version IS NULL', "f.bbox_unit='ratio'",
    'f.detection_score BETWEEN 0.65 AND 1', 'LIMIT 97', 'GROUP BY p.id', 'COUNT(*) BETWEEN 6 AND 96',
    'MIN(b.compatible)=1', 'COUNT(CASE WHEN b.good THEN 1 END) AS usable', 'usable>=6']) {
    assert.ok(sql.includes(clause), clause);
  }
  assert.ok(sql.includes('f.normalized_embedding IS NOT NULL'));
  assert.doesNotMatch(sql.replace('f.normalized_embedding IS NOT NULL', ''), /embedding|person_id|\bname\b|SELECT\s+\*|\b(?:UPDATE|DELETE|INSERT|REPLACE)\b/i);
  assert.equal(await preferredGroupPhoto(db, job, [77, 88, 99]), 88);
  assert.doesNotMatch(db.calls[1].sql, /p.timeline_section_id=\?/);
  stats[2].usable = 96;
  assert.equal(await preferredGroupPhoto(db, job, [77, 88, 99]), 99);
  assert.equal(hub.detectFaces.mock.callCount(), 0);
});

test('only eligible counts for supplied numeric ids can produce a hint', async () => {
  const ids = Array.from({ length: 16 }, (_, i) => i + 1);
  assert.equal(await preferredGroupPhoto(database([{ photo_id: 16, usable: 6 }]), job, ids), 16);
  for (const stats of [[], [{ photo_id: 99, usable: 21 }], [{ photo_id: '77', usable: 12 }],
    ...[5, 97, 6.5, '17', NaN, undefined].map(usable => [{ photo_id: 77, usable }])]) {
    assert.equal(await preferredGroupPhoto(database(stats), job, pair), null);
  }
  assert.equal(await preferredGroupPhoto({ async query() { throw Error(); } }, job, pair), null);
});

test('invalid inputs, cancellation and unapproved model space prevent a hint read', async t => {
  const db = database([{ photo_id: 88, usable: 17 }]);
  const sparse = [77, 88];
  sparse.length = 3;
  for (const ids of [null, {}, [], [77], [77, 88, 77], sparse, [77, 0], [77, -1], [77, 1.5],
    [77, '88'], [77, '88) OR 1=1'], [77, {}], [77, Number.MAX_SAFE_INTEGER + 1], Array.from({ length: 17 }, (_, i) => i + 1)]) {
    assert.equal(await preferredGroupPhoto(db, job, ids), null);
  }
  for (const invalid of [{ scope: '2:1:3' }, { projectId: 0 }, { sectionId: undefined }]) {
    assert.equal(await preferredGroupPhoto(db, { ...job, ...invalid }, pair), null);
  }
  assert.equal(await preferredGroupPhoto(db, job, pair, AbortSignal.abort()), null);
  process.env.FACE_INFERENCE_PROVIDER = 'other';
  assert.equal(await preferredGroupPhoto(db, job, pair), null);
  process.env.FACE_INFERENCE_PROVIDER = 'zgcai';
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '0';
  assert.equal(await preferredGroupPhoto(db, job, pair), null);
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '1';
  t.mock.method(hub, 'assertLegacyFaceCompatibility', () => { throw Error(); });
  assert.equal(await preferredGroupPhoto(db, job, pair), null);
  assert.equal(db.calls.length, 0);
});

test('cancellation releases a pending hint read and revoked approval discards late counts', async () => {
  const controller = new AbortController();
  const pending = preferredGroupPhoto({ query: () => new Promise(() => {}) }, job, pair, controller.signal);
  controller.abort();
  assert.equal(await pending, null);
  const result = preferredGroupPhoto(database([{ photo_id: 88, usable: 17 }]), job, pair);
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '0';
  assert.equal(await result, null);
});

test('one candidate needs six matches covering half the smaller group, with one scoped inference', async () => {
  const event = { ...job, sectionId: 12 };
  const data = rows(77, 12);
  const db = database(data);
  let detected = 0;
  const revision = await verifyGroup(db, event, [77], illustration, undefined, {
    detectFaces() { detected++; return detectedGroup(15, 6); },
  });
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.equal(detected, 1);
  assert.equal(db.calls.length, 1);
  const [{ sql, params }] = db.calls;
  assert.deepEqual(params, [77, 110, 2, 1, 12]);
  for (const clause of ['p.id=?', 'p.project_id=?', 'p.organization_id=?', 'p.unit_id=?',
    'pr.restricted_to_user_id IS NULL', 's.project_id=p.project_id', 'p.timeline_section_id=?',
    'f.photo_id=p.id', 'f.organization_id=p.organization_id', 'f.project_id=p.project_id']) {
    assert.ok(sql.includes(clause), clause);
  }
  assert.doesNotMatch(sql, /JOIN eligible peer/i);
  const [keys, rest] = sql.split('LIMIT 97');
  assert.doesNotMatch(keys, /embedding|ORDER BY/i);
  assert.match(rest, /MAX\(n\) BETWEEN 6 AND 96 AND MIN\(compatible\)=1/);
  assert.match(rest, /, f\.normalized_embedding/);
  for (const row of data) delete row.normalized_embedding;
  assert.equal(await groupRevision(db, event, [77]), revision);
  assert.equal(db.calls[1].sql, sql.replace(', f.normalized_embedding', ''));
  data[0].activity_media_version++;
  assert.notEqual(await groupRevision(db, event, [77]), revision);

  const run = (n, matches) => verifyGroup(database(rows(77, n)), job, [77], illustration, undefined,
    { detectFaces: () => detectedGroup(n, matches) });
  assert.match(await run(6, 6), /^[a-f0-9]{64}$/);
  assert.match(await run(96, 48), /^[a-f0-9]{64}$/);
  assert.equal(await run(6, 5), null);
  assert.equal(await run(13, 6), null);
  assert.equal(await run(6, 0), null);
});

test('a single candidate rejects missing, inconsistent or uncorroborated counts', async () => {
  const db = database(rows(77, 7));
  for (const [matched, compared, corroborated = true] of [
    [6, 6, false], [6, 6, 1], [undefined, 6], [6], ['6', 6], [6, '6'], [6.5, 7], [6, 6.5],
    [6, 0], [6, -1], [6, 5], [6, 8], [NaN, 6], [6, Infinity],
  ]) {
    assert.equal(await verifyGroup(db, job, [77], illustration, undefined, {
      detectFaces: () => detectedGroup(7), groupAgreement: () => ({ matched, compared, corroborated }),
    }), null);
  }
});

test('single candidate skips inference outside 6–96 usable faces or without approval', async () => {
  let detected = 0, loaded = 0;
  const run = db => verifyGroup(db, job, [77], illustration, undefined, {
    detectFaces() { detected++; return detectedGroup(6); },
  });
  for (const n of [5, 97]) {
    const data = rows(77, n);
    Object.defineProperty(data[0], 'normalized_embedding', { get() { loaded++; return null; } });
    const db = database(data);
    assert.equal(await run(db), null);
    assert.equal(await groupRevision(db, job, [77]), null);
  }
  assert.equal(loaded, 0);
  const invalid = rows(77, 6);
  invalid[5].normalized_embedding = '[]';
  assert.equal(await run(database(invalid)), null);
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '0';
  const denied = database(rows(77, 6));
  assert.equal(await run(denied), null);
  assert.equal(await groupRevision(denied, job, [77]), null);
  assert.equal(denied.calls.length, 0);
  assert.equal(detected, 0);
});

test('only two independent, readable groups with no correspondence can veto a scene', async () => {
  const detect = () => {
    const r = detectFaces();
    r.faces = rows(77, 6).map((row, i) => ({
      ...r.faces[0], bbox: { ...r.faces[0].bbox, left: Number(row.bbox_x) }, normalizedEmbedding: vector(i + 10),
    }));
    r.meta.total = r.faces.length;
    return r;
  };
  const run = data => verifyGroup(database(data), job, pair, illustration, undefined, { detectFaces: detect });
  const group = rows(77, 6);
  assert.equal(await run([...group, ...rows(88, 6)]), false);
  assert.equal(await run(group), null);
  assert.equal(await run([...group, ...rows(88, 5)]), null);
  const oneMatch = rows(88, 6);
  oneMatch[0].normalized_embedding = vector(10);
  assert.equal(await run([...group, ...oneMatch]), null);
  const agrees = rows(88, 6).map((row, i) => ({ ...row, normalized_embedding: vector(i + 10) }));
  assert.match(await run([...group, ...agrees]), /^[a-f0-9]{64}$/);
  // Repeated detections cannot vote twice or erase evidence by casting a veto.
  const repeated = () => {
    const r = detect();
    r.faces = r.faces.concat(structuredClone(r.faces));
    r.meta.total = r.faces.length;
    return r;
  };
  assert.equal(await verifyGroup(database([...group, ...agrees]), job, pair, illustration, undefined,
    { detectFaces: repeated }), null);
  // Mirroring leaves mutual matches but no aligned centers, even with just two shared visitors.
  for (const shared of [6, 2]) {
    const mirrored = rows(88, 6);
    for (let i = 0; i < shared; i++) mirrored[5 - i].normalized_embedding = vector(i + 10);
    assert.equal(await run([...group, ...mirrored]), null);
  }
});

test('one scoped read, one public buffer, separate comparisons, metadata-only recheck', async () => {
  const data = [...rows(77), ...rows(88, 5)];
  const db = database(data);
  const event = { ...job, sectionId: 12 };
  const sent = [], compared = [];
  const revision = await verifyGroup(db, event, pair, illustration, new AbortController().signal, {
    detectFaces(...args) { sent.push(args); return detectFaces(); },
    groupAgreement(query, gallery) {
      compared.push({ query, gallery });
      return { corroborated: gallery.length === 5, matched: 4, compared: 4 };
    },
    timeoutMs: 2000, baseUrl: 'https://outside.invalid', photoId: 77, thumbnail: 'private',
  });
  assert.equal(revision, 'e9045a7847b7653abe0f8a3501fc9ee32db50ebeb1194f8854c766bb4ff55b08');
  assert.equal(db.calls.length, 1);
  const [{ sql, params }] = db.calls;
  assert.deepEqual(params, [77, 88, 110, 2, 1, 12]);
  assert.doesNotMatch(sql, /person_id|thumb_url|\bname\b|\b(?:UPDATE|INSERT|DELETE|REPLACE)\b|SELECT\s+\*/i);
  for (const clause of ['p.id IN (?,?)', 'p.project_id=?', 'p.organization_id=?', 'p.unit_id=?',
    'pr.id=p.project_id', 'pr.organization_id=p.organization_id', 'pr.unit_id=p.unit_id',
    'pr.restricted_to_user_id IS NULL', 's.project_id=p.project_id', 'p.timeline_section_id=?',
    'peer.id<>p.id', 'peer.timeline_section_id <=> p.timeline_section_id',
    'f.photo_id=p.id', 'f.organization_id=p.organization_id', 'f.project_id=p.project_id',
    "f.status IN ('detected','clustered','confirmed','suspect')", "'buffalo_l'", 'f.model_version IS NULL',
    "f.bbox_unit='ratio'", 'f.bbox_x+f.bbox_w<=1', 'f.bbox_y+f.bbox_h<=1', 'f.normalized_embedding IS NOT NULL']) {
    assert.ok(sql.includes(clause), clause);
  }
  assert.equal(sent.length, 1);
  const [[bytes, options]] = sent;
  assert.equal(sent[0].length, 2);
  assert.equal(bytes, illustration);
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options, { baseUrl: base, signal: options.signal, timeoutMs: 2000, embed: true });
  assert.deepEqual(compared.map(c => c.gallery.length), [4, 5]);
  assert.deepEqual(compared[0].gallery, detectFaces().faces);
  assert.equal(compared[0].query, compared[1].query);

  for (const row of data) delete row.normalized_embedding;
  assert.equal(await groupRevision(db, event, [88, 77]), revision);
  assert.equal(db.calls.length, 2);
  assert.equal(db.calls[1].sql, sql.replace(', f.normalized_embedding', ''));
  for (const [index, field, value] of [[0, 'id', 123], [0, 'status', 'confirmed'], [5, 'updated_at', 15],
    [6, 'peer_version', 2], [0, 'activity_media_version', 4], [1, 'bbox_x', '0.210000'], [2, 'detection_score', '0.70']]) {
    const copy = data.slice();
    copy[index] = { ...copy[index], [field]: value };
    assert.notEqual(await groupRevision(database(copy), event, pair), revision);
  }
  for (const change of [{ scope: '2:2' }, { projectId: 111 }, { sectionId: null }]) {
    assert.notEqual(await groupRevision(db, { ...event, ...change }, pair), revision);
  }
});

test('bound both groups before loading vectors, reject overflow even with a usable peer', async () => {
  const db = database([...rows(77, 96), ...rows(88, 96)]);
  let compared = 0;
  const options = { detectFaces, groupAgreement(_, gallery) {
    compared++;
    assert.equal(gallery.length, 96);
    return { corroborated: true };
  } };
  const revision = await verifyGroup(db, job, pair, illustration, undefined, options);
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.equal(compared, 1);
  assert.equal(await groupRevision(db, job, pair), revision);
  for (const { sql } of db.calls) {
    const [keys, rest] = sql.split('LIMIT 193');
    assert.doesNotMatch(keys, /embedding|ORDER BY/i);
    assert.match(rest, /COUNT\(\*\).*GROUP BY photo_id/);
    assert.match(rest, /MAX\(n\) BETWEEN 4 AND 96 AND MIN\(compatible\)=1/);
    assert.match(rest, /FROM bounded b STRAIGHT_JOIN photo_faces f ON f.id=b.id/);
  }
  let detected = 0, loaded = 0;
  for (const n of [4, 96]) {
    const data = [...rows(77, 97), ...rows(88, n)];
    Object.defineProperty(data[0], 'normalized_embedding', { get() { loaded++; return null; } });
    const oversized = database(data);
    assert.equal(await groupRevision(oversized, job, pair), null);
    assert.equal(await verifyGroup(oversized, job, pair, illustration, undefined,
      { ...options, detectFaces() { detected++; return detectFaces(); } }), null);
  }
  assert.equal(loaded, 0);
  assert.equal(detected, 0);
});

test('one eligible photo works with the actual matcher, two partial groups never pool faces', async () => {
  const good = rows(88);
  const db = database(good);
  const revision = await verifyGroup(db, job, pair, illustration, undefined, { detectFaces });
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.equal(await groupRevision(db, job, pair), revision);
  assert.deepEqual(db.calls[0].params, [77, 88, 110, 2, 1]);
  assert.doesNotMatch(db.calls[0].sql, /p.timeline_section_id=\?/);
  let detected = 0;
  for (const bad of [null, '[]', 'broken', [1], Array(512).fill(0), Array(512).fill(NaN)]) {
    const partial = database([...rows(77, 3), ...good, { ...rows(88, 5)[4], normalized_embedding: bad }]);
    assert.equal(await verifyGroup(partial, job, pair, illustration, undefined,
      { detectFaces() { detected++; return detectFaces(); } }), null);
  }
  assert.equal(detected, 0);
  assert.equal(await groupRevision(database([...rows(77, 3), ...rows(88, 3)]), job, pair), null);
  assert.equal(await verifyGroup(db, job, pair, illustration, undefined, {
    detectFaces, groupAgreement: () => ({ matched: 4, compared: 4, corroborated: false }),
  }), null);
});

test('malformed jobs, pairs, providers, hosts and cancelled work stop before reading', async () => {
  const db = database(rows(77));
  const run = (event, ids, bytes = illustration, signal) => verifyGroup(db, event, ids, bytes, signal, { detectFaces });
  for (const ids of [[], [0], [77, 77], [77, 88, 99], [77, '88'], [0, 88], [77, Infinity]]) {
    assert.equal(await run(job, ids), null);
    assert.equal(await groupRevision(db, job, ids), null);
  }
  for (const invalid of [{ scope: '2:1:3' }, { projectId: 0 }, { sectionId: undefined }]) {
    assert.equal(await run({ ...job, ...invalid }, pair), null);
  }
  assert.equal(await run(job, pair, Buffer.alloc(0)), null);
  assert.equal(await run(job, pair, 'private'), null);
  assert.equal(await run(job, pair, illustration, AbortSignal.abort()), null);
  for (const host of ['https://outside.invalid/hub', base + '.invalid', base.replace('https:', 'http:'), base + '?x']) {
    process.env.ZGCAI_BASE_URL = host;
    assert.equal(await run(job, pair), null);
    assert.equal(await groupRevision(db, job, pair), null);
  }
  process.env.ZGCAI_BASE_URL = base;
  process.env.FACE_INFERENCE_PROVIDER = 'other';
  assert.equal(await run(job, pair), null);
  assert.equal(await groupRevision(db, job, pair), null);
  process.env.FACE_INFERENCE_PROVIDER = 'zgcai';
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '0';
  assert.equal(await run(job, pair), null);
  assert.equal(await groupRevision(db, job, pair), null);
  delete process.env.FACE_HUB_LEGACY_SPACE_APPROVED;
  assert.equal(await groupRevision(db, job, pair), null);
  delete process.env.FACE_INFERENCE_PROVIDER;
  assert.equal(await run(job, pair), null);
  assert.equal(db.calls.length, 0);
  assert.match(await groupRevision(db, job, pair), /^[a-f0-9]{64}$/);
});

test('revocation while reading or comparing never returns evidence', async () => {
  const revoke = () => { process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '0'; };
  const db = { async query() { revoke(); return [rows(77)]; } };
  assert.equal(await groupRevision(db, job, pair), null);
  process.env.FACE_HUB_LEGACY_SPACE_APPROVED = '1';
  let compared = 0;
  assert.equal(await verifyGroup(database([...rows(77), ...rows(88)]), job, pair, illustration, undefined, {
    detectFaces, groupAgreement() { compared++; revoke(); return { corroborated: true }; },
  }), null);
  assert.equal(compared, 1);
});

test('oversized response, conflicting backend, model or version never reach the matcher', async () => {
  let compared = 0;
  for (const change of [
    r => { r.faces = Array(97).fill(r.faces[0]); r.meta.total = 97; },
    r => { r.meta.backend = 'other'; }, r => { r.meta.total++; },
    r => { r.modelName = 'other'; }, r => { r.meta.modelVersion = 'other'; },
    r => { r.faces[3].modelVersion = 'other'; }, r => { delete r.faces[0].modelVersion; },
  ]) {
    const response = detectFaces();
    change(response);
    assert.equal(await verifyGroup(database(rows(77)), job, pair, illustration, undefined, {
      detectFaces: () => response, groupAgreement() { compared++; return { corroborated: true }; },
    }), null);
  }
  assert.equal(compared, 0);
});

test('errors, changed model and interrupted inference fail closed', async t => {
  const db = database(rows(77));
  const fail = () => { throw Error('private upstream failure'); };
  const run = (opts, signal) => verifyGroup(db, job, pair, illustration, signal, { detectFaces, ...opts });
  assert.equal(await groupRevision({ query: fail }, job, pair), null);
  assert.equal(await run({ detectFaces: fail }), null);
  assert.equal(await run({ groupAgreement: fail }), null);
  const controller = new AbortController();
  let stopped;
  assert.equal(await run({ detectFaces(_, { signal }) {
    controller.abort();
    stopped = signal.aborted;
    return detectFaces();
  } }, controller.signal), null);
  assert.equal(stopped, true);
  const check = t.mock.method(hub, 'assertLegacyFaceCompatibility', fail);
  assert.equal(await run({}), null);
  assert.equal(check.mock.callCount(), 1);
});

for (const ids of [[77], pair]) test(`deadline releases the worker for ${ids.length} candidate(s) even if detection ignores cancellation`, async () => {
  let signal, timer, finished = false, compared = false;
  try {
    const result = await verifyGroup(database(rows(77, 6)), job, ids, illustration, undefined, {
      timeoutMs: 10,
      detectFaces(_, opts) {
        signal = opts.signal;
        return new Promise(resolve => {
          timer = setTimeout(() => { finished = true; resolve(detectFaces()); }, 1000);
        });
      },
      groupAgreement() { compared = true; return { corroborated: true }; },
    });
    assert.equal(result, null);
    assert.ok(signal.aborted);
    assert.equal(compared, false);
    assert.equal(finished, false);
  } finally { clearTimeout(timer); }
});

test('cancellation while waiting for the pool prevents any late inference', async () => {
  const controller = new AbortController();
  let release, calls = 0;
  const db = { query: () => new Promise(resolve => { release = resolve; }) };
  const check = verifyGroup(db, job, pair, illustration, controller.signal, {
    detectFaces() { calls++; return detectFaces(); },
  });
  controller.abort();
  assert.equal(await check, null);
  release([rows(77)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
});
