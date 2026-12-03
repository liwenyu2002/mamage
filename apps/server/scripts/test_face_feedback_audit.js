const assert = require('assert/strict');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const sample = (org, person, photo, vector, version = null) => ({ organization_id: org, person_id: person,
  photo_id: photo, normalized_embedding: vector, sample_kind: 'explicit', model_name: 'buffalo_l', model_version: version });
const samples = [
  sample(2, 1, 10, [1, 0]), sample(2, 1, 11, [0.99, 0.1]),
  sample(2, 2, 12, [1, 0], 'new'), sample(2, 2, 13, [0.99, 0.1], 'new'),
  sample(3, 10, 31, [1, 0]), sample(3, 10, 32, [0.8, 0.6]),
  sample(3, 20, 33, [0.79, Math.sqrt(1 - 0.79 ** 2)]), sample(3, 20, 34, [0.79, Math.sqrt(1 - 0.79 ** 2)]),
];
let closed = false;
function stub(relative, exports) {
  const filename = require.resolve(path.join(ROOT, relative));
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
stub('db', { pool: { query: async (sql) => {
  assert(sql.trim().startsWith('SELECT'), 'reference audit must stay read-only');
  if (sql.includes('FROM face_identity_feedback')) {
    assert.doesNotMatch(sql, /normalized_embedding IS NOT NULL/i, 'Missing vectors must be included in coverage');
    return [samples];
  }
  if (sql.includes('FROM face_feedback_events')) return [[]];
  if (sql.includes('FROM face_person_separations')) return [[]];
  throw new Error('unexpected SQL');
}, end: async () => { closed = true; } } });
stub('lib/face_cluster_config', { getOrgFaceClusterConfig: async () => ({ matchThreshold: 0.36 }), MIN_THRESHOLD:0.2, MAX_THRESHOLD:0.95 });
const { main, evaluateGroup } = require('./audit_face_feedback');
const { verifiedReferenceRows } = require('../lib/face_review_history');

async function test() {
  const changes = [
    [1,1,'label','explicit',null,4], [2,1,'merge','group',4,8],
    [3,2,'merge','explicit',4,8], [4,3,'split','explicit',2,8,1],
    [5,4,'label','explicit',null,1], [6,4,'split','group',1,8],
    [7,5,'merge','explicit',4,8,0,'manual'], [8,3,'label','explicit',8,null],
  ].map(([event_id,face_id,action,kind,from_person_id,to_person_id,is_seed,reference_selection]) =>
    ({event_id,face_id,action,kind,from_person_id,to_person_id,is_seed,reference_selection}));
  const records = [1,2,3,4,5,6].map(face_id => ({face_id,person_id:8,event_id:7,sample_kind:'explicit'}));
  const verified = verifiedReferenceRows(records, changes);
  assert.deepEqual(verified.samples.map(row=>row.sample_kind), ['explicit','group','explicit','group','explicit','group']);
  assert.deepEqual([...verified.reviewEventByFace], [[1,1],[3,4],[5,7]], 'A bulk merge preserves the event in which a face was actually reviewed');
  assert.deepEqual(verified.evidence,{label:1,splitSeed:1,splitChoice:0,mergeChoice:1,unverified:3});
  const compared = evaluateGroup([
    sample(2,1,1,[1,0]), {...sample(2,2,2,[0.4,Math.sqrt(.84)]),sample_kind:'group'}
  ],{holdout:'photo',threshold:.36,compareThreshold:.5,separations:new Set()});
  assert.deepEqual(compared.comparison,{threshold:.5,margin:require('../lib/face_matching').matchMargin(),transitions:{'openSet.wrong.abstained':1}});
  const log = console.log;
  let report;
  try {
    console.log = (value) => { report = JSON.parse(value); };
    await main({evidence:'recorded'});
  } finally { console.log = log; }
  assert(closed, 'database connection must close after evaluation');
  assert.equal(report.groups.length, 3, 'evaluation must not compare different weight versions');
  const versions = report.groups.filter((group) => JSON.parse(group.group)[0] === 2);
  assert.equal(versions.reduce((count, group) => count + group.correct, 0), 4);
  const ordinary = report.groups.find((group) => JSON.parse(group.group)[0] === 3);
  assert(ordinary.abstained > 0, 'reference evaluation must use the same near-tie guard as matching');
  const album = (person, photo, project, vector, more = {}) => ({
    ...sample(2, person, photo, vector), project_id: project, ...more,
  });
  const reviewed = [
    album(1, 10, 100, [1, 0]), album(1, 11, 200, [1, 0], {sample_kind: 'group'}),
    album(1, 12, 100, [0.99, 0.1], {sample_kind: 'group'}),
    album(1, 13, 300, [0.98, 0.2], {sample_kind: 'group', source_photo_id: 11}),
    album(2, 20, 400, [0.95, 0.18], {sample_kind: 'group'}),
    album(1, 30, 500, [0.99, 0.02], {sample_kind: 'legacy'}),
  ];
  const heldAlbum = evaluateGroup(reviewed, {holdout:'album', threshold:0.36, separations:new Set()});
  assert.deepEqual(heldAlbum.assignedByReference, { explicit: {correct:0,wrong:0}, groupOnly: {correct:0,wrong:1} });
  assert.equal(heldAlbum.evaluated, 0, 'A copy, copy of a copy, same album, or unreviewed legacy sample cannot supply the answer');
  assert.deepEqual(heldAlbum.openSet, {evaluated:1, wrong:1, abstained:0},
    'A false assignment to another person still counts when the true person has no remaining reference');
  const heldPhoto = evaluateGroup(reviewed, {holdout:'photo', threshold:0.36, separations:new Set()});
  assert.equal(heldPhoto.evaluated, 1, 'An independent photo in the same album is valid for photo holdout only');
  const isolated = evaluateGroup(reviewed.slice(0,2), {holdout:'album', threshold:0.36, separations:new Set()});
  assert.deepEqual(isolated.openSet, {evaluated:1, wrong:0, abstained:1});
  assert.equal(isolated.abstentionReasons.openSet.noCandidates, 1);
  assert.equal(ordinary.margin, require('../lib/face_matching').matchMargin());
  assert.equal(isolated.decisionSpread.known.meanCorrectRatePerPerson, null);
  assert.equal(isolated.decisionSpread.openSet.people, 1);
  assert.equal(isolated.decisionSpread.openSet.meanCorrectRatePerPerson, 0);
  const skewed = evaluateGroup([
    album(1, 1, 1, [1,0]), album(1, 2, 1, [.99,.05]), album(1, 3, 1, [.99,.10]),
    album(2, 4, 1, [.99,.20]), album(1, 5, 2, [.99,.01], {sample_kind:'group'}),
    album(2, 6, 2, [0,1], {sample_kind:'group'}),
  ], {holdout:'album', threshold:.36, margin:.06, separations:new Set()});
  assert.equal(skewed.correct, 3);
  assert.equal(skewed.wrong, 1);
  assert.deepEqual(skewed.trueReferenceSupport.wrong, { explicit:0, groupOnly:1, onePhotoFamily:1,
    oneAlbum:1, belowThreshold:1, outsideTopTwo:0 });
  assert.deepEqual(skewed.decisionSpread.known, { people:2, albums:1, photoFamilies:4, missingAlbumQueries:0,
    mostQueriesForOnePerson:3, peopleWithWrongAssignment:1, distinctWrongRecipients:1,
    albumsWithWrongAssignment:1, meanCorrectRatePerPerson:.5, meanWrongRatePerPerson:.5 });
  const closeScores = [album(1, 1, 1, [1, 0]), album(1, 2, 2, [.9, Math.sqrt(1-.9**2)], { sample_kind:'group' }),
    album(2, 3, 2, [.88, Math.sqrt(1-.88**2)], { sample_kind:'group' })];
  const settings = {holdout:'album', threshold:.36, margin:.06, separations:new Set()};
  const replayRows = [
    album(1, 11, 1, [.99,.14], {event_id:3}),
    album(1, 13, 1, [1,0], {event_id:1}),
    album(2, 14, 1, [.04,.99], {event_id:2, source_photo_id:13}),
    album(3, 15, 2, [-1,0], {sample_kind:'group'}),
    album(2, 16, 1, [.01,.99], {event_id:4}),
  ];
  const seeded = evaluateGroup(replayRows, {...settings, albumSeeds:1});
  assert.deepEqual(seeded.albumSeeding, {maxSeedsPerAlbum:1, albumsCompared:1, albumsWithoutTest:0,
    seedFacesUsed:1, excludedQueries:2, evaluated:2, albumsWithNewWrong:0, albumsWithNewCorrect:1, largestGainInOneAlbum:1, transitions:{'openSet.abstained.correct':1,'openSet.abstained.abstained':1}});
  assert.deepEqual(seeded.openSet, {evaluated:4, wrong:0, abstained:4}, 'Adding the paired experiment leaves the full baseline intact');
  const manual = (person, photo, vector, event, extra = {}) => album(person, photo, 10, vector,
    {event_id:event, review_event_id:event, ...extra});
  const followup = evaluateGroup([
    manual(2, 11, [.82,.57], 1), manual(1, 12, [1,0], 2, {event_id:9}),
    manual(1, 13, [.95,.03], 2), manual(1, 14, [.98,.04], 3, {source_photo_id:12}),
    manual(1, 15, [.99,.02], 3), manual(2, 16, [.99,.01], 4),
    manual(1, 17, [.98,.01], undefined), album(2, 18, 20, [.80,.60], {sample_kind:'group'}),
  ], {...settings, afterCorrection:true}).correctionFollowup;
  assert.deepEqual(followup, {verifiedQueries:6,missingReviewEvent:1,inheritedReviewEvent:1,
    albumReviewBatches:4,largestReviewBatch:2,albumsWithWrong:1,wrongQueries:4,wrongAlbumReviewBatches:2,
    wrongInFirstErrorBatch:2,albumsWithFollowup:1,laterQueries:2,transitions:{'wrong.correct':1,'correct.wrong':1}},
    'Only later independent photos count; gains and regressions are measured on the same decisions');
  await assert.rejects(main({holdout:'photo', afterCorrection:true}), /verified review evidence/);
  await assert.rejects(main({holdout:'album', evidence:'recorded', afterCorrection:true}), /verified review evidence/);
  const allReserved = evaluateGroup(replayRows, {...settings, albumSeeds:3}).albumSeeding;
  assert.deepEqual([allReserved.albumsWithoutTest, allReserved.evaluated, allReserved.seedFacesUsed, allReserved.excludedQueries], [1,0,0,4]);
  const harmed = evaluateGroup([
    album(1, 20, 1, [1,0], {event_id:1}), album(2, 21, 1, [.99,.1], {event_id:2}),
  ], {...settings, albumSeeds:1}).albumSeeding;
  assert.deepEqual(harmed.transitions, {'openSet.abstained.wrong':1});
  assert.equal(harmed.albumsWithNewWrong, 1);
  const tied = evaluateGroup(closeScores, settings);
  assert.equal(tied.abstentionReasons.known.nearTie, 1);
  assert.deepEqual(evaluateGroup(closeScores, { ...settings, compareMargin:.01 }).comparison,
    { threshold:.36, margin:.01, transitions:{ 'known.abstained.correct':1 } });
  const separated = evaluateGroup(closeScores, { ...settings, separations:new Set(['1:2']) });
  assert.deepEqual(separated.abstentionReasons.known, { noCandidates:0, belowThreshold:0, separatedPeople:1, nearTie:0 });
  assert.equal(evaluateGroup(closeScores, { ...settings, threshold:.95 }).abstentionReasons.known.belowThreshold, 1);
  assert.equal(evaluateGroup(closeScores, { ...settings, margin:.01 }).correct, 1);

  // The linking photo was reviewed under another model and its vector is unavailable.
  samples.splice(0, samples.length, album(1, 10, 1, [1, 0]), album(1, 11, 2, null, {
    model_version:'older', source_photo_id:10, sample_kind:'group',
  }), album(1, 12, 3, [.95,.13], { source_photo_id:11, sample_kind:'group' }),
  album(1, 20, 1, null), album(1, 21, 1, [0,0]), album(1, 22, null, [0,1]));
  try {
    console.log = value => { report = JSON.parse(value); };
    await main({holdout:'album',evidence:'recorded'});
  } finally { console.log = log; }
  const usable = report.groups.find(g => JSON.parse(g.group)[3] === 2);
  assert.equal(usable.references, 2);
  assert.equal(usable.evaluated, 0, 'A family bridged by an unscorable row cannot leak into references');
  assert.equal(usable.abstentionReasons.openSet.noCandidates, 1);
  assert.equal(usable.skippedReasons.missingAlbum, 1);
  const invalid = report.groups.find(g => JSON.parse(g.group)[2] === null && JSON.parse(g.group)[3] === null);
  assert.equal(invalid.skippedReasons.invalidOrMissingEmbedding, 2);
  for (const group of report.groups) {
    const sum = counts => Object.values(counts).reduce((a,b)=>a+b,0);
    assert.equal(group.explicit, group.evaluated + group.openSet.evaluated + sum(group.skippedReasons));
    assert.equal(group.skipped, sum(group.skippedReasons));
    assert.equal(group.abstained, sum(group.abstentionReasons.known));
    assert.equal(group.openSet.abstained, sum(group.abstentionReasons.openSet));
  }
  console.log('face feedback audit: model isolation, copy lineage, missing vectors, decision reasons and read-only evaluation passed');
}
test().catch((error) => { console.error(error); process.exitCode = 1; });
