// Only verified school release receipts may nominate a dump for retirement.
// Receipts, logs, configuration, incident archives and migration backups are permanent here.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { createHash, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const components = ['api', 'web'];
const sha256 = /^sha256:[a-f0-9]{64}$/;
const dump = r => path.join(r.archive, 'database-before.sql.gz');
const tag = (r, c) => r.images[c].repository + ':' + r.images[c].tag;
const stat = file => fs.lstatSync(file, {throwIfNoEntry:false});
function safe(file) {
  const s = stat(file);
  return s?.isFile() && s.nlink === 1 && s.uid === process.getuid() && s.size > 0;
}
function read(file) {
  assert.ok(safe(file), 'Expected a private regular receipt');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
function valid(r, archive) {
  return r?.dataVerified === true && r.archive === archive && typeof r.sha === 'string'
    && /^[a-f0-9]{40}$/.test(r.sha) && path.basename(archive).startsWith(r.sha + '-')
    && Number.isFinite(Date.parse(r.at)) && r.images?.api?.tag === r.images?.web?.tag && components.every(c => {
      const image = r.images?.[c];
      const prefix = 'release-' + r.sha.slice(0,12);
      return image?.repository === 'mamage-' + c && typeof image.tag === 'string'
        && image.tag.startsWith(prefix) && /^(?:-\d{13}-[a-f0-9]{16})?$/.test(image.tag.slice(prefix.length))
        && sha256.test(image.digest);
    });
}
const hasConfigIds = r => components.every(c => sha256.test(r.images[c].dockerConfigId));

function containerdTargets(listing) {
  return new Map(listing.trim().split('\n').slice(1).map(line => {
    const [ref, mediaType, digest] = line.trim().split(/\s+/);
    return [ref, { mediaType, digest }];
  }));
}

function dockerConfig(run, ref) {
  const { Id, Os, Architecture, Variant, Config, Descriptor } = JSON.parse(run('docker','image','inspect','--format','{{json .}}',ref));
  assert.match(Id, sha256, 'Invalid Docker config ID: ' + ref);
  return { id:Id, descriptorDigest:Descriptor?.digest, os:Os, architecture:Architecture, variant:Variant,
    revision:Config?.Labels?.['org.opencontainers.image.revision'] };
}

function containerdContentDigests(run) {
  return new Set(run('k3s','ctr','content','ls','--quiet').trim().split(/\s+/));
}

function verifyContainerdConfig(run, target, config, contentDigests = () => containerdContentDigests(run)) {
  const readContent = ({digest}) => {
    assert.match(digest, sha256, 'Invalid containerd target digest');
    const content = run('k3s','ctr','content','get',digest);
    assert.equal('sha256:' + createHash('sha256').update(content).digest('hex'), digest, 'Containerd content digest mismatch');
    return JSON.parse(content);
  };
  const manifestTypes = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];
  const indexTypes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];
  let descriptor = target;
  assert.ok(descriptor, 'Missing containerd image target');
  // Docker's containerd store can identify the top-level index or manifest by its digest.
  const descriptorId = config.descriptorDigest !== undefined && config.id === config.descriptorDigest;
  if (descriptorId) {
    assert.equal(target.digest, config.descriptorDigest, 'Containerd target does not match the Docker descriptor digest');
  }
  if (indexTypes.includes(descriptor.mediaType)) {
    assert.ok(config.os && config.architecture, 'Missing Docker image platform');
    const defaultVariant = {amd64:'v1', arm64:'v8'}[config.architecture];
    const matches = readContent(descriptor).manifests.filter(({platform}) =>
      platform?.os === config.os && platform.architecture === config.architecture
      && (platform.variant || defaultVariant) === (config.variant || defaultVariant));
    assert.equal(matches.length, 1, 'Expected one containerd manifest for the Docker image platform');
    [descriptor] = matches;
  }
  assert.ok(manifestTypes.includes(descriptor.mediaType), 'Unsupported containerd image manifest type');
  const manifest = readContent(descriptor);
  if (!descriptorId) {
    assert.equal(manifest.config?.digest, config.id, 'Containerd manifest does not reference the Docker config ID');
  }
  assert.ok(manifest.config, 'Missing containerd manifest config');
  assert.ok(Array.isArray(manifest.layers), 'Invalid containerd manifest layers');
  // Only read the manifest bytes. Query containerd metadata for the referenced blobs.
  const stored = contentDigests();
  for (const {digest} of [manifest.config, ...manifest.layers]) {
    assert.match(digest, sha256, 'Invalid containerd blob digest');
    assert.ok(stored.has(digest), 'Missing containerd blob: ' + digest);
  }
}

const retirementFile = r => path.join(r.archive,'snapshot-retired.json');
const snapshotIdentity = ({dev,ino,size,mtimeMs}) => ({dev,ino,size,mtimeMs});
function validRetirement(r) {
  const file = retirementFile(r);
  if (!safe(file)) return false;
  let marker;
  try { marker = read(file); }
  catch { return false; }
  if (marker?.sha !== r.sha || ![marker.at, marker.backup]
    .every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))) return false;
  const snapshot = stat(dump(r));
  return !snapshot || isDeepStrictEqual(marker.snapshot, snapshotIdentity(snapshot));
}

const hasRetiredSnapshot = r => !stat(dump(r)) && validRetirement(r);

function recordRetirement(r, backup) {
  const file = retirementFile(r);
  if (!stat(file)) {
    const temp = file + '.' + randomBytes(8).toString('hex');
    const fd = fs.openSync(temp,'wx',0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify({sha:r.sha,at:new Date().toISOString(),backup:backup.createdAt,
          snapshot:snapshotIdentity(stat(dump(r)))}));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      // Publish only a complete marker under the host release lock.
      fs.renameSync(temp,file);
    } finally {
      if (stat(temp)) fs.unlinkSync(temp);
    }
  }
  assert.ok(validRetirement(r), 'Invalid snapshot retirement marker: ' + file);
  const dir = fs.openSync(r.archive,'r');
  try { fs.fsyncSync(dir); }
  finally { fs.closeSync(dir); }
  assert.ok(validRetirement(r), 'Snapshot changed while recording retirement: ' + file);
}

function plan(root, resolveLegacy) {
  const dir = path.join(root, 'releases');
  assert.equal(fs.realpathSync(dir), dir);
  const current = read(path.join(root, 'current-kubernetes-release.json'));
  const records = [], blocked = new Set();
  const legacyConfigIds = {};
  for (const item of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!item.isDirectory() || !/^[a-f0-9]{40}-\d{13}$/.test(item.name)) continue;
    const archive = path.join(dir, item.name);
    const file = path.join(archive, 'receipt.json');
    if (stat(path.join(archive,'attention.json')) || stat(path.join(archive,'.keep')) || !safe(file)) {
      blocked.add(item.name.slice(0,12));
      continue;
    }
    const r = read(file);
    if (valid(r,archive)) {
      records.push(r);
      if (hasConfigIds(r)) continue;
      // Original receipts only stored containerd digests. Never replace a malformed
      // or partially populated ID, or edit historical receipts to make them eligible.
      if (resolveLegacy && components.every(c => !Object.hasOwn(r.images[c], 'dockerConfigId'))) {
        const ids = resolveLegacy(r);
        const verified = components.filter(c => sha256.test(ids?.[c])).length;
        // A partial proof can only resume tag cleanup after the snapshot was retired.
        if (verified === components.length || (verified > 0 && hasRetiredSnapshot(r))) {
          legacyConfigIds[archive] = ids;
          continue;
        }
      }
    }
    blocked.add(item.name.slice(0,12));
  }
  records.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  assert.deepEqual(records[0],current,'Latest successful receipt must match the current release');
  const previous = records.find(r=>r.sha!==current.sha);
  assert.ok(previous,'Two distinct verified releases required');
  const keep = [current,previous];
  for (const r of keep) {
    assert.ok(hasConfigIds(r) || components.every(c => sha256.test(legacyConfigIds[r.archive]?.[c])),
      'Protected release receipt lacks verified Docker config IDs');
    assert.ok(safe(dump(r)), 'Missing protected database snapshot');
  }
  const protectedTags = new Set(keep.flatMap(r => components.map(c => tag(r,c))));
  const eligible = records.filter(r=>!blocked.has(r.sha.slice(0,12)) && Date.parse(r.at)<Date.parse(previous.at)
    && components.every(c => !protectedTags.has(tag(r,c))));
  const expire = eligible.filter(r=>safe(dump(r)));
  const retry = eligible.filter(hasRetiredSnapshot);
  return {keep,expire,retry,legacyConfigIds,bytes:expire.reduce((sum,r)=>sum+stat(dump(r)).size,0)};
}

function retireDumps(root, approved, backup) {
  const age = Date.now() - Date.parse(backup.createdAt);
  assert.ok(backup.checked && age >= 0 && age < 36 * 3600000, 'A recent verified offsite backup is required');
  assert.deepEqual(plan(root, r => approved.legacyConfigIds[r.archive]),approved,'Release inventory changed, repeat the review');
  for (const r of approved.expire) {
    assert.ok(safe(dump(r)) && !stat(path.join(r.archive,'attention.json')) && !stat(path.join(r.archive,'.keep')));
    recordRetirement(r, backup);
    fs.unlinkSync(dump(r));
  }
}

function inspect(root, options, execute = execFileSync) {
  const {namespace, release} = options;
  assert.equal(namespace,'mamage');
  assert.equal(release,'school');
  const run = (...args) => execute('sudo',['-n',...args],{encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024});
  const kube = (...args)=>JSON.parse(run('k3s','kubectl','-n',namespace,...args,'-o','json'));
  const deployments = kube('get','deployments').items;
  const pods = kube('get','pods').items;
  assert.ok(!pods.some(p=>p.metadata.name.includes('-release-')), 'Unresolved transition guard');
  const images = new Map(run('docker','image','ls','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}')
    .trim().split('\n').map(line=>line.split(' ')));
  const targets = containerdTargets(run('k3s','ctr','images','list'));
  const targetFor = ({repository,digest}) => targets.get('docker.io/library/'+repository+'@'+digest);
  let stored;
  const contentDigests = () => (stored ??= containerdContentDigests(run));
  // Recheck each remaining tag against the immutable manifest and full revision.
  // An absent tag is distinct from a present tag with unverified identity.
  const inventory = plan(root, r => {
    const ids = {};
    for (const c of components) {
      const ref = tag(r,c), image = r.images[c], target = targetFor(image);
      if (!images.has(ref)) continue;
      if (target?.digest !== image.digest) return null;
      const config = dockerConfig(run, ref);
      if (config.revision !== r.sha || config.id !== images.get(ref)) return null;
      verifyContainerdConfig(run, target, config, contentDigests);
      ids[c] = config.id;
    }
    return ids;
  });
  const configId = (r,c) => r.images[c].dockerConfigId ?? inventory.legacyConfigIds[r.archive][c];
  const current = inventory.keep[0];
  const inUse = new Set();
  for (const c of components) {
    const d = deployments.find(d=>d.metadata.name === release+'-mamage-'+c);
    const image = 'mamage-'+c+'@'+current.images[c].digest;
    assert.ok(d?.status.readyReplicas && d.status.updatedReplicas===d.spec.replicas &&
      d.spec.template.spec.containers.some(container=>container.image===image),'Deployment not current: '+c);
  }
  for (const pod of pods) {
    const refs = [
      ...[...(pod.spec.initContainers || []), ...pod.spec.containers, ...(pod.spec.ephemeralContainers || [])].map(c=>c.image),
      ...[...(pod.status?.initContainerStatuses || []), ...(pod.status?.containerStatuses || []),
        ...(pod.status?.ephemeralContainerStatuses || [])].map(c=>c.imageID).filter(Boolean)
    ];
    for (const ref of refs) {
      inUse.add(ref.split('@').at(-1));
      inUse.add(ref.split('/').at(-1));
    }
  }
  const verifyPair = (ref, id, target, sha) => {
    const config = dockerConfig(run, ref);
    assert.equal(config.id, id, 'Docker config ID changed: '+ref);
    assert.equal(config.revision, sha, 'Docker revision changed: '+ref);
    verifyContainerdConfig(run, target, config, contentDigests);
  };
  for (const r of inventory.keep) for (const c of components) {
    const ref = tag(r,c), image = r.images[c], target = targetFor(image);
    const id = configId(r,c);
    assert.equal(images.get(ref), id, 'Missing rollback image: '+ref);
    assert.equal(target?.digest, image.digest, 'Missing containerd rollback image: '+ref);
    if (!inventory.legacyConfigIds[r.archive]) verifyPair(ref, id, target, r.sha);
  }
  const remove = [];
  for (const r of [...inventory.expire,...inventory.retry]) for (const c of components) {
    const ref = tag(r,c), image = r.images[c], {digest} = image, id = configId(r,c);
    if (!id || images.get(ref) !== id || inUse.has(id) || inUse.has(digest) || inUse.has(ref)) continue;
    const target = targetFor(image);
    if (target?.digest !== digest) continue;
    if (!inventory.legacyConfigIds[r.archive]) verifyPair(ref, id, target, r.sha);
    remove.push({ref,id,sha:r.sha});
  }
  return { inventory, remove };
}

// Do not apply a global Docker prune: the node can run other projects. Only
// private records for the named MaMage build stages count against this budget.
function overBudget(output) {
  const units = {B:1,kB:1e3,MB:1e6,GB:1e9,TB:1e12};
  const rows = [];
  for (const block of output.split(/\n\s*\n/)) {
    const fields = Object.fromEntries([...block.matchAll(/^([\w ]+):[ \t]*(.*)$/gm)].map(m=>[m[1],m[2].trim()]));
    if (fields.Type!=='regular' || fields.Shared!=='false' || fields.Reclaimable!=='true'
      || !/^[a-z0-9]{25}$/.test(fields.ID) || !/^\[mamage-(api|web) \d+\/\d+\] /.test(fields.Description)) continue;
    const size = /^([\d.]+)\s*(kB|[MGT]?B)$/.exec(fields.Size);
    const date = Date.parse((fields['Created at']||'').slice(0,19).replace(' ','T')+'Z');
    if (size && Number.isFinite(date) && Number.isFinite(+size[1])) {
      rows.push({id:fields.ID,date,bytes:+size[1]*units[size[2]]});
    }
  }
  let bytes = rows.reduce((sum,r)=>sum+r.bytes,0);
  const ids = [];
  for (const r of rows.sort((a,b)=>a.date-b.date)) {
    if (bytes<=2*1024**3) break;
    ids.push(r.id);
    bytes-=r.bytes;
  }
  return ids;
}

function maintain(options, apply = false) {
  const root = path.join(os.homedir(),'mamage-deploy');
  const { inventory, remove } = inspect(root, options);
  const cache = overBudget(execFileSync('sudo',['-n','docker','builder','du','--verbose'],{encoding:'utf8',maxBuffer:16*1024*1024,timeout:90000}));
  const report = { cache, keep:inventory.keep.map(r=>r.sha.slice(0,12)), snapshots:inventory.expire.length,
    bytes:inventory.bytes, tags:remove.length, legacyConfigIds:inventory.legacyConfigIds,
    candidates:inventory.expire.map(r=>path.basename(r.archive)) };
  if (!apply) return report;
  for (const id of cache) {
    execFileSync('sudo',['-n','docker','builder','prune','--force','--filter','id='+id],{timeout:120000});
  }
  if (!inventory.expire.length && !remove.length) return report;
  for (const r of inventory.keep) execFileSync('gzip',['-t',dump(r)],{timeout:240000});
  const backup = require('./verify-release-backup.cjs').verify(options);
  const fresh = inspect(root, options);
  assert.deepEqual(fresh,{inventory,remove},'Live release inventory changed');
  const audit = path.join(root,'retention-'+Date.now()+'.json');
  const save = () => fs.writeFileSync(audit,JSON.stringify({ ...report,backup },null,2),{mode:0o600});
  save();
  retireDumps(root,inventory,backup);
  report.removedTags = 0;
  const docker = (...args) => execFileSync('sudo',['-n','docker','image',...args],{encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']}).trim();
  for (const {ref,id,sha} of remove) {
    try {
      if (docker('inspect','--format','{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}',ref) !== id+' '+sha) continue;
      docker('rm',ref);
      report.removedTags++;
    } catch { /* a referenced Docker tag is safe to keep */ }
  }
  report.completed = true;
  save();
  return report;
}
if (require.main === module) {
  const options = require('./deploy-kubernetes.cjs').targetOptions();
  require('./release-attempts.cjs').releaseDirectories(os.homedir());
  const lock = path.join(os.homedir(),'mamage-deploy/kubernetes-release.lock');
  const apply = process.argv[2]==='--apply';
  const drill = process.argv[2]==='--restore';
  const failed = process.argv[2]==='--plan-failed';
  const fd = fs.openSync(lock,'wx',0o600);
  try {
    fs.writeFileSync(fd,JSON.stringify({pid:process.pid,retention:true}));
    if (failed) {
      assert.equal(options.host, 'ubuntu@10.1.131.37');
      assert.equal(options.namespace, 'mamage');
      assert.equal(options.release, 'school');
      const home = os.homedir();
      const run = (...args) => execFileSync('sudo',['-n',...args],{encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024});
      console.log(JSON.stringify(require('./release-attempts.cjs').failedBuildPlan(path.join(home,'mamage-deploy'), home, run)));
    } else if (drill) {
      const run = (...args) => execFileSync('sudo',['-n',...args],
        {encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024});
      const kube = (...args) => run('k3s','kubectl','-n',options.namespace,...args);
      require('./release-capacity.cjs').checkRestoreCapacity(run, kube, options.release);
      console.log(JSON.stringify(require('./verify-release-backup.cjs').verify(options,true)));
    } else console.log(JSON.stringify(maintain(options,apply)));
  } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
}
module.exports = {plan,retireDumps,maintain,overBudget,inspect,containerdTargets,dockerConfig,verifyContainerdConfig};
