const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { verify, restoreContainer, verifySnapshot } = require('./verify-release-backup.cjs');

const digest = 'a'.repeat(64);
const receipt = { verified: true, databaseSHA256: digest };
const target = { namespace: 'fixture', release: 'fixture' };

function cluster({ createError, deleteError, failure = false, restoreLog, bundleDigest = digest } = {}) {
  const calls = [];
  let job;
  const options = { wait: () => assert.fail('Unexpected poll wait'), kubectl(args, input) {
    calls.push(args);
    if (args[0] === 'get' && args[1] === 'cronjob') {
      return JSON.stringify({ spec: { suspend: false, jobTemplate: { spec: { template: {
        metadata: { labels: { app: 'fixture' } },
        spec: { volumes: [{ name: 'work', emptyDir: {} }, { name: 'tmp', emptyDir: {} }],
          initContainers: [{ image: 'db-fixture', env: [{ name: 'DB_PASSWORD', value: 'discarded-fixture-value' }] }],
          containers: [{ name: 'encrypt-and-store' }] },
      } } } } });
    }
    if (args[0] === 'exec') return JSON.stringify(receipt);
    if (args[0] === 'create') {
      job = JSON.parse(input);
      if (createError) throw createError;
      return '';
    }
    if (args[0] === 'get' && args[1] === 'job') {
      assert.equal(args[2], job.metadata.name);
      return JSON.stringify({ status: { conditions: [{ type: failure ? 'Failed' : 'Complete', status: 'True' }] } });
    }
    if (args[0] === 'logs') {
      assert.equal(args[1], 'job/' + job.metadata.name);
      if (args[3] === 'restore') return restoreLog;
      return JSON.stringify({ checked: true, databaseSHA256: bundleDigest });
    }
    if (args[0] === 'delete') {
      assert.deepEqual(args, ['delete', 'job', job.metadata.name, '--ignore-not-found=true',
        '--cascade=foreground', '--wait=true', '--timeout=90s']);
      if (deleteError) throw deleteError;
      return '';
    }
    assert.fail('Unexpected kubectl command');
  } };
  return { options, calls, get job() { return job; } };
}

const restoreLog = (activity, publications = 'not-installed') =>
  [`restore-result\t9.6.0\t${activity}\t${publications}`, 6, 1, 2, 0, 0, 1].join('\n');

test('015 verified results require a content receipt without returning any document text', () => {
  assert.throws(()=>verify(target,true,cluster({restoreLog:restoreLog('verified','verified')}).options), /Missing 015 content verification/);
  const log = 'video-015-data\t3\t2\t1\t' + digest + '\n' + restoreLog('verified','verified');
  const result = verify(target,true,cluster({restoreLog:log}).options);
  assert.deepEqual(result.restored.videoPublicationsData,{rows:3,drafts:2,snapshots:1,sha256:digest});
});

test('restore reports the exact backup digest, runtime version and separate 014 result', () => {
  for (const activity of ['verified', 'not-installed']) {
    const mocked = cluster({ restoreLog: restoreLog(activity) });
    const result = verify(target, true, mocked.options);
    assert.equal(result.restoredDatabaseSHA256, digest);
    assert.equal(result.restored.activity014, activity);
    assert.equal(result.restored.videoPublications015, 'not-installed');
    assert.equal(result.restored.mysqlVersion, '9.6.0');
    assert.equal(mocked.job.kind, 'Job');
    assert.equal(mocked.job.spec.ttlSecondsAfterFinished, 600);
    assert.equal(mocked.job.spec.activeDeadlineSeconds, 900);
    assert.equal(mocked.job.spec.backoffLimit, 0);
    assert.equal(mocked.job.spec.template.spec.restartPolicy, 'Never');
    assert.equal(mocked.job.spec.template.spec.containers[0].env, undefined);
    assert.equal(mocked.calls.at(-1)[0], 'delete');
  }
});

test('backup-only verification retains cleanup without starting a MySQL container', () => {
  const mocked = cluster();
  assert.deepEqual(verify(target, false, mocked.options), { checked: true, databaseSHA256: digest });
  assert.deepEqual(mocked.job.spec.template.spec.containers.map(container => container.name), ['encrypt-and-store']);
  assert.ok(mocked.calls.every(args => args[3] !== 'restore'));
  assert.equal(mocked.calls.at(-1)[0], 'delete');
});

test('missing behavioral result and digest mismatch cannot pass verification', () => {
  for (const [mocked, error] of [
    [cluster({ restoreLog: '6\n1\n2\n0\n0\n1' }), /Incomplete database restore verification/],
    [cluster({ restoreLog: restoreLog('verified'), bundleDigest: 'b'.repeat(64) }), /digest mismatch/],
    [cluster({ failure: true, restoreLog: 'activity-014-write\nactivity-014-mysql-error 1449\nprivate stderr' }),
      /^Error: Bundle check failed at activity-014-write activity-014-mysql-error 1449$/],
  ]) {
    assert.throws(() => verify(target, true, mocked.options), error);
    assert.equal(mocked.calls.at(-1)[0], 'delete');
  }
});

test('an ambiguous create still attempts named cleanup and reports both failures', () => {
  const mocked = cluster({ createError: Error('lost create response'), deleteError: Error('cleanup transport failure') });
  assert.throws(() => verify(target, true, mocked.options), /lost create response\. Cleanup failed for restore-check job\//);
  assert.equal(mocked.calls.at(-1)[2], mocked.job.metadata.name);
});

test('a cleanup failure after a successful run cannot issue a successful receipt', () => {
  const mocked = cluster({ restoreLog: restoreLog('verified'), deleteError: Error('cleanup transport failure') });
  assert.throws(() => verify(target, true, mocked.options), /Cleanup failed for restore-check job\//);
});

const minimalDump = `
CREATE TABLE projects (id INT PRIMARY KEY);
CREATE TABLE photos (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, uuid CHAR(36) NOT NULL,
  project_id INT, organization_id INT, unit_id INT, timeline_section_id INT, url VARCHAR(80),
  thumb_url VARCHAR(80), playback_url VARCHAR(80), type VARCHAR(10), title VARCHAR(40));
CREATE TABLE activity_web_polls (id INT PRIMARY KEY);
CREATE TABLE album_desktop_workspaces (id INT PRIMARY KEY);
CREATE TABLE face_search_grants (id INT PRIMARY KEY);
CREATE TABLE schema_migrations (filename VARCHAR(190) PRIMARY KEY);
INSERT INTO schema_migrations VALUES ('legacy-fixture.sql');
`;
const filename014 = '20261226_014_activity_web_progress.sql';
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');
const videoDdl = readFileSync(join(__dirname, '../apps/server/scripts/migrations', videoPublications015), 'utf8');
const videoSchema = 'CREATE TABLE video_projects (id BIGINT UNSIGNED PRIMARY KEY); INSERT INTO video_projects VALUES (1),(2);'
  + 'CREATE TABLE video_render_jobs (id BIGINT UNSIGNED PRIMARY KEY, project_id BIGINT UNSIGNED); INSERT INTO video_render_jobs VALUES (7,1),(8,2);'
  + videoDdl + `INSERT INTO schema_migrations VALUES ('${videoPublications015}');\n`;
const videoRows = "LOCK TABLES `video_publications` WRITE;\n"
  + "INSERT INTO `video_publications` VALUES (1,0,'wechat',1,'文案\\'甲','2026-12-27 01:02:03.004'),"
  + "(1,7,'wechat',2,'快照稿','2026-12-27 01:02:03.005');\nUNLOCK TABLES;\n";
const videoDump = videoSchema + videoRows;
const ddl = readFileSync(join(__dirname, '../apps/server/scripts/migrations', filename014), 'utf8');
const receipt014 = `INSERT INTO schema_migrations VALUES ('${filename014}');`;
const mysqlAvailable = spawnSync('mysqld', ['--no-defaults', '--version'], { stdio: 'ignore' }).status === 0;

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function localSnapshot(t) {
  const home = realpathSync(mkdtempSync('/tmp/mamage-snapshot-'));
  const socket = join(home,'fixture.sock');
  const listener = createServer().listen(socket);
  t.after(() => new Promise(resolve => listener.close(() => {
    rmSync(home,{recursive:true,force:true});
    resolve();
  })));
  await once(listener,'listening');
  const attempt = 'fixture-014';
  const releaseRoot = join(home,'mamage-deploy');
  const directory = join(releaseRoot,'maintenance',attempt);
  mkdirSync(directory,{recursive:true,mode:0o700});
  const file = join(directory,'database-before.sql.gz');
  const bytes = gzipSync(minimalDump);
  const expected = hash(bytes);
  writeFileSync(file,bytes,{mode:0o600});
  const capturedAt = new Date().toISOString();
  writeFileSync(join(directory,'snapshot.json'), JSON.stringify({attempt,bytes:bytes.length,databaseSHA256:expected,
    baseline:'a'.repeat(40),candidate:'b'.repeat(40),namespace:'fixture',release:'fixture',
    deploymentUid:'33333333-3333-3333-3333-333333333333',databaseUuid:'44444444-4444-4444-4444-444444444444',
    fencedAt:capturedAt,capturedAt,privateProbe:'must never reach Docker or the receipt'}),{mode:0o600});
  return {home,file,bytes,expected,lock:join(releaseRoot,'kubernetes-release.lock'),
    inputs:{attempt,expected,image:'sha256:'+'1'.repeat(64),socket}};
}

test('explicit snapshot receipt binds the streamed bytes and rejects a different latest receipt', async t => {
  const fixture = await localSnapshot(t);
  const latest = verify(target,true,cluster({restoreLog:restoreLog('verified')}).options);
  const calls = [];
  let imported = fixture.expected;
  const execute = (file,args,options) => {
    assert.equal(file,'docker');
    assert.deepEqual(args.slice(2,4),['--host','unix://'+fixture.inputs.socket]);
    assert.deepEqual(Object.keys(options.env).sort(),['HOME','PATH']);
    assert.ok(existsSync(fixture.lock));
    calls.push(args[4]);
    if (args[4] === 'rm') return '';
    assert.ok(args.includes('--pull=never') && args.includes('--read-only') && args.includes('none'));
    assert.ok(!args.includes('--mount') && !args.includes('-e'));
    assert.deepEqual(readFileSync(options.stdio[0]),fixture.bytes);
    return 'snapshot-sha256\t' + imported + '\n' + restoreLog('not-installed') + '\n';
  };
  const options = {home:fixture.home,execute};
  const result = verifySnapshot(fixture.inputs,options);
  assert.deepEqual(calls,['run','rm']);
  assert.equal(result.source,'maintenance-snapshot');
  assert.equal(result.restoredDatabaseSHA256,fixture.expected);
  assert.notEqual(result.restoredDatabaseSHA256,latest.restoredDatabaseSHA256);
  assert.ok(!JSON.stringify(result).includes('privateProbe'));
  assert.throws(()=>verifySnapshot({...fixture.inputs,expected:latest.restoredDatabaseSHA256},options),/selected attempt and digest/);
  assert.deepEqual(calls,['run','rm']);
  imported = latest.restoredDatabaseSHA256;
  assert.throws(()=>verifySnapshot(fixture.inputs,options),/Imported snapshot digest differs/);
  assert.equal(existsSync(fixture.lock),false);
});

test('explicit snapshot refuses conflicting locks, changed bytes and symlinked input before Docker', async t => {
  const fixture = await localSnapshot(t);
  const execute = () => assert.fail('Docker must not run');
  const run = () => verifySnapshot(fixture.inputs,{home:fixture.home,execute});
  writeFileSync(fixture.lock,'already held',{mode:0o600});
  assert.throws(run,{code:'EEXIST'});
  assert.equal(readFileSync(fixture.lock,'utf8'),'already held');
  rmSync(fixture.lock);
  const changed = Buffer.from(fixture.bytes);
  changed[0] ^= 1;
  writeFileSync(fixture.file,changed);
  assert.throws(run,/Snapshot digest differs/);
  rmSync(fixture.file);
  writeFileSync(fixture.file+'.real',fixture.bytes,{mode:0o600});
  symlinkSync(fixture.file+'.real',fixture.file);
  assert.throws(run,{code:'ELOOP'});
  assert.equal(existsSync(fixture.lock),false);
});

test('local restore withholds receipts on cleanup failure and sanitizes subprocess diagnostics', async t => {
  const fixture = await localSnapshot(t);
  let failure = 'import';
  let named;
  const execute = (_file,args) => {
    if (args[4] === 'run') {
      named = args[args.indexOf('--name') + 1];
      if (failure === 'import') throw Error('fixture-private-sql');
      return 'snapshot-sha256\t' + fixture.expected + '\n' + restoreLog('not-installed') + '\n';
    }
    assert.deepEqual(args.slice(4),['rm','--force','--volumes',named]);
    if (failure === 'cleanup') throw Error('fixture-docker-diagnostic');
    return '';
  };
  const run = () => verifySnapshot(fixture.inputs,{home:fixture.home,execute});
  assert.throws(run,{message:'Local MySQL snapshot restore failed'});
  failure = 'cleanup';
  assert.throws(run,error => error.message === 'Cleanup failed for local restore container ' + named);
  assert.equal(existsSync(fixture.lock),false);
});

test('socket-only stdin import hashes the actual compressed stream', {skip:!mysqlAvailable}, () => {
  const dir = mkdtempSync('/tmp/mamage-stdin-restore-');
  try {
    mkdirSync(join(dir,'drill'));
    const bytes = gzipSync(minimalDump + videoDump);
    const script = restoreContainer({}, {snapshotStdin:true}).command.at(-1)
      .replaceAll('/tmp/check', dir+'/check').replaceAll('/tmp/import-error',dir+'/import-error')
      .replaceAll('/tmp/snapshot-', dir+'/snapshot-').replaceAll('/drill/data',dir+'/drill/data');
    const result = spawnSync('bash',['-euo','pipefail','-c',script],{
      input:bytes,cwd:dir,env:{PATH:process.env.PATH,HOME:dir,TZ:'UTC'},encoding:'utf8',timeout:12000,
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stdout+result.stderr);
    assert.ok(result.stdout.includes('snapshot-sha256\t'+hash(bytes)+'\n'));
    assert.match(result.stdout,/video-015-data\t2\t1\t1\t[a-f0-9]{64}/);
    assert.match(result.stdout,/restore-result\t[^\t]+\tnot-installed\tverified/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('socket-only MySQL restore checks 014 definers and 015 content and references', {
  timeout: 90000, skip: mysqlAvailable ? false : 'Local mysqld is required for the isolated restore probe',
}, async t => {
  const cases = [
    ['legacy fixture', minimalDump, /restore-result\t[^\t]+\tnot-installed/],
    ['complete 014', minimalDump + ddl + receipt014, /restore-result\t[^\t]+\tverified/],
    ['complete 014 and 015', minimalDump + ddl + receipt014 + videoDump, /restore-result\t[^\t]+\tverified\tverified/],
    ['empty 015 on first upgrade', minimalDump + videoSchema, /video-015-data\t0\t0\t0\t[a-f0-9]{64}/],
    ['015 dropped draft despite intact schema', minimalDump + videoDump, null, /video-015-content/,
      'DELETE FROM video_publications WHERE render_job_id=0'],
    ['015 changed draft despite equal counts and timestamp', minimalDump + videoDump, null, /video-015-content/,
      "UPDATE video_publications SET draft_json='changed',updated_at=updated_at WHERE render_job_id=0"],
    ['015 changed render snapshot despite equal counts', minimalDump + videoDump, null, /video-015-content/,
      "UPDATE video_publications SET draft_json='changed',updated_at=updated_at WHERE render_job_id=7"],
    ['015 project orphan inserted with foreign key checks off', minimalDump + videoSchema + 'SET FOREIGN_KEY_CHECKS=0;\n'
      + videoRows.replaceAll('(1,','(999,') + 'SET FOREIGN_KEY_CHECKS=1;', null, /video-015-orphans/],
    ['015 render snapshot points to a job in another project', minimalDump + videoSchema + videoRows.replace('(1,7,','(1,8,'),
      null, /video-015-orphans/],
    ['015 missing its cascade', minimalDump + videoDump + 'ALTER TABLE video_publications DROP FOREIGN KEY fk_video_publications_project;',
      null, /video-015-structure/],
    ['missing 014 trigger', minimalDump + ddl + receipt014 + 'DROP TRIGGER activity_web_media_update;', null, /activity-014-structure/],
    ['missing definer', minimalDump + ddl.replaceAll('CREATE TRIGGER', "CREATE DEFINER='missing_fixture'@'localhost' TRIGGER")
      + receipt014, null, /activity-014-mysql-error 1449/],
    ['definer lacks TRIGGER', minimalDump + "CREATE USER 'restricted_fixture'@'localhost';"
      + "GRANT SELECT, UPDATE ON drill.photos TO 'restricted_fixture'@'localhost';"
      + ddl.replaceAll('CREATE TRIGGER', "CREATE DEFINER='restricted_fixture'@'localhost' TRIGGER")
      + receipt014, null, /activity-014-mysql-error 1142/],
  ];
  for (const [name, dump, success, failure, mutation] of cases) {
    await t.test(name, () => {
      const dir = mkdtempSync('/tmp/mamage-restore-test-');
      try {
        mkdirSync(join(dir, 'drill'));
        mkdirSync(join(dir, 'work/check'), { recursive: true });
        writeFileSync(join(dir, 'work/check/database.sql.gz'), gzipSync(dump));
        let script = restoreContainer({ image: 'fixture' }).command.at(-1)
          .replaceAll('/tmp/check', dir + '/check').replaceAll('/tmp/import-error', dir + '/import-error')
          .replaceAll('/drill/data', dir + '/drill/data').replaceAll('/work/check', dir + '/work/check');
        if (mutation) script = script.replace('    echo checks\n', '    "\${cli[@]}" drill -e "' + mutation + '"\n    echo checks\n');
        const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
          cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TZ: 'UTC' },
          encoding: 'utf8', timeout: 12000,
        });
        assert.ifError(result.error);
        if (success) {
          assert.equal(result.status, 0, result.stdout + result.stderr);
          assert.match(result.stdout, success);
          assert.match(result.stdout, /\n[69]\n0\n0\n0\n0\n[123]\n$/, 'Synthetic rows must not affect restored counts');
        } else {
          assert.equal(result.status, 1, result.stdout + result.stderr);
          assert.match(result.stdout, failure);
          if (mutation) assert.match(result.stdout.trim().split('\n').at(-1), /video-015-content/);
          assert.doesNotMatch(result.stdout, /restore-result/);
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    });
  }
});
