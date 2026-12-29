const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessRelease, guardSensitiveMigrations, photoIndex013, activityWebProgress014 } = require('./maintenance-release-preflight.cjs');
const { listMigrationFiles } = require('../apps/server/lib/migration_files');
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');

const older = '20261226_008_activity_web_layout.sql';
const news = '20261226_009_ai_news_receipts_and_scope.sql';
const upload = '20261226_010_photo_upload_receipts.sql';
const dispatch = '20261226_011_ai_news_dispatch_and_receipts.sql';
const archive = '20261226_012_activity_article_images.sql';
const candidateSha = 'a'.repeat(40);
const baselineSha = 'e'.repeat(40);
const digest = 'b'.repeat(64);
const baseline = new Map([[older,'unchanged']]);
const candidate = new Map([[upload,'upload'], [older,'unchanged'], [news,'news']]);
const assess = (options = {}) => assessRelease({ baseline, candidate, candidateSha, applied:[older], ...options });
const approvedFacts = {
  candidate:candidateSha, backup:{databaseSHA256:digest,restoredDatabaseSHA256:digest},
  news:{writesStopped:true,workersStopped:true}, upload:{overlap:'drained'},
};
const activityWebFacts = {
  candidate:candidateSha, backup:approvedFacts.backup,
  activityWeb:{baseline:baselineSha, workerHandoff:'drained-and-fenced', mediaWritesStopped:true, schemaVerified:true, progressVerified:true},
};
const with014 = new Map([...baseline, [activityWebProgress014,'progress']]);

for (const migration of [videoPublications015, '20261227_017_news_publications.sql', '20261229_018_library_transfer_audit.sql']) {
  test(`${migration} requires a receipt, preserves 014 and allows code rollback`, () => {
    assert.ok(listMigrationFiles().includes(migration));
    const next = new Map([...with014, [migration, 'publications']]);
    const applied = [...with014.keys()];
    const compatible = { baseline:true,candidate:true };
    const options = {baseline:with014, candidate:next, activityWebCompatibility:compatible, applied};
    const pending = assess(options);
    assert.equal(pending.status, 'review-required');
    assert.deepEqual(pending.pending, [migration]);
    assert.deepEqual(pending.migrationChecks, [{migration, policy:'additive-table'}]);
    assert.equal(pending.maintenanceWindow, false);
    assert.equal(pending.activityWebOrdinaryReleaseBlocked, false);
    assert.deepEqual(guardSensitiveMigrations([activityWebProgress014,migration]), [activityWebProgress014]);
    assert.equal(assess({...options, applied:[...next.keys()]}).status, 'no-blocker-in-supplied-evidence');
    const rollback = assess({...options, baseline:next, candidate:with014, applied:[...next.keys()]});
    assert.deepEqual(rollback.retainedAdditiveMigrations, [migration]);
    assert.equal(rollback.status, 'no-blocker-in-supplied-evidence');
    const edited = assess({...options, baseline:next, candidate:new Map([...next,[migration,'rewritten']]), applied:[...next.keys()]});
    assert.deepEqual(edited.changedApplied, [migration]);
    assert.equal(edited.status, 'review-required');
  });
}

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

test('014 first adoption requires a dedicated maintenance handoff even with a preapplied ledger', () => {
  const applied = [older,activityWebProgress014];
  const options = {baselineSha, candidate:with014, applied, activityWebCompatibility:{baseline:false,candidate:true}};
  const report = assess(options);
  assert.deepEqual(guardSensitiveMigrations([photoIndex013,activityWebProgress014]), [activityWebProgress014]);
  assert.deepEqual(report.pending, []);
  assert.deepEqual(report.unclassifiedMigrations, []);
  assert.deepEqual(report.migrationChecks, [{migration:activityWebProgress014,policy:'maintenance-window'}]);
  assert.deepEqual(report.maintenanceMigrations, [activityWebProgress014]);
  assert.equal(report.activityWebOrdinaryReleaseBlocked, true);
  assert.deepEqual(report.missingEvidence, [
    'same-backup-restore','activity-web-handoff-baseline','legacy-activity-web-worker-handoff',
    'activity-web-media-writes-stopped','activity-web-schema-verified','activity-web-progress-verified',
  ]);
  assert.equal(report.status,'review-required');
  assert.equal(assess({...options, applied:[older], evidence:activityWebFacts}).status,'review-required');
  const ready = assess({...options,evidence:activityWebFacts});
  assert.equal(ready.status,'maintenance-evidence-consistent');
  assert.equal(ready.activityWebOrdinaryReleaseBlocked,true);
  for (const [field,value] of [
    ['baseline','f'.repeat(40)], ['workerHandoff','drained'], ['mediaWritesStopped',false],
    ['schemaVerified',false], ['progressVerified',false],
  ]) {
    const evidence = {...activityWebFacts,activityWeb:{...activityWebFacts.activityWeb,[field]:value}};
    assert.equal(assess({...options,evidence}).status,'review-required',field);
  }
});

test('keeping the 014 SQL cannot pass with an incompatible candidate or restart an incompatible baseline', () => {
  const options = {baseline:with014, baselineSha, candidate:new Map(with014), applied:[older,activityWebProgress014]};
  const compatible = {baseline:true,candidate:true};
  const current = assess({...options, activityWebCompatibility:compatible});
  assert.equal(current.status,'no-blocker-in-supplied-evidence');
  assert.equal(current.activityWebOrdinaryReleaseBlocked,false);
  const staleBaseline = assess({...options, activityWebCompatibility:{...compatible,baseline:false}});
  assert.equal(staleBaseline.status,'review-required');
  assert.deepEqual(staleBaseline.maintenanceMigrations,[activityWebProgress014]);
  assert.equal(staleBaseline.activityWebOrdinaryReleaseBlocked,true);
  const staleCandidate = assess({...options, activityWebCompatibility:{...compatible,candidate:false}, evidence:activityWebFacts});
  assert.equal(staleCandidate.status,'review-required');
  assert.ok(staleCandidate.missingEvidence.includes('candidate-activity-web-worker-contract'));
});

test('014 rollback cannot remove or rewrite the migration even if maintenance is attested or its ledger is incomplete', () => {
  for (const applied of [[older],[older,activityWebProgress014]]) {
    const options = {baseline:with014, baselineSha, applied, evidence:activityWebFacts,
      activityWebCompatibility:{baseline:true,candidate:true}};
    const rollback = assess({...options,candidate:baseline});
    assert.equal(rollback.status,'review-required');
    assert.equal(rollback.activityWebRollback,true);
    assert.equal(rollback.activityWebOrdinaryReleaseBlocked,true);
    const rewritten = assess({...options,candidate:new Map([[older,'unchanged'],[activityWebProgress014,'edited']])});
    assert.equal(rewritten.activityWebSqlChanged,true);
    assert.equal(rewritten.status,'review-required');
  }
  const ledgerOnly = assess({candidate:baseline,applied:[older,activityWebProgress014],evidence:activityWebFacts});
  assert.equal(ledgerOnly.activityWebRollback,true);
  assert.equal(ledgerOnly.status,'review-required');
});

test('a future unknown SQL still blocks even alongside a compatible 014 and an up-to-date ledger', () => {
  const future = '20261226_015_future.sql';
  const options = {baseline:with014, candidate:new Map([...with014,[future,'new']]),
    activityWebCompatibility:{baseline:true,candidate:true},applied:[older,activityWebProgress014,future]};
  const report = assess(options);
  assert.deepEqual(report.pending,[]);
  assert.deepEqual(report.unclassifiedMigrations,[future]);
  assert.equal(report.status,'review-required');
});

const activityFiles = listMigrationFiles().filter(name => /^(20261226_00[1-8]|20261227_016)_/.test(name));
const prior = '20261212_001_college_window_project_trigger_lock.sql';
const beforeActivity = new Map([[prior,'prior']]);
const afterActivity = new Map([...beforeActivity, ...activityFiles.map(name => [name,name])]);
const activityOptions = { baseline:beforeActivity, baselineSha, candidate:afterActivity, applied:[...afterActivity.keys()] };
const activityFacts = {
  candidate:candidateSha, backup:approvedFacts.backup,
  activity:{baseline:baselineSha, writesStopped:true, workerHandoff:'drained-and-fenced', schemaVerified:true},
};

test('each actual 001–008 and 016 SQL needs a maintenance handoff even after preapplication', () => {
  assert.equal(activityFiles.length, 9);
  for (const name of activityFiles) {
    const options = { ...activityOptions, baseline:new Map(afterActivity) };
    options.baseline.delete(name);
    const report = assess(options);
    assert.deepEqual(report.unclassifiedMigrations, []);
    assert.deepEqual(report.migrationChecks, [{migration:name,policy:'maintenance-window'}]);
    assert.deepEqual(report.maintenanceMigrations, [name]);
    assert.deepEqual(report.missingEvidence, [
      'same-backup-restore','activity-handoff-baseline','activity-writes-stopped',
      'legacy-activity-worker-handoff','activity-schema-verified',
    ]);
    assert.equal(report.status, 'review-required');
    assert.equal(assess({...options,evidence:activityFacts}).status, 'maintenance-evidence-consistent');
  }
  const initial = assess({...activityOptions,applied:[prior],evidence:activityFacts});
  assert.deepEqual(initial.pending, activityFiles);
  assert.equal(initial.status, 'review-required');
  assert.equal(assess({...activityOptions,baseline:afterActivity}).status, 'no-blocker-in-supplied-evidence');
});

test('activity evidence is tied to the deployment and independent of 012 and 014', () => {
  for (const [field,value] of [
    ['baseline','f'.repeat(40)], ['writesStopped','true'], ['workerHandoff','drained'], ['schemaVerified',false],
  ]) {
    const evidence = {...activityFacts,activity:{...activityFacts.activity,[field]:value}};
    assert.equal(assess({...activityOptions,evidence}).status, 'review-required',field);
  }
  const next = new Map([...afterActivity,[archive,'images'],[activityWebProgress014,'progress']]);
  const options = {...activityOptions,candidate:next,applied:[...next.keys()],activityWebCompatibility:{baseline:false,candidate:true}};
  const report = assess({...options,evidence:activityFacts});
  assert.ok(report.missingEvidence.includes('legacy-archive-image-writes-drained'));
  assert.ok(report.missingEvidence.includes('activity-web-schema-verified'));
  const oldFacts = {...activityWebFacts,archiveImages:{writesDrained:true}};
  assert.equal(assess({...options,evidence:oldFacts}).status, 'review-required');
  const ready = assess({...options,evidence:{...oldFacts,...activityFacts}});
  assert.equal(ready.status, 'maintenance-evidence-consistent');
  assert.equal(ready.activityWebOrdinaryReleaseBlocked, true);
  assert.deepEqual(guardSensitiveMigrations(listMigrationFiles()), [news,upload,dispatch,archive,activityWebProgress014]);
});

test('activity handoff cannot excuse rollback, edited SQL or a lookalike filename', () => {
  const options = {...activityOptions,baseline:afterActivity,evidence:activityFacts};
  const jobs = activityFiles.at(-1);
  const rollback = assess({...options,candidate:beforeActivity,applied:[prior]});
  assert.deepEqual(rollback.removedActivityMigrations, activityFiles);
  assert.equal(rollback.status, 'review-required');
  const edited = assess({...options,candidate:new Map([...afterActivity,[jobs,'edited']])});
  assert.deepEqual(edited.changedApplied, [jobs]);
  assert.equal(edited.status, 'review-required');
  const unknown = '20261227_016_activity_wechat_archive_jobs_extra.sql';
  const next = new Map([...afterActivity,[unknown,'new']]);
  const report = assess({...options,candidate:next,applied:[...next.keys()]});
  assert.deepEqual(report.unclassifiedMigrations, [unknown]);
  assert.equal(report.status, 'review-required');
});
