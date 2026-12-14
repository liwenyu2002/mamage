// Runs on the school host. Read the last verified bundle inside the backup workload.
// No key, runtime config or SQL is copied to the host or written to the job log.
const { execFileSync } = require('node:child_process');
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
  console.log(JSON.stringify({ checked: true, createdAt: m.createdAt, bytes: r.bytes }));
}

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
    "\${cli[@]}" drill -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='drill';
      SELECT COUNT(*) FROM projects; SELECT COUNT(*) FROM photos;
      SELECT COUNT(*) FROM album_desktop_workspaces; SELECT COUNT(*) FROM face_search_grants;
      SELECT COUNT(*) FROM schema_migrations;"
  `;
  return {
    name:'restore', image:source.image, imagePullPolicy:source.imagePullPolicy,
    securityContext:source.securityContext, command:['bash','-euo','pipefail','-c',script],
    resources:{requests:{cpu:'100m',memory:'256Mi'},limits:{cpu:'1',memory:'1Gi'}},
    volumeMounts:[{name:'work',mountPath:'/work',readOnly:true},{name:'drill',mountPath:'/drill'},{name:'tmp',mountPath:'/tmp'}]
  };
}

function verify({ namespace, release }, drill = false) {
  const kubectl = (args, input) => execFileSync('sudo', ['-n', 'k3s', 'kubectl', '-n', namespace, ...args],
    { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const cron = JSON.parse(kubectl(['get', 'cronjob', release + '-mamage-backup', '-o', 'json']));
  assert.equal(cron.spec.suspend, false);
  assert.ok(!cron.status.active?.length, 'Backup is in progress');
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
  const input = JSON.stringify({ createdAt, verified, objectKey, databaseSHA256, bytes, sha256, encryption });
  worker.command = ['node', '-e', '(' + checkBundle.toString() + ')(JSON.parse(process.argv[1])).then(()=>process.exit(0),err=>{console.log("failure",String(err.code||err.name).replace(/[^A-Za-z0-9_]/g,""));process.exit(1)})', input];
  delete worker.args;
  if (drill) {
    spec.initContainers = [worker];
    spec.containers = [restoreContainer(source)];
    spec.volumes.push({name:'drill',emptyDir:{sizeLimit:'6Gi'}});
  }
  const name = release + '-backup-check-' + Date.now();
  const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name, labels: cron.spec.jobTemplate.spec.template.metadata.labels }, spec: { ...spec, activeDeadlineSeconds: 900 } };
  kubectl(['create', '-f', '-'], JSON.stringify(pod));
  try {
    for (let i = 0; i < 310; i++) {
      const phase = kubectl(['get', 'pod', name, '-o', 'jsonpath={.status.phase}']);
      if (phase === 'Failed') {
        const stages = kubectl(['logs', name, '-c', worker.name]).split('\n').filter(s => /^(database|receipt|download|extract|manifest|failure [A-Za-z0-9_]+)$/.test(s));
        if (drill) {
          const steps = kubectl(['logs', name, '-c', 'restore']).split('\n').filter(x=>['initialize','import','checks'].includes(x));
          stages.push(...steps);
        }
        throw Error('Bundle check failed at ' + stages.join(' '));
      }
      if (phase === 'Succeeded') {
        const result = JSON.parse(kubectl(['logs', name, '-c', worker.name]).split('\n').at(-1));
        assert.equal(result.checked, true);
        if (drill) {
          const counts = kubectl(['logs',name,'-c','restore']).split('\n').slice(-6).map(Number);
          assert.ok(counts.length===6 && counts.every(Number.isSafeInteger) && counts[0]>0 && counts[5]>0);
          result.restored = Object.fromEntries(['tables','projects','photos','folders','grants','migrations'].map((key,i)=>[key,counts[i]]));
        }
        return result;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
    throw Error('Bundle check timed out');
  } finally { kubectl(['delete', 'pod', name, '--timeout=90s']); }
}
module.exports = { verify };
