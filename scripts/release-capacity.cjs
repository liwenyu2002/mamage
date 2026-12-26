const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const databaseSizeSQL = 'SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH),0) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()';

function bytes(value, label) {
  const size = Number(value);
  assert.ok(/^\d+$/.test(String(value)) && Number.isSafeInteger(size), 'Cannot measure ' + label);
  return size;
}

function requireSpace(free, need, label) {
  assert.ok(free >= need, `${label}: need ${need} bytes, have ${free}; consult the deployment guide before retrying`);
}

function filesystem(run, directory) {
  assert.ok(path.isAbsolute(directory), 'Cannot identify storage path');
  return {
    device: run('stat', '-Lc', '%d', '--', directory).trim(),
    free: bytes(run('df', '-B1', '--output=avail', '--', directory).trim().split('\n').at(-1)?.trim(), directory)
  };
}

function imageStorage(run) {
  const info = JSON.parse(run('k3s', 'crictl', 'imagefsinfo'));
  const status = info.status ?? info;
  const paths = (status.imageFilesystems ?? status.image_filesystems)?.map(entry => (entry.fsId ?? entry.fs_id)?.mountpoint);
  assert.ok(paths?.length && paths.every(dir => typeof dir === 'string' && path.isAbsolute(dir)),
    'Cannot locate K3s image storage from CRI');
  // Containerd reports its snapshotter filesystem. Its content store can be
  // separately mounted, even though both are below the same containerd root.
  const content = paths.map(dir => /^io\.containerd\.snapshotter\.v1\./.test(path.basename(dir))
    ? path.join(path.dirname(dir), 'io.containerd.content.v1.content') : dir);
  return { snapshots: [...new Set(paths)], content: [...new Set(content)] };
}

function storageBudget(run, reservations) {
  const budgets = new Map();
  for (const {directory, amount, label} of reservations) {
    const {device, free} = filesystem(run, directory);
    assert.match(device, /^\d+$/, 'Cannot identify storage device: ' + directory);
    const budget = budgets.get(device) ?? {device, free, need:GiB, labels:[]};
    budget.free = Math.min(free, budget.free);
    budget.need += bytes(amount, label);
    assert.ok(Number.isSafeInteger(budget.need), 'Storage budget overflow');
    budget.labels.push(label + ' (' + directory + ')');
    budgets.set(device, budget);
  }
  return [...budgets.values()];
}

function assertStorageBudget(budgets) {
  for (const {free,need,labels} of budgets) requireSpace(free, need, labels.join(' + '));
}

function importReservations(storage, archive, imageBytes, snapshotBytes) {
  // Assume a complete content copy and an unpacked copy on each possible store.
  return [
    ...storage.content.map(directory => ({directory, amount:imageBytes, label:'K3s image content'})),
    ...storage.snapshots.map(directory => ({directory, amount:imageBytes, label:'K3s unpacked layers'})),
    {directory:archive, amount:snapshotBytes, label:'release archive'},
  ];
}

function checkImageImport(run, storage, archive, tag, snapshotBytes) {
  const total = ['api', 'web'].reduce((sum, component) => sum + bytes(
    run('docker', 'image', 'inspect', '--format', '{{.Size}}', 'mamage-' + component + ':' + tag).trim(),
    component + ' image size'), 0);
  assertStorageBudget(storageBudget(run, importReservations(storage, archive, total, snapshotBytes)));
}

function checkWebAssets(kube, deployment, directory, guards) {
  assert.ok(Number.isSafeInteger(guards) && guards > 0, 'Cannot determine Web asset copy concurrency');
  const mount = '/var/cache/mamage-assets';
  const exec = (...args) => kube('exec', 'deployment/' + deployment, '-c', 'web', '--', ...args);
  const assetNames = new Set(exec('ls', '-1', mount).split('\n'));
  const sizes = fs.readdirSync(directory, {withFileTypes:true})
    .filter(file => file.isFile() && file.name.startsWith('bundle.') && !assetNames.has(file.name))
    .map(file => Math.ceil(fs.statSync(path.join(directory, file.name)).size / 4096) * 4096);
  const result = exec('df', '-Pk', mount).trim().split('\n').at(-1).trim().split(/\s+/);
  const free = bytes(result[3], 'Web assets PVC free KiB') * 1024;
  const parallelCopies = Math.max(0, guards - 1);
  const need = sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, ...sizes) * parallelCopies;
  requireSpace(free, need && need + 16 * MiB, 'Web assets PVC ' + mount);
}

function checkRestoreCapacity(run, kube, release, now = Date.now()) {
  const get = (...args) => JSON.parse(kube('get', ...args, '-o', 'json'));
  const name = release + '-mamage';
  const cron = get('cronjob', name + '-backup');
  assert.equal(cron.spec.suspend, false, 'Backup CronJob is suspended');
  assert.ok(!cron.status?.active?.length, 'Backup is in progress');
  const spec = cron.spec.jobTemplate.spec.template.spec;
  const work = spec.volumes.find(v => v.name === 'work')?.emptyDir;
  assert.ok(work && !work.medium && /^[1-9]\d*Gi$/.test(work.sizeLimit), 'Cannot determine disk-backed backup work limit');
  const workLimit = bytes(work.sizeLimit.slice(0,-2), 'backup work GiB') * GiB;
  const nodes = get('nodes').items.filter(node => !node.spec.unschedulable &&
    (!spec.nodeName || spec.nodeName === node.metadata.name) &&
    Object.entries(spec.nodeSelector || {}).every(([key,value]) => node.metadata.labels?.[key] === value));
  assert.equal(nodes.length, 1, 'Restore capacity requires a single identifiable scheduling node');
  const [node] = nodes;
  assert.ok(node.status.conditions.some(c => c.type === 'Ready' && c.status === 'True') &&
    node.status.conditions.some(c => c.type === 'DiskPressure' && c.status === 'False'), 'Restore node has disk pressure or is unready');
  const pods = get('pods', '-l', 'app.kubernetes.io/instance=' + release + ',app.kubernetes.io/component=api');
  const pod = pods.items.find(p => p.spec.nodeName === node.metadata.name && !p.metadata.deletionTimestamp &&
    p.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True'));
  const container = pod?.status.containerStatuses?.find(c => c.name === 'api')?.containerID;
  assert.match(container || '', /^containerd:\/\/[a-f0-9]{64}$/, 'Cannot identify the running API on the restore node');
  const inspection = JSON.parse(run('k3s', 'crictl', 'inspect', container.slice('containerd://'.length)));
  const tmp = inspection.status?.mounts?.find(m => m.containerPath === '/tmp')?.hostPath;
  const suffix = '/pods/' + pod.metadata.uid + '/volumes/kubernetes.io~empty-dir/tmp';
  assert.ok(tmp?.endsWith(suffix), 'Cannot locate the node kubelet emptyDir filesystem');
  const query = `const {pool}=require('./db'); (async()=>{
    const [[db]]=await pool.query(${JSON.stringify(databaseSizeSQL)});
    const [[row]]=await pool.query("SELECT payload FROM runtime_state WHERE namespace='operations' AND state_key='backup:latest'");
    const r=typeof row?.payload==='string'?JSON.parse(row.payload):row?.payload;
    console.log(JSON.stringify({database:db.bytes, backup:r?.bytes, at:r?.createdAt, verified:r?.verified}));
  })().catch(e=>{console.error(e.code||e.name);process.exitCode=1}).finally(()=>pool.end());`;
  const metadata = JSON.parse(kube('exec', pod.metadata.name, '-c', 'api', '--', 'node', '-e', query).trim().split('\n').at(-1));
  const age = now - Date.parse(metadata.at);
  assert.ok(metadata.verified === true && age >= 0 && age < 36 * 3600000, 'A recent verified offsite backup is required');
  const backup = bytes(metadata.backup, 'offsite backup size');
  assert.ok(backup > 0, 'Offsite backup is empty');
  // Extraction coexists with the encrypted download and decrypted tar.
  const extractPeak = 3 * backup + 64 * MiB;
  const database = bytes(metadata.database, 'current database size');
  // Restored InnoDB size is an estimate, since the receipt has no restored-size measurement.
  const restore = database + Math.max(Math.ceil(database / 4), 512 * MiB);
  requireSpace(workLimit, extractPeak, 'Backup work emptyDir limit');
  requireSpace(6 * GiB, restore, 'MySQL drill emptyDir limit');
  const peak = Math.max(extractPeak, backup + restore) + 64 * MiB + GiB;
  requireSpace(filesystem(run, tmp).free, peak, 'Kubelet emptyDir filesystem ' + tmp);
}

module.exports = { GiB, bytes, databaseSizeSQL, imageStorage, checkImageImport, checkWebAssets, checkRestoreCapacity, storageBudget, assertStorageBudget, importReservations };
