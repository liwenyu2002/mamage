#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { listMigrationFiles, MIGRATIONS_DIR } = require('../apps/server/lib/migration_files');
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');
const { newsPublications017, libraryAudit018 } = require('../apps/server/scripts/migration_schema_checks');

const root = path.resolve(__dirname, '..');
const migrations = 'apps/server/scripts/migrations/';
const commitPattern = /^[a-f0-9]{40}$/;
const filenamePattern = /^[0-9]{8}_[0-9]{3}_[A-Za-z0-9_]+\.sql$/;
const digestPattern = /^[a-f0-9]{64}$/;
// These migrations need an initial maintenance handoff, but do not add
// cross-version code markers to the ordinary release's workerContracts.
const activityMigrations = new Set([
  '20261226_001_activity_assets.sql',
  '20261226_002_activity_intelligence.sql',
  '20261226_003_activity_article_archives.sql',
  '20261226_004_activity_web.sql',
  '20261226_005_activity_web_photos.sql',
  '20261226_006_activity_related_albums.sql',
  '20261226_007_activity_article_layout.sql',
  '20261226_008_activity_web_layout.sql',
  '20261227_016_activity_wechat_archive_jobs.sql',
]);
const news009 = '20261226_009_ai_news_receipts_and_scope.sql';
const upload010 = '20261226_010_photo_upload_receipts.sql';
const news011 = '20261226_011_ai_news_dispatch_and_receipts.sql';
const archive012 = '20261226_012_activity_article_images.sql';
const photoIndex013 = '20261226_013_photo_owner_pagination_index.sql';
const activityWebProgress014 = '20261226_014_activity_web_progress.sql';
const migrationPolicies = new Map([
  ...[...activityMigrations].map(name => [name, 'maintenance-window']),
  [news009, 'maintenance-window'],
  [upload010, 'upload-overlap'],
  [news011, 'maintenance-window'],
  [archive012, 'archive-write-overlap'],
  [photoIndex013, 'online-index'],
  [activityWebProgress014, 'maintenance-window'],
  [videoPublications015, 'additive-table'],
  [newsPublications017, 'additive-table'],
  [libraryAudit018, 'additive-table'],
]);

const activityWebContract = {
  'lib/activity_web_worker.js': ['job.localDue', 'await dao.markVisualProgress('],
  'lib/queries/activity_web.js': ['p.activity_media_version>', 'UPDATE activity_web_polls SET last_visual_at=?,last_visual_photo=?'],
  'lib/queries/activity_web_album.js': ['p.activity_media_version AS photoVersion'],
};

function maintenanceMigrations(names) {
  return [...names].filter(name => migrationPolicies.get(name) === 'maintenance-window');
}

// Ordinary releases restart old API code in guards, so both versions must
// implement every write contract. Online index changes add no write contract.
function guardSensitiveMigrations(names) {
  return [...names].filter(name => migrationPolicies.has(name) && !activityMigrations.has(name)
    && !['online-index', 'additive-table'].includes(migrationPolicies.get(name)));
}

const git = args => execFileSync('git', args, { cwd:root, encoding:'utf8', stdio:['ignore','pipe','ignore'],
  env:{ ...process.env, GIT_NO_LAZY_FETCH:'1' } });

function committedMigrations(sha) {
  if (!commitPattern.test(sha || '')) throw Error('Use a full committed SHA');
  if (git(['cat-file', '-t', sha]).trim() !== 'commit') throw Error('Candidate and baseline must be commits');
  const files = new Map();
  for (const entry of git(['ls-tree', '-rz', sha, '--', migrations]).split('\0').filter(Boolean)) {
    const [header, file] = entry.split('\t');
    const [mode, type, id] = header.split(' ');
    const name = file.slice(migrations.length);
    if (path.basename(name) !== name || name.startsWith('.') || !/\.sql$/i.test(name)) continue;
    if (type !== 'blob' || !/^100[0-7]{3}$/.test(mode) || !filenamePattern.test(name)) throw Error('Unsafe or invalid committed migration entry');
    files.set(name, id);
  }
  return files;
}

function hasActivityWebContract(read) {
  return Object.entries(activityWebContract).every(([file, markers]) => {
    const content = read(file);
    return typeof content === 'string' && markers.every(marker => content.includes(marker));
  });
}

function committedActivityWebContract(sha) {
  return hasActivityWebContract(file => {
    const spec = sha + ':apps/server/' + file;
    try { return git(['cat-file','blob',spec]); }
    catch { return null; }
  });
}

function worktreeActivityWebContract() {
  const api = path.resolve(MIGRATIONS_DIR, '../..');
  return hasActivityWebContract(file => {
    const filename = path.join(api, file);
    if (!fs.lstatSync(filename, {throwIfNoEntry:false})?.isFile()) return null;
    return fs.readFileSync(filename, 'utf8');
  });
}

function worktreeMigrations() {
  return new Map(listMigrationFiles().map(name => {
    const file = path.join(MIGRATIONS_DIR, name);
    if (!filenamePattern.test(name) || !fs.lstatSync(file).isFile()) throw Error('Unsafe or invalid worktree migration entry');
    const bytes = fs.readFileSync(file);
    const id = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return [name, id];
  }));
}

function readJson(file, label) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error(`Use a local regular ${label} JSON file of at most 1 MiB`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error(`Invalid ${label} JSON`); }
}

function assessRelease({ baseline, baselineSha, candidate, applied, candidateSha, worktree = false, evidence, activityWebCompatibility }) {
  if (!baseline.size || !candidate.size) throw Error('Baseline and candidate must contain migration SQL');
  if (!Array.isArray(applied) || applied.some(name => typeof name !== 'string' || !filenamePattern.test(name)) ||
      new Set(applied).size !== applied.length) throw Error('Ledger must be a JSON array of unique migration filenames');
  if (evidence !== undefined && (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
      evidence.candidate !== candidateSha || worktree)) {
    throw Error('Evidence must identify the exact committed candidate SHA');
  }
  const ledger = new Set(applied);
  const ordered = [...candidate.keys()].sort((a,b) => a.localeCompare(b));
  const newInCandidate = ordered.filter(name => !baseline.has(name));
  const pending = ordered.filter(name => !ledger.has(name));
  const differsFromBaseline = name => baseline.get(name) !== candidate.get(name);
  const changedApplied = ordered.filter(name => ledger.has(name) && baseline.has(name) && differsFromBaseline(name));
  const appliedNotInCandidate = applied.filter(name => !candidate.has(name)).sort();
  const removedActivityMigrations = [...activityMigrations].filter(name =>
    (baseline.has(name) || ledger.has(name)) && !candidate.has(name));
  const contains014 = candidate.has(activityWebProgress014);
  const baseline014 = baseline.has(activityWebProgress014);
  const activityWebRollback = !contains014 && (baseline014 || ledger.has(activityWebProgress014));
  const activityWebSqlChanged = contains014 && baseline014 && differsFromBaseline(activityWebProgress014);
  const activityWebHandoff = contains014 && (!baseline014 || !ledger.has(activityWebProgress014)
    || activityWebSqlChanged || activityWebCompatibility?.baseline !== true);
  const activityWebOrdinaryReleaseBlocked = activityWebRollback || activityWebHandoff
    || (contains014 && activityWebCompatibility?.candidate !== true);
  const migrationChecks = ordered.filter(name => migrationPolicies.has(name) && (!ledger.has(name) || differsFromBaseline(name)
    || (name === activityWebProgress014 && activityWebOrdinaryReleaseBlocked)))
    .map(name => ({ migration:name, policy:migrationPolicies.get(name) }));
  const requiredMaintenance = maintenanceMigrations(migrationChecks.map(check => check.migration));
  const unclassifiedMigrations = ordered.filter(name => differsFromBaseline(name) && !migrationPolicies.has(name));
  const maintenanceWindow = requiredMaintenance.length > 0;
  const uploadOverlapReview = migrationChecks.some(check => check.migration === upload010);
  const archiveWriteOverlapReview = migrationChecks.some(check => check.migration === archive012);
  const backupVerified = typeof evidence?.backup?.databaseSHA256 === 'string' && digestPattern.test(evidence.backup.databaseSHA256)
    && evidence.backup.databaseSHA256 === evidence.backup.restoredDatabaseSHA256;
  const missingEvidence = [];
  if (maintenanceWindow && !backupVerified) missingEvidence.push('same-backup-restore');
  if (requiredMaintenance.some(name => activityMigrations.has(name))) {
    if (!commitPattern.test(baselineSha || '') || evidence?.activity?.baseline !== baselineSha) {
      missingEvidence.push('activity-handoff-baseline');
    }
    if (evidence?.activity?.writesStopped !== true) missingEvidence.push('activity-writes-stopped');
    if (evidence?.activity?.workerHandoff !== 'drained-and-fenced') missingEvidence.push('legacy-activity-worker-handoff');
    if (evidence?.activity?.schemaVerified !== true) missingEvidence.push('activity-schema-verified');
  }
  const newsMaintenance = requiredMaintenance.includes(news009) || requiredMaintenance.includes(news011);
  if (newsMaintenance && evidence?.news?.writesStopped !== true) missingEvidence.push('old-news-writes-stopped');
  if (newsMaintenance && evidence?.news?.workersStopped !== true) missingEvidence.push('old-news-workers-stopped');
  if (requiredMaintenance.includes(news011) && evidence?.news?.workerHandoff !== 'drained-and-fenced') {
    missingEvidence.push('legacy-news-worker-handoff');
  }
  if (uploadOverlapReview && !['disabled', 'drained', 'verified-compatible'].includes(evidence?.upload?.overlap)) {
    missingEvidence.push('keyed-upload-overlap-reviewed');
  }
  if (archiveWriteOverlapReview && evidence?.archiveImages?.writesDrained !== true) {
    missingEvidence.push('legacy-archive-image-writes-drained');
  }
  if (contains014 && activityWebCompatibility?.candidate !== true) missingEvidence.push('candidate-activity-web-worker-contract');
  if (activityWebHandoff) {
    if (!commitPattern.test(baselineSha || '') || evidence?.activityWeb?.baseline !== baselineSha) {
      missingEvidence.push('activity-web-handoff-baseline');
    }
    if (evidence?.activityWeb?.workerHandoff !== 'drained-and-fenced') missingEvidence.push('legacy-activity-web-worker-handoff');
    if (evidence?.activityWeb?.mediaWritesStopped !== true) missingEvidence.push('activity-web-media-writes-stopped');
    if (evidence?.activityWeb?.schemaVerified !== true) missingEvidence.push('activity-web-schema-verified');
    if (evidence?.activityWeb?.progressVerified !== true) missingEvidence.push('activity-web-progress-verified');
  }
  const retainedOnlineMigrations = appliedNotInCandidate.filter(name => migrationPolicies.get(name) === 'online-index');
  const retainedAdditiveMigrations = appliedNotInCandidate.filter(name => migrationPolicies.get(name) === 'additive-table');
  const blocked = worktree || pending.length || changedApplied.length || removedActivityMigrations.length ||
    activityWebRollback || activityWebSqlChanged ||
    appliedNotInCandidate.some(name => !retainedOnlineMigrations.includes(name) && !retainedAdditiveMigrations.includes(name))
    || unclassifiedMigrations.length || missingEvidence.length;
  return {
    candidate: worktree ? 'worktree-preview' : candidateSha,
    status: blocked ? 'review-required' : maintenanceWindow ? 'maintenance-evidence-consistent' : 'no-blocker-in-supplied-evidence',
    newInCandidate, pending, changedApplied, appliedNotInCandidate, retainedOnlineMigrations, retainedAdditiveMigrations, unclassifiedMigrations,
    migrationChecks, maintenanceWindow, maintenanceMigrations:requiredMaintenance, uploadOverlapReview, archiveWriteOverlapReview, missingEvidence,
    removedActivityMigrations, activityWebOrdinaryReleaseBlocked, activityWebRollback, activityWebSqlChanged,
  };
}

function main(args) {
  const { values } = parseArgs({args, options:{baseline:{type:'string'}, candidate:{type:'string'}, worktree:{type:'boolean'},
    ledger:{type:'string'}, evidence:{type:'string'}, help:{type:'boolean'}}});
  if (values.help) {
    console.log('node scripts/maintenance-release-preflight.cjs --baseline <SHA> (--candidate <SHA> | --worktree) --ledger <json> [--evidence <json>]');
    console.log('001–008 and 016 require a verified same-backup restore and activity: { baseline: "<SHA>", writesStopped: true, workerHandoff: "drained-and-fenced", schemaVerified: true }.');
    console.log('014 maintenance evidence requires a verified same-backup restore and activityWeb: { baseline: "<SHA>", workerHandoff: "drained-and-fenced", mediaWritesStopped: true, schemaVerified: true, progressVerified: true }.');
    console.log('An 014 handoff remains blocked for ordinary release even when the maintenance evidence is consistent.');
    return 0;
  }
  if (!values.baseline || !values.ledger || Boolean(values.candidate) === Boolean(values.worktree)) throw Error('Supply --baseline, --ledger and exactly one of --candidate or --worktree');
  const baseline = committedMigrations(values.baseline);
  const candidate = values.worktree ? worktreeMigrations() : committedMigrations(values.candidate);
  const activityWebCompatibility = candidate.has(activityWebProgress014) ? {
    baseline:baseline.has(activityWebProgress014) && committedActivityWebContract(values.baseline),
    candidate:values.worktree ? worktreeActivityWebContract() : committedActivityWebContract(values.candidate),
  } : undefined;
  const report = assessRelease({ baseline, baselineSha:values.baseline, candidate, candidateSha:values.candidate, activityWebCompatibility,
    worktree:values.worktree, applied:readJson(values.ledger, 'ledger'),
    evidence:values.evidence ? readJson(values.evidence, 'evidence') : undefined });
  console.log(JSON.stringify(report, null, 2));
  return report.status === 'review-required' ? 2 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { assessRelease, guardSensitiveMigrations, news009, upload010, news011, archive012, photoIndex013, activityWebProgress014 };
