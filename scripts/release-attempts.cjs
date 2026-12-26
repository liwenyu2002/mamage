const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bytes } = require('./release-capacity.cjs');

const configId = /^sha256:[a-f0-9]{64}$/;
const kinds = ['api', 'api-base', 'web'];
const postBuildEvidence = ['import-started.json', 'images.json', 'protected-before.json', 'database-before.sql.gz', 'traffic-recovery.json'];

function owned(file, directory = false) {
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  return stat?.uid === process.getuid() && !(stat.mode & 0o077) &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 1024 ** 2);
}

function marker(file) {
  if (!owned(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

const present = file => Boolean(fs.lstatSync(file, {throwIfNoEntry:false}));
const imageRef = (kind, tag) => kind === 'api-base' ? 'mamage-api:' + tag + '-base' : 'mamage-' + kind + ':' + tag;

function buildOutput(run, kind, sha, tag) {
  const ref = imageRef(kind, tag);
  const {Id, Size, Config} = JSON.parse(run('docker','image','inspect','--format','{{json .}}',ref));
  assert.match(Id, configId, 'Invalid build output config ID: ' + ref);
  assert.equal(Config?.Labels?.['org.opencontainers.image.revision'], sha, 'Build output revision mismatch: ' + ref);
  return {ref, id:Id, size:bytes(Size,'image size')};
}

function recordImportStart(archive, sha, tag) {
  // Durable one-way marker before starting any command that can import layers.
  // An incomplete marker also disqualifies this attempt from the pre-import list.
  const fd = fs.openSync(path.join(archive,'import-started.json'),'wx',0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({sha, tag}));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const dir = fs.openSync(archive,'r');
  try { fs.fsyncSync(dir); }
  finally { fs.closeSync(dir); }
}

function releaseArchives(root, revision) {
  const releases = path.join(root, 'releases');
  assert.equal(fs.realpathSync(releases), releases);
  const result = [];
  for (const item of fs.readdirSync(releases, {withFileTypes:true})) {
    if (!item.isDirectory() || !/^[a-f0-9]{40}-\d{13}$/.test(item.name)) continue;
    const sha = item.name.slice(0,40);
    if (revision && sha !== revision) continue;
    const archive = path.join(releases,item.name);
    if (owned(archive,true)) result.push({archive,sha});
  }
  return result.sort((a,b) => a.archive.localeCompare(b.archive));
}

function readFailures(archives) {
  const result = [];
  for (const {archive,sha} of archives) {
    if (present(path.join(archive,'receipt.json'))) continue;
    // A killed process or full disk may leave measured outputs without the catch handler's record.
    const attention = path.join(archive,'attention.json');
    if (!present(attention) && !present(path.join(archive,'build-attempt.json')) &&
        !kinds.some(kind => present(path.join(archive,'build-output-' + kind + '.json')))) continue;
    const interrupted = !marker(attention);
    const attempt = marker(path.join(archive,'build-attempt.json'));
    const tag = marker(path.join(archive,'candidate-tag.json'))?.tag;
    const valid = attempt?.sha === sha && attempt.tag === tag &&
      /^release-[a-f0-9]{12}-\d{13}-[a-f0-9]{16}$/.test(tag) && tag.startsWith('release-' + sha.slice(0,12) + '-') &&
      ['build','import'].includes(attempt.phase);
    const outputs = {};
    if (valid) for (const kind of kinds) {
      const row = marker(path.join(archive,'build-output-' + kind + '.json'));
      if (row?.ref === imageRef(kind,tag) && configId.test(row.id) && Number.isSafeInteger(row.size) && row.size > 0) outputs[kind] = row;
    }
    const budget = marker(path.join(archive,'build-budget.json'));
    result.push({archive, sha, interrupted, phase:valid ? attempt.phase : 'unknown', tag:valid ? tag : null,
      mode:budget?.mode, apiBaseId:budget?.apiBaseId, webBaseId:budget?.webBaseId,
      kept:present(path.join(archive,'.keep')), outputs});
  }
  return result;
}

function failedAttempts(root, revision) {
  return readFailures(releaseArchives(root,revision));
}

const stagePattern = /^[a-f0-9]{40}-\d{13}-[a-f0-9]{16}$/;

function stagedSource(home, attempt) {
  const record = marker(path.join(attempt.archive,'source-stage.json'));
  if (typeof record?.stageId !== 'string' || !stagePattern.test(record.stageId) ||
      !record.stageId.startsWith(attempt.sha + '-')) return null;
  const parent = path.join(home,'mamage-releases',record.stageId);
  const source = path.join(parent,'source');
  const id = path.join(parent,'.source-stage');
  if (record.path !== source || !owned(parent,true) || !owned(source,true) ||
      fs.realpathSync(source) !== source || !owned(id) || fs.readFileSync(id,'utf8') !== record.stageId ||
      [parent, source].some(dir => present(path.join(dir,'.keep')))) return null;
  return source;
}

// Retries can share a checkout. Resolve all holds before nominating the first
// owner, including successful archives which are absent from the failure list.
function protectedSources(home, archives, candidates, current) {
  const protectedPaths = new Set();
  const protectStage = id => {
    if (typeof id === 'string' && stagePattern.test(id)) protectedPaths.add(path.join(home,'mamage-releases',id,'source'));
  };
  protectStage(current?.stageId);
  for (const {archive} of archives) {
    if (candidates.has(archive)) continue;
    const record = marker(path.join(archive,'source-stage.json'));
    protectStage(record?.stageId);
    if (typeof record?.path === 'string') protectedPaths.add(path.normalize(record.path));
    protectStage(marker(path.join(archive,'receipt.json'))?.stageId);
  }
  return protectedPaths;
}

function failedBuildPlan(root, home, run) {
  const archives = releaseArchives(root);
  const pointer = path.join(root,'current-kubernetes-release.json');
  const current = present(pointer) ? marker(pointer) : null;
  if (present(pointer)) assert.ok(current && typeof current.archive === 'string', 'Cannot verify the current release pointer');
  const report = { readOnly:true, potential:[], manualReview:[] };
  const candidates = new Map();
  for (const attempt of readFailures(archives)) {
    const {archive, kept, interrupted, phase} = attempt;
    let reason;
    if (kept || archive === current?.archive) reason = 'protected';
    else if (interrupted) reason = 'interrupted build';
    else if (phase === 'unknown') reason = 'missing build evidence';
    else if (phase !== 'build' || postBuildEvidence.some(file => present(path.join(archive,file)))) reason = 'possibly imported';
    if (reason) report.manualReview.push({archive, reason});
    else candidates.set(archive,attempt);
  }
  if (!candidates.size) return report;
  const inventory = new Map(run('docker','image','ls','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}')
    .trim().split('\n').filter(Boolean).map(line => line.split(/\s+/)));
  const containers = run('docker','ps','-aq','--no-trunc').trim().split(/\s+/).filter(Boolean);
  for (const id of containers) assert.match(id, /^[a-f0-9]{64}$/, 'Invalid Docker container ID');
  const inUse = new Set(containers.length ? run('docker','container','inspect','--format','{{.Image}}',...containers).trim().split(/\s+/) : []);
  const imported = new Set(run('k3s','ctr','images','list').trim().split('\n').slice(1)
    .map(line => line.trim().split(/\s+/)[0].split('/').at(-1)));
  for (const attempt of candidates.values()) {
    if (kinds.some(kind => imported.has(imageRef(kind,attempt.tag)))) {
      report.manualReview.push({archive:attempt.archive, reason:'found in containerd'});
      candidates.delete(attempt.archive);
    }
  }
  const protectedPaths = protectedSources(home,archives,candidates,current);
  const counted = new Set();
  for (const attempt of candidates.values()) {
    const staged = stagedSource(home,attempt);
    const source = protectedPaths.has(staged) || counted.has(staged) ? null : staged;
    if (source) counted.add(source);
    const tags = [];
    for (const [kind, expected] of Object.entries(attempt.outputs)) {
      if (inventory.get(expected.ref) !== expected.id || inUse.has(expected.id) ||
          [...inventory].some(([ref,id]) => ref !== expected.ref && id === expected.id)) continue;
      let actual;
      try { actual = buildOutput(run, kind, attempt.sha, attempt.tag); }
      catch { continue; }
      if (actual.id === expected.id && actual.size === expected.size) tags.push(actual);
    }
    if (source || tags.length) {
      const sourceBytes = source ? bytes(run('du','-s','-B1','--',source).trim().split(/\s+/)[0], 'staged source allocation') : 0;
      report.potential.push({archive:attempt.archive, source, sourceBytes, tags});
    }
    else report.manualReview.push({archive:attempt.archive, reason:protectedPaths.has(staged) ? 'protected source' :
      staged ? 'source already counted' : 'no artifact identity matched'});
  }
  return report;
}

module.exports = { buildOutput, recordImportStart, failedAttempts, failedBuildPlan };
