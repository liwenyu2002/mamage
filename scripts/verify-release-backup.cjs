// Runs on the school host. Read the last verified bundle inside the backup workload.
// No key, runtime config or SQL is copied to the host or written to the job log.
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { videoPublicationsState } = require('../apps/server/scripts/video-publications-schema.cjs');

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
function restoreContainer(source, { snapshotStdin = false } = {}) {
  const importDump = snapshotStdin ? `
    mkfifo /tmp/snapshot-hash
    sha256sum </tmp/snapshot-hash >/tmp/snapshot-digest &
    hasher=$!
    tee /tmp/snapshot-hash | gzip -dc | capture_publications | "\${cli[@]}" --binary-mode --local-infile=0 drill >/dev/null 2>/tmp/import-error
    wait "$hasher"
    read -r importedDigest _ </tmp/snapshot-digest
    printf 'snapshot-sha256\\t%s\\n' "$importedDigest"`
    : 'gzip -dc /work/check/database.sql.gz | capture_publications | "${cli[@]}" --binary-mode --local-infile=0 drill >/dev/null 2>/tmp/import-error';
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
    # MySQL interprets both copies of each mysqldump INSERT, including SQL string
    # escapes and extended tuples. The copy is independent of restored/live rows.
    capture_publications() {
      LC_ALL=C sed -E '
        /^LOCK TABLES \`?video_publications\`?[[:space:]]+WRITE;$/d
        /^INSERT INTO \`?video_publications\`?[[:space:]]/ {
          h
          i\\
CREATE TABLE IF NOT EXISTS mamage_restore_expected_015 LIKE video_publications;
          s/^INSERT INTO \`?video_publications\`?/INSERT INTO mamage_restore_expected_015/
          p
          g
        }'
    }
    echo import
    ${importDump}
    echo checks
    if ! counts=$("\${cli[@]}" drill -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='drill'
      AND table_name<>'mamage_restore_expected_015';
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
    echo video-015-structure
    if ! publications=$("\${cli[@]}" drill -e "${videoPublicationsState}" 2>/tmp/check-error); then exit 1; fi
    case "$publications" in
      not-installed)
        [[ $("\${cli[@]}" drill -e "SELECT COUNT(*) FROM information_schema.tables
          WHERE table_schema='drill' AND table_name='mamage_restore_expected_015'" 2>/tmp/check-error) == 0 ]] || exit 1
        ;;
      verified)
        echo video-015-content
        "\${cli[@]}" drill -e 'CREATE TABLE IF NOT EXISTS mamage_restore_expected_015 LIKE video_publications' 2>/tmp/check-error || exit 1
        publication_summary() {
          "\${cli[@]}" drill -e "SELECT COUNT(*), COUNT(CASE WHEN render_job_id=0 THEN 1 END),
            COUNT(CASE WHEN render_job_id<>0 THEN 1 END) FROM $1" 2>/tmp/check-error
        }
        publication_digest() {
          "\${cli[@]}" drill -e "SELECT SHA2(CONCAT_WS(':',project_id,render_job_id,HEX(platform),revision,
            SHA2(CAST(draft_json AS BINARY),256),CAST(updated_at AS CHAR)),256)
            FROM $1 ORDER BY project_id,render_job_id,platform" 2>/tmp/check-error | sha256sum
        }
        expected_summary=$(publication_summary mamage_restore_expected_015) || exit 1
        actual_summary=$(publication_summary video_publications) || exit 1
        expected_digest=$(publication_digest mamage_restore_expected_015) || exit 1
        actual_digest=$(publication_digest video_publications) || exit 1
        [[ "$expected_summary" == "$actual_summary" && "$expected_digest" == "$actual_digest" ]] || exit 1
        echo video-015-orphans
        [[ $("\${cli[@]}" drill -e "SELECT COUNT(*) FROM video_publications d
          LEFT JOIN video_projects p ON p.id=d.project_id WHERE p.id IS NULL" 2>/tmp/check-error) == 0 ]] || exit 1
        IFS=$'\\t' read -r rows drafts snapshots <<< "$actual_summary" || exit 1
        if [[ "$snapshots" != 0 ]]; then
          [[ $("\${cli[@]}" drill -e "SELECT COUNT(*) FROM video_publications d
            LEFT JOIN video_render_jobs j ON j.id=d.render_job_id AND j.project_id=d.project_id
            WHERE d.render_job_id<>0 AND j.id IS NULL" 2>/tmp/check-error) == 0 ]] || exit 1
        fi
        "\${cli[@]}" drill -e 'DROP TABLE mamage_restore_expected_015' 2>/tmp/check-error || exit 1
        printf 'video-015-data\\t%s\\t%s\\t%s\\t%s\\n' "$rows" "$drafts" "$snapshots" "\${actual_digest%% *}"
        ;;
      *) exit 1 ;;
    esac
    printf 'restore-result\t%s\t%s\t%s\n' "$("\${cli[@]}" -e 'SELECT VERSION()')" "$activity" "$publications"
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
  const lines = log.split('\n');
  const [marker, ...counts] = lines.slice(-7);
  const match = /^restore-result\t(\d+\.\d+\.\d+[^\s]*)\t(verified|not-installed)\t(verified|not-installed)$/.exec(marker);
  const values = counts.map(Number);
  assert.ok(match && counts.length === 6 && counts.every(value => /^\d+$/.test(value))
    && values.every(Number.isSafeInteger) && values[0]>0 && values[5]>0, 'Incomplete database restore verification');
  const data = lines.filter(line => line.startsWith('video-015-data\t'));
  let videoPublicationsData;
  if (match[3] === 'verified') {
    const recorded = /^video-015-data\t(\d+)\t(\d+)\t(\d+)\t([a-f0-9]{64})$/.exec(data[0] || '');
    assert.ok(data.length === 1 && recorded, 'Missing 015 content verification');
    const [rows,drafts,snapshots] = recorded.slice(1,4).map(Number);
    assert.ok([rows,drafts,snapshots].every(Number.isSafeInteger) && rows === drafts + snapshots,
      'Invalid 015 content counts');
    videoPublicationsData = {rows,drafts,snapshots,sha256:recorded[4]};
  } else assert.equal(data.length,0,'Unexpected 015 content verification');
  return {
    ...Object.fromEntries(['tables','projects','photos','folders','grants','migrations'].map((key,i)=>[key,values[i]])),
    mysqlVersion: match[1], activity014: match[2], videoPublications015: match[3],
    ...(videoPublicationsData ? {videoPublicationsData} : {}),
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
          const steps = logs('restore').filter(s => /^(initialize|import|checks|activity-014-structure|activity-014-write|activity-014-mysql-error [0-9]+|video-015-(?:structure|content|orphans))$/.test(s));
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
const sha256 = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const releaseName = /^[a-z][a-z0-9-]{0,45}$/;

function privateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)
    && fs.realpathSync(directory) === directory, 'Expected a private owned drill directory');
}

function privateFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    assert.ok(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && !(stat.mode & 0o077)
      && stat.size > 0, 'Expected a private owned snapshot file');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readCapture(directory, attempt, expected) {
  const fd = privateFile(path.join(directory, 'snapshot.json'));
  try {
    assert.ok(fs.fstatSync(fd).size <= 16384, 'Snapshot receipt is too large');
    let receipt;
    try { receipt = JSON.parse(fs.readFileSync(fd,'utf8')); }
    catch { throw Error('Invalid snapshot receipt'); }
    assert.ok(receipt && typeof receipt === 'object' && !Array.isArray(receipt), 'Invalid snapshot receipt');
    const { attempt: capturedAttempt, databaseSHA256, bytes, baseline, candidate, namespace, release,
      deploymentUid, databaseUuid, fencedAt, capturedAt } = receipt;
    assert.ok(capturedAttempt === attempt && databaseSHA256 === expected && Number.isSafeInteger(bytes) && bytes > 0,
      'Snapshot receipt does not match the selected attempt and digest');
    assert.ok([baseline,candidate].every(value => typeof value === 'string' && commit.test(value))
      && [namespace,release].every(value => typeof value === 'string' && releaseName.test(value))
      && [deploymentUid,databaseUuid].every(value => typeof value === 'string' && uuid.test(value)),
    'Invalid snapshot source identity');
    const fence = Date.parse(fencedAt), capture = Date.parse(capturedAt);
    assert.ok(Number.isFinite(fence) && fence <= capture && capture <= Date.now(), 'Invalid fence or capture time');
    return { attempt, databaseSHA256, bytes, baseline, candidate, namespace, release, deploymentUid, databaseUuid,
      fencedAt: new Date(fence).toISOString(), capturedAt: new Date(capture).toISOString() };
  } finally { fs.closeSync(fd); }
}

const fileIdentity = ({dev,ino,size,mtimeMs,ctimeMs}) => ({dev,ino,size,mtimeMs,ctimeMs});

function digestFile(fd, size) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  let position = 0;
  while (position < size) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length,size-position), position);
    if (!count) throw Error('Snapshot was truncated during hashing');
    hash.update(buffer.subarray(0,count));
    position += count;
  }
  return hash.digest('hex');
}

function verifySnapshot({ attempt, expected, image, socket }, { home = os.homedir(), execute = execFileSync } = {}) {
  assert.match(attempt || '', /^[a-z0-9][a-z0-9-]{0,79}$/, 'Use an explicit maintenance attempt ID');
  assert.match(expected || '', sha256, 'Use the expected compressed snapshot SHA-256');
  assert.match(image || '', /^sha256:[a-f0-9]{64}$/, 'Use a preloaded MySQL image config ID');
  assert.ok(typeof socket === 'string' && path.isAbsolute(socket) && !socket.startsWith('//')
    && fs.statSync(socket).isSocket(), 'Use a trusted local Docker Unix socket');
  const root = path.join(fs.realpathSync(home), 'mamage-deploy');
  const maintenance = path.join(root,'maintenance');
  const directory = path.join(maintenance,attempt);
  [root,maintenance,directory].forEach(privateDirectory);
  const lock = path.join(root,'kubernetes-release.lock');
  const lockFd = fs.openSync(lock,'wx',0o600);
  try {
    fs.writeFileSync(lockFd, JSON.stringify({pid:process.pid,snapshotRestore:attempt}));
    const capture = readCapture(directory,attempt,expected);
    const fd = privateFile(path.join(directory,'database-before.sql.gz'));
    try {
      const identity = fileIdentity(fs.fstatSync(fd));
      assert.equal(identity.size,capture.bytes,'Snapshot size differs from the capture receipt');
      if (digestFile(fd,identity.size) !== expected) throw Error('Snapshot digest differs from the capture receipt');
      assert.deepEqual(fileIdentity(fs.fstatSync(fd)),identity,'Snapshot changed during hashing');
      const config = fs.mkdtempSync(path.join(os.tmpdir(),'mamage-restore-cli-'));
      try {
        const run = (args, stdio = ['ignore','pipe','pipe'], timeout = 30000) => execute('docker',
          ['--config',config,'--host','unix://' + socket,...args],
          {stdio,encoding:'utf8',timeout,maxBuffer:65536,env:{PATH:process.env.PATH,HOME:config}});
        const name = 'mamage-local-restore-' + randomBytes(8).toString('hex');
        const command = restoreContainer({}, {snapshotStdin:true}).command;
        let output, failure;
        try {
          output = run(['run','--rm','--name',name,'--pull=never','--network','none','--read-only','--interactive',
            '--user','1000:1000','--cap-drop','ALL','--security-opt','no-new-privileges','--log-driver','none',
            '--tmpfs','/tmp:uid=1000,gid=1000,mode=0700,size=128m',
            '--tmpfs','/drill:uid=1000,gid=1000,mode=0700,size=6g',
            '--tmpfs','/var/lib/mysql:uid=1000,gid=1000,mode=0700,size=1m',
            '--entrypoint',command[0],image,...command.slice(1)], [fd,'pipe','pipe'], 900000);
        } catch { failure = 'Local MySQL snapshot restore failed'; }
        finally {
          try { run(['rm','--force','--volumes',name]); }
          catch (error) {
            if (!/No such container/i.test(String(error.stderr))) {
              throw Error('Cleanup failed for local restore container ' + name);
            }
          }
        }
        if (failure) throw Error(failure);
        const digestLines = output.trim().split('\n').filter(line => line.startsWith('snapshot-sha256\t'));
        if (digestLines.length !== 1 || digestLines[0] !== 'snapshot-sha256\t' + expected) {
          throw Error('Imported snapshot digest differs from the capture receipt');
        }
        assert.deepEqual(fileIdentity(fs.fstatSync(fd)),identity,'Snapshot changed during restore');
        return {source:'maintenance-snapshot',checked:true,...capture,image,restoredDatabaseSHA256:expected,
          restored:restoreResult(output.trim()),verifiedAt:new Date().toISOString()};
      } finally { fs.rmSync(config,{recursive:true,force:true}); }
    } finally { fs.closeSync(fd); }
  } finally {
    const held = fs.fstatSync(lockFd);
    fs.closeSync(lockFd);
    const current = fs.lstatSync(lock,{throwIfNoEntry:false});
    if (current?.ino === held.ino && current.dev === held.dev) fs.unlinkSync(lock);
  }
}

if (require.main === module) {
  try {
    const { values } = parseArgs({options:{attempt:{type:'string'},sha256:{type:'string'},image:{type:'string'},'docker-socket':{type:'string'}}});
    console.log(JSON.stringify(verifySnapshot({attempt:values.attempt,expected:values.sha256,image:values.image,socket:values['docker-socket']})));
  } catch (error) {
    // Filesystem errors can contain private paths and subprocess errors can contain SQL.
    console.error(error.code ? 'Local snapshot restore stopped: ' + error.code : error.message);
    process.exitCode = 1;
  }
}
module.exports = { verify, restoreContainer, verifySnapshot };
