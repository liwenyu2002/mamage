const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessRelease, photoIndex013 } = require('./maintenance-release-preflight.cjs');

const older = '20261226_008_activity_web_layout.sql';
const news = '20261226_009_ai_news_receipts_and_scope.sql';
const upload = '20261226_010_photo_upload_receipts.sql';
const dispatch = '20261226_011_ai_news_dispatch_and_receipts.sql';
const archive = '20261226_012_activity_article_images.sql';
const candidateSha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const baseline = new Map([[older,'unchanged']]);
const candidate = new Map([[upload,'upload'], [older,'unchanged'], [news,'news']]);
const assess = (options = {}) => assessRelease({ baseline, candidate, candidateSha, applied:[older], ...options });
const approvedFacts = {
  candidate:candidateSha, backup:{databaseSHA256:digest,restoredDatabaseSHA256:digest},
  news:{writesStopped:true,workersStopped:true}, upload:{overlap:'drained'},
};

test('preflight lists candidates in runner order and flags every incomplete gate without writing SQL', () => {
  const report = assess();
  assert.equal(report.status, 'review-required');
  assert.deepEqual(report.newInCandidate, [news, upload]);
  assert.deepEqual(report.pending, [news, upload]);
  assert.equal(report.maintenanceWindow, true);
  assert.equal(report.uploadOverlapReview, true);
  assert.deepEqual(report.missingEvidence, ['same-backup-restore','old-news-writes-stopped','old-news-workers-stopped','keyed-upload-overlap-reviewed']);
});

test('preapplying the SQL does not clear an old-version overlap, and evidence cannot replace the ledger', () => {
  const applied = [older, news, upload];
  assert.deepEqual(assess({applied}).pending, []);
  assert.equal(assess({applied}).status, 'review-required');
  assert.equal(assess({evidence:approvedFacts}).status, 'review-required');
  const ready = assess({applied,evidence:approvedFacts});
  assert.equal(ready.status, 'maintenance-evidence-consistent');
  assert.equal(ready.maintenanceWindow, true);
  assert.deepEqual(ready.missingEvidence, []);
  assert.equal(assess({baseline:candidate,applied}).status, 'no-blocker-in-supplied-evidence');
});

test('010 alone requests an overlap decision without imposing a maintenance window', () => {
  const report = assess({candidate:new Map([[older,'unchanged'],[upload,'upload']]),applied:[older,upload],
    evidence:{candidate:candidateSha, upload:{overlap:'verified-compatible'}}});
  assert.equal(report.status, 'no-blocker-in-supplied-evidence');
  assert.equal(report.maintenanceWindow, false);
  assert.equal(report.uploadOverlapReview, true);
});

test('lists all four migration policies and keeps pending SQL as an independent blocker', () => {
  const all = new Map([[archive,'archive'], [dispatch,'dispatch'], ...candidate]);
  const evidence = {...approvedFacts,
    news:{...approvedFacts.news, workerHandoff:'drained-and-fenced'}, archiveImages:{writesDrained:true}};
  const report = assess({candidate:all, evidence});
  assert.deepEqual(report.migrationChecks, [
    {migration:news, policy:'maintenance-window'}, {migration:upload, policy:'upload-overlap'},
    {migration:dispatch, policy:'maintenance-window'}, {migration:archive, policy:'archive-write-overlap'},
  ]);
  assert.deepEqual(report.maintenanceMigrations, [news, dispatch]);
  assert.deepEqual(report.pending, [news, upload, dispatch, archive]);
  assert.deepEqual(report.missingEvidence, []);
  assert.equal(report.status, 'review-required');
  assert.equal(assess({candidate:all, evidence, applied:[older,news,upload,dispatch,archive]}).status,
    'maintenance-evidence-consistent');
});

test('011 alone requires drained and fenced legacy workers even if its SQL is already applied', () => {
  const next = new Map([...candidate,[dispatch,'dispatch']]);
  const applied = [older,news,upload,dispatch];
  const options = {baseline:candidate, candidate:next, applied};
  const report = assess({...options, evidence:approvedFacts});
  assert.deepEqual(report.pending, []);
  assert.deepEqual(report.maintenanceMigrations, [dispatch]);
  assert.deepEqual(report.missingEvidence, ['legacy-news-worker-handoff']);
  assert.equal(report.status, 'review-required');
  const evidenceWith = workerHandoff => ({...approvedFacts, news:{...approvedFacts.news, workerHandoff}});
  assert.equal(assess({...options, evidence:evidenceWith('drained')}).status, 'review-required');
  assert.equal(assess({...options, evidence:evidenceWith('drained-and-fenced')}).status, 'maintenance-evidence-consistent');
  assert.equal(assess({...options, baseline:next}).status, 'no-blocker-in-supplied-evidence');
});

test('012 alone gates affected archive writes while leaving the news maintenance window off', () => {
  const next = new Map([...baseline,[archive,'archive']]);
  const options = {candidate:next, applied:[older,archive]};
  const report = assess(options);
  assert.equal(report.maintenanceWindow, false);
  assert.equal(report.archiveWriteOverlapReview, true);
  assert.deepEqual(report.missingEvidence, ['legacy-archive-image-writes-drained']);
  assert.equal(report.status, 'review-required');
  assert.equal(assess({...options, evidence:{candidate:candidateSha, archiveImages:{writesDrained:true}}}).status,
    'no-blocker-in-supplied-evidence');
  assert.equal(assess({...options, baseline:next}).archiveWriteOverlapReview, false);
});

test('rejects mismatched evidence and never treats uncommitted SQL as release evidence', () => {
  assert.throws(() => assess({evidence:{...approvedFacts,candidate:'c'.repeat(40)}}), /exact committed candidate/);
  assert.throws(() => assess({worktree:true,evidence:approvedFacts}), /exact committed candidate/);
  assert.equal(assess({worktree:true,baseline:candidate,applied:[older,news,upload]}).status,'review-required');
  const report = assess({applied:[older,news,upload],evidence:{...approvedFacts,
    backup:{databaseSHA256:digest, restoredDatabaseSHA256:'c'.repeat(64)}, news:{writesStopped:true}}});
  assert.deepEqual(report.missingEvidence,['same-backup-restore','old-news-workers-stopped']);
});

test('reports edited applied SQL and ledger divergence without treating them as pending', () => {
  const unknown = '20261226_011_unknown.sql';
  const report = assess({baseline:candidate,candidate:new Map([...candidate,[news,'edited']]),applied:[older,news,upload,unknown]});
  assert.deepEqual(report.pending,[]);
  assert.deepEqual(report.changedApplied,[news]);
  assert.deepEqual(report.appliedNotInCandidate,[unknown]);
  assert.equal(report.status,'review-required');
  assert.throws(() => assess({applied:[older,older]}), /unique migration filenames/);
});

test('an unclassified new migration cannot get a green result from the ledger alone', () => {
  const unknown = '20261226_013_future.sql';
  const report = assess({candidate:new Map([...baseline,[unknown,'new']]), applied:[older,unknown]});
  assert.deepEqual(report.pending, []);
  assert.deepEqual(report.unclassifiedMigrations, [unknown]);
  assert.equal(report.maintenanceWindow, false);
  assert.equal(report.status, 'review-required');
});


test('013 is an online index and code rollback can retain the applied index', () => {
  const indexed = new Map([...baseline,[photoIndex013,'index']]);
  const applied = [older,photoIndex013];
  const next = assess({candidate:indexed,applied});
  assert.equal(next.status, 'no-blocker-in-supplied-evidence');
  assert.deepEqual(next.migrationChecks, [{migration:photoIndex013, policy:'online-index'}]);
  assert.equal(next.maintenanceWindow, false);
  assert.deepEqual(assess({candidate:indexed}).pending, [photoIndex013]);
  const rollback = assess({baseline:indexed,candidate:baseline,applied});
  assert.equal(rollback.status, 'no-blocker-in-supplied-evidence');
  assert.deepEqual(rollback.retainedOnlineMigrations, [photoIndex013]);
});
