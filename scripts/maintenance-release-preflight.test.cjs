const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessRelease } = require('./maintenance-release-preflight.cjs');

const older = '20261226_008_activity_web_layout.sql';
const news = '20261226_009_ai_news_receipts_and_scope.sql';
const upload = '20261226_010_photo_upload_receipts.sql';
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
