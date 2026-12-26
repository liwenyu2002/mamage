// Runs on the school host. Read the last verified bundle inside the backup workload.
// No key, runtime config or SQL is copied to the host or written to the job log.
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');

async function checkBundle(r) {
  const fs = require('node:fs');
  const { pipeline } = require('node:stream/promises');
  const storage = require('./lib/cos_storage');
  const { digest, extractBundle } = require('./lib/backup_bundle');
  console.log('receipt');
  const age = Date.now() - Date.parse(r.createdAt);
  if (!r.verified || !(age >= 0 && age < 36 * 3600000) || r.encryption !== 'AES-256-GCM'
      || !r.objectKey.startsWith(process.env.MAMAGE_BACKUP_PREFIX) || !r.objectKey.endsWith('.mgb')) throw Error();
  const inputPath = '/work/check.mgb', outputDirectory = '/work/check';
  console.log('download');
  const remote = await storage.getObject(r.objectKey, { signal: AbortSignal.timeout(600000) });
  await pipeline(remote.Body, fs.createWriteStream(inputPath, { flags: 'wx', mode: 0o600 }));
  if (fs.statSync(inputPath).size !== r.bytes || await digest(inputPath) !== r.sha256) throw Error();
  console.log('extract');
  const m = await extractBundle({ inputPath, outputDirectory, key: fs.readFileSync('/run/backup-key/key', 'utf8') });
  console.log('manifest');
  if (m.database !== process.env.DB_NAME || m.createdAt !== r.createdAt || m.databaseSHA256 !== r.databaseSHA256) throw Error();
  fs.unlinkSync(inputPath);
  fs.unlinkSync(outputDirectory + '/runtime-config.json');
  console.log(JSON.stringify({ checked: true, createdAt: m.createdAt, bytes: r.bytes, databaseSHA256: m.databaseSHA256 }));
}

const activity014 = '20261226_014_activity_web_progress.sql';
const activityRestoreState = `
  SELECT CASE
    WHEN receipt = 0 AND columns014 = 0 AND versionIndex = 0 AND triggers014 = 0 THEN 'not-installed'
    WHEN receipt = 1 AND columns014 = 3 AND validColumns = 3 AND versionIndex = 2 AND validIndex = 2
      AND triggers014 = 2 AND validTriggers = 2 THEN 'installed'
    ELSE 'incomplete' END
  FROM (
    SELECT (SELECT COUNT(*) FROM schema_migrations WHERE filename='${activity014}') AS receipt,
      columns014, validColumns,
      (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='photos'
        AND INDEX_NAME='ix_photo_activity_media_version') AS versionIndex,
      (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='photos'
        AND INDEX_NAME='ix_photo_activity_media_version' AND NON_UNIQUE=1 AND INDEX_TYPE='BTREE'
        AND SUB_PART IS NULL AND IS_VISIBLE='YES' AND COLLATION='A'
        AND ((SEQ_IN_INDEX=1 AND COLUMN_NAME='project_id') OR (SEQ_IN_INDEX=2 AND COLUMN_NAME='activity_media_version'))) AS validIndex,
      (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
        AND TRIGGER_NAME IN ('activity_web_media_insert','activity_web_media_update')) AS triggers014,
      (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
        AND EVENT_OBJECT_TABLE='photos' AND ACTION_TIMING='BEFORE'
        AND ((TRIGGER_NAME='activity_web_media_insert' AND EVENT_MANIPULATION='INSERT') OR
             (TRIGGER_NAME='activity_web_media_update' AND EVENT_MANIPULATION='UPDATE'))) AS validTriggers
    FROM (
      SELECT COUNT(*) AS columns014,
        SUM(COLUMN_TYPE='bigint unsigned' AND IS_NULLABLE='NO' AND COLUMN_DEFAULT='0' AND EXTRA='') AS validColumns
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND
        ((TABLE_NAME='photos' AND COLUMN_NAME='activity_media_version') OR
         (TABLE_NAME='activity_web_polls' AND COLUMN_NAME IN ('last_visual_at','last_visual_photo')))
    ) photoColumns
  ) state`;

const activityWriteProbe = `
START TRANSACTION;
INSERT INTO photos (uuid,organization_id,url,title) VALUES (UUID(),1,'/restore-probe/original.jpg','restore probe');
SET @probe_id = LAST_INSERT_ID();
SELECT activity_media_version INTO @insert_version FROM photos WHERE id=@probe_id;
SELECT IF(@insert_version>0,1,0);
UPDATE photos SET title='restore probe metadata' WHERE id=@probe_id;
SELECT IF(activity_media_version=@insert_version,1,0) FROM photos WHERE id=@probe_id;
UPDATE photos SET url='/restore-probe/replaced.jpg' WHERE id=@probe_id;
SELECT IF(activity_media_version>@insert_version,1,0) FROM photos WHERE id=@probe_id;
ROLLBACK;`;

// Standalone, socket-only restore. The database container receives neither production
// credentials nor persistent volumes, and has no connection to a live database.
function restoreContainer(source) {
  const script = `
    umask 077
    mkdir /drill/data
    opts=(--no-defaults --datadir=/drill/data --socket=/tmp/check.sock --pid-file=/tmp/check.pid
      --log-error=/tmp/check.log --skip-networking --skip-log-bin --mysqlx=OFF --secure-file-priv=NULL
      --innodb-buffer-pool-size=128M --innodb-flush-log-at-trx-commit=2 --max-connections=8)
    echo initialize
    mysqld "\${opts[@]}" --initialize-insecure
    mysqld "\${opts[@]}" &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
    cli=(mysql --no-defaults --protocol=socket --socket=/tmp/check.sock -uroot --batch --skip-column-names)
    for i in {1..120}; do "\${cli[@]}" -e 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
    "\${cli[@]}" -e 'CREATE DATABASE drill CHARACTER SET utf8mb4'
    echo import
    gzip -dc /work/check/database.sql.gz | "\${cli[@]}" --binary-mode drill 2>/tmp/import-error
    echo checks
    if ! counts=$("\${cli[@]}" drill -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='drill';
      SELECT COUNT(*) FROM projects; SELECT COUNT(*) FROM photos;
      SELECT COUNT(*) FROM album_desktop_workspaces; SELECT COUNT(*) FROM face_search_grants;
      SELECT COUNT(*) FROM schema_migrations;" 2>/tmp/check-error); then exit 1; fi
    echo activity-014-structure
    if ! activity=$("\${cli[@]}" drill -e "${activityRestoreState}" 2>/tmp/check-error); then exit 1; fi
    case "$activity" in
      not-installed) ;;
      installed)
        echo activity-014-write
        if ! "\${cli[@]}" -e "CREATE USER 'mamage_restore_probe'@'localhost';
          GRANT SELECT, INSERT, UPDATE ON drill.photos TO 'mamage_restore_probe'@'localhost';" 2>/tmp/check-error; then exit 1; fi
        # Exercise the restored definers as-is. The disposable invoker has no trigger or admin grant.
        if ! result=$("\${cli[@]}" --user=mamage_restore_probe drill 2>/tmp/check-error <<'PROBE'
${activityWriteProbe}
PROBE
        ); then
          sed -n 's/^ERROR \\([0-9][0-9]*\\).*/activity-014-mysql-error \\1/p' /tmp/check-error
          exit 1
        fi
        [[ "$result" == $'1\n1\n1' ]] || exit 1
        activity=verified
        ;;
      *) exit 1 ;;
    esac
    printf 'restore-result\t%s\t%s\n' "$("\${cli[@]}" -e 'SELECT VERSION()')" "$activity"
    printf '%s\n' "$counts"
  `;
  return {
    name:'restore', image:source.image, imagePullPolicy:source.imagePullPolicy,
    securityContext:source.securityContext, command:['bash','-euo','pipefail','-c',script],
    resources:{requests:{cpu:'100m',memory:'256Mi'},limits:{cpu:'1',memory:'1Gi'}},
    volumeMounts:[{name:'work',mountPath:'/work',readOnly:true},{name:'drill',mountPath:'/drill'},{name:'tmp',mountPath:'/tmp'}]
  };
}

function restoreResult(log) {
  const [marker, ...counts] = log.split('\n').slice(-7);
  const match = /^restore-result\t(\d+\.\d+\.\d+[^\s]*)\t(verified|not-installed)$/.exec(marker);
  const values = counts.map(Number);
  assert.ok(match && counts.length === 6 && counts.every(value => /^\d+$/.test(value))
    && values.every(Number.isSafeInteger) && values[0]>0 && values[5]>0, 'Incomplete database restore verification');
  return {
    ...Object.fromEntries(['tables','projects','photos','folders','grants','migrations'].map((key,i)=>[key,values[i]])),
    mysqlVersion: match[1], activity014: match[2],
  };
}

function verify({ namespace, release }, drill = false, {
  kubectl = (args, input) => execFileSync('sudo',
    ['-n', 'k3s', 'kubectl', '-n', namespace, '--request-timeout=100s', ...args],
    { encoding: 'utf8', input, timeout: 110000, stdio: ['pipe', 'pipe', 'pipe'] }).trim(),
  wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000),
} = {}) {
  const cron = JSON.parse(kubectl(['get', 'cronjob', release + '-mamage-backup', '-o', 'json']));
  assert.equal(cron.spec.suspend, false);
  assert.ok(!cron.status?.active?.length, 'Backup is in progress');
  const spec = cron.spec.jobTemplate.spec.template.spec;
  assert.equal(spec.containers.length, 1);
  assert.equal(spec.containers[0].name, 'encrypt-and-store');
  assert.ok(spec.volumes.every(v => v.emptyDir || v.secret || v.configMap));
  const [source] = spec.initContainers;
  delete spec.initContainers;
  const worker = spec.containers[0];
  const query = `const {pool}=require('./db');
    pool.query("SELECT payload FROM runtime_state WHERE namespace='operations' AND state_key='backup:latest'")
      .then(([[r]])=>console.log(typeof r.payload==='string'?r.payload:JSON.stringify(r.payload))).finally(()=>pool.end())`;
  const receipt = JSON.parse(kubectl(['exec', 'deployment/' + release + '-mamage-api', '--', 'node', '-e', query]).split('\n').at(-1));
  const { createdAt, verified, objectKey, databaseSHA256, bytes, sha256, encryption } = receipt;
  assert.match(databaseSHA256, /^[a-f0-9]{64}$/);
  const input = JSON.stringify({ createdAt, verified, objectKey, databaseSHA256, bytes, sha256, encryption });
  worker.command = ['node', '-e', '(' + checkBundle.toString() + ')(JSON.parse(process.argv[1])).then(()=>process.exit(0),err=>{console.log("failure",String(err.code||err.name).replace(/[^A-Za-z0-9_]/g,""));process.exit(1)})', input];
  delete worker.args;
  if (drill) {
    spec.initContainers = [worker];
    spec.containers = [restoreContainer(source)];
    spec.volumes.push({name:'drill',emptyDir:{sizeLimit:'6Gi'}});
  }
  const name = release.slice(0, 30).replace(/-+$/, '') + '-backup-check-' + randomBytes(8).toString('hex');
  const labels = cron.spec.jobTemplate.spec.template.metadata.labels;
  const job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name, labels }, spec: {
    backoffLimit: 0, activeDeadlineSeconds: 900, ttlSecondsAfterFinished: 600,
    template: { metadata: { labels }, spec: { ...spec, restartPolicy: 'Never' } },
  } };
  let failure;
  try {
    kubectl(['create', '-f', '-'], JSON.stringify(job));
    for (let i = 0; i < 310; i++) {
      const status = JSON.parse(kubectl(['get', 'job', name, '-o', 'json'])).status;
      const done = (status?.conditions || []).find(condition => condition.status === 'True' && ['Failed','Complete'].includes(condition.type));
      if (done?.type === 'Failed') {
        const logs = container => {
          try { return kubectl(['logs', 'job/' + name, '-c', container]).split('\n'); }
          catch { return []; }
        };
        const stages = logs(worker.name).filter(s => /^(receipt|download|extract|manifest|failure [A-Za-z0-9_]+)$/.test(s));
        if (drill) {
          const steps = logs('restore').filter(s => /^(initialize|import|checks|activity-014-structure|activity-014-write|activity-014-mysql-error [0-9]+)$/.test(s));
          stages.push(...steps);
        }
        throw Error('Bundle check failed' + (stages.length ? ' at ' + stages.join(' ') : ' (' + (done.reason || 'no logs') + ')'));
      }
      if (done?.type === 'Complete') {
        const result = JSON.parse(kubectl(['logs', 'job/' + name, '-c', worker.name]).split('\n').at(-1));
        assert.ok(result.checked === true && result.databaseSHA256 === databaseSHA256, 'Bundle verification digest mismatch');
        if (drill) {
          result.restored = restoreResult(kubectl(['logs', 'job/' + name, '-c', 'restore']));
          result.restoredDatabaseSHA256 = databaseSHA256;
        }
        return result;
      }
      wait();
    }
    throw Error('Bundle check timed out');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { kubectl(['delete', 'job', name, '--ignore-not-found=true', '--cascade=foreground', '--wait=true', '--timeout=90s']); }
    catch (error) {
      const message = 'Cleanup failed for restore-check job/' + name;
      if (!failure) throw Error(message, { cause: error });
      failure.message += '. ' + message;
    }
  }
}
module.exports = { verify, restoreContainer };
