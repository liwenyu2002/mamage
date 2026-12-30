const assert = require('node:assert/strict');
const path = require('node:path');
const { GiB, bytes, databaseSizeSQL, imageStorage, storageBudget, assertStorageBudget } = require('./release-capacity.cjs');
const { planBuildBudget, assertBuildBudget } = require('./release-build-budget.cjs');

const stagingReserve = 64 * 1024 ** 2;

function resolveBuildBase(run, reference) {
  if (!reference) return null;
  const id = run('docker', 'image', 'inspect', reference, '--format', '{{.Id}}').trim();
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  if (reference.startsWith('sha256:')) assert.equal(id, reference);
  return id;
}

function snapshotReservation(node) {
  const result = node(`const {pool}=require('./db');
    pool.query(${JSON.stringify(databaseSizeSQL)}).then(([[row]])=>console.log(JSON.stringify(row.bytes)))
      .catch(e=>{console.error(e.code||e.name);process.exitCode=1}).finally(()=>pool.end());`);
  return Math.max(GiB, 2 * bytes(JSON.parse(result), 'current database size'));
}

function preflightBuildSpace(run, { target, archive, stage, sourceBytes, webBytes, upload, compressedWebBytes, snapshotBytes }) {
  const dockerRoot = run('docker', 'info', '--format', '{{.DockerRootDir}}').trim();
  assert.ok(path.isAbsolute(dockerRoot), 'Cannot identify Docker storage directory');
  const storage = imageStorage(run);
  const [staging] = storageBudget(run, [{directory:stage, amount:0, label:'Source and Web staging'}]);
  const block = bytes(run('stat', '-f', '-c', '%S', '--', stage).trim(), 'staging allocation block size');
  assert.ok(block > 0, 'Invalid staging allocation block size');
  const stagingPeak = bytes(upload.payload + 2 * block * upload.entries + stagingReserve, 'staging peak');
  const retained = stagingPeak - stagingReserve - compressedWebBytes;
  assertStorageBudget([{...staging, need:stagingPeak}]);

  // GNU stat and df return one row per explicit operand. Keep repeated paths
  // in reservation order so storageBudget still checks every measurement.
  const directories = [dockerRoot, ...storage.content, ...storage.snapshots, archive];
  assert.ok(directories.every(path.isAbsolute), 'Cannot identify storage path');
  const probes = new Map();
  // No checkout is staged yet. Supply the candidate byte estimates in place of du.
  const budget = planBuildBudget((bin, ...args) => {
    if (bin === 'du') return String(args.at(-1) === 'api' ? sourceBytes : webBytes);
    if (bin !== 'stat' && bin !== 'df') return run(bin, ...args);
    const directory = args.pop();
    if (!probes.has(bin)) {
      const rows = run(bin, ...args, ...directories).trimEnd().split('\n');
      if (bin === 'df') rows.shift(); // Column heading
      assert.equal(rows.length, directories.length, 'Unexpected ' + bin + ' row count');
      probes.set(bin, rows);
    }
    const rows = probes.get(bin);
    assert.equal(directory, directories[directories.length - rows.length], 'Unexpected storage probe order');
    return rows.shift();
  }, {
    dockerRoot, storage, archive, sources:{api:'api', web:'web'}, snapshotBytes,
    apiBase:resolveBuildBase(run, target.base), webBase:resolveBuildBase(run, target.webBase),
    compatibility:target.compatibility,
  });
  for (const device of budget.devices) {
    if (device.device === staging.device) {
      device.free = Math.min(device.free, staging.free);
      device.need = bytes(device.need + retained, 'build peak including staged source and Web');
      device.labels.push('staged source and Web (' + stage + ')');
    }
  }
  assertBuildBudget(budget);
  return {...budget, staging:{device:staging.device, free:staging.free, peak:stagingPeak, retained}};
}

module.exports = { stagingReserve, resolveBuildBase, snapshotReservation, preflightBuildSpace };
