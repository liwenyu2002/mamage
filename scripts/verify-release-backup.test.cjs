const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { verify, restoreContainer } = require('./verify-release-backup.cjs');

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

const restoreLog = activity => ['restore-result\t9.6.0\t' + activity, 6, 1, 2, 0, 0, 1].join('\n');

test('restore reports the exact backup digest, runtime version and separate 014 result', () => {
  for (const activity of ['verified', 'not-installed']) {
    const mocked = cluster({ restoreLog: restoreLog(activity) });
    const result = verify(target, true, mocked.options);
    assert.equal(result.restoredDatabaseSHA256, digest);
    assert.equal(result.restored.activity014, activity);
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
const ddl = readFileSync(join(__dirname, '../apps/server/scripts/migrations', filename014), 'utf8');
const receipt014 = `INSERT INTO schema_migrations VALUES ('${filename014}');`;
const mysqlAvailable = spawnSync('mysqld', ['--no-defaults', '--version'], { stdio: 'ignore' }).status === 0;

test('socket-only MySQL restore exercises legacy, real 014, missing and unprivileged definers', {
  timeout: 60000, skip: mysqlAvailable ? false : 'Local mysqld is required for the isolated restore probe',
}, async t => {
  const cases = [
    ['legacy fixture', minimalDump, /restore-result\t[^\t]+\tnot-installed/],
    ['complete 014', minimalDump + ddl + receipt014, /restore-result\t[^\t]+\tverified/],
    ['missing 014 trigger', minimalDump + ddl + receipt014 + 'DROP TRIGGER activity_web_media_update;', null, /activity-014-structure/],
    ['missing definer', minimalDump + ddl.replaceAll('CREATE TRIGGER', "CREATE DEFINER='missing_fixture'@'localhost' TRIGGER")
      + receipt014, null, /activity-014-mysql-error 1449/],
    ['definer lacks TRIGGER', minimalDump + "CREATE USER 'restricted_fixture'@'localhost';"
      + "GRANT SELECT, UPDATE ON drill.photos TO 'restricted_fixture'@'localhost';"
      + ddl.replaceAll('CREATE TRIGGER', "CREATE DEFINER='restricted_fixture'@'localhost' TRIGGER")
      + receipt014, null, /activity-014-mysql-error 1142/],
  ];
  for (const [name, dump, success, failure] of cases) {
    await t.test(name, () => {
      const dir = mkdtempSync('/tmp/mamage-restore-test-');
      try {
        mkdirSync(join(dir, 'drill'));
        mkdirSync(join(dir, 'work/check'), { recursive: true });
        writeFileSync(join(dir, 'work/check/database.sql.gz'), gzipSync(dump));
        const script = restoreContainer({ image: 'fixture' }).command.at(-1)
          .replaceAll('/tmp/check', dir + '/check').replaceAll('/tmp/import-error', dir + '/import-error')
          .replaceAll('/drill/data', dir + '/drill/data').replaceAll('/work/check', dir + '/work/check');
        const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
          cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TZ: 'UTC' },
          encoding: 'utf8', timeout: 12000,
        });
        assert.ifError(result.error);
        if (success) {
          assert.equal(result.status, 0, result.stdout + result.stderr);
          assert.match(result.stdout, success);
          assert.match(result.stdout, /\n6\n0\n0\n0\n0\n[12]\n$/, 'Synthetic rows must not affect restored counts');
        } else {
          assert.equal(result.status, 1, result.stdout + result.stderr);
          assert.match(result.stdout, failure);
          assert.doesNotMatch(result.stdout, /restore-result/);
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    });
  }
});
