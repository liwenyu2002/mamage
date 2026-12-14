// Only verified school release receipts may nominate a dump for retirement.
// Receipts, logs, configuration, incident archives and migration backups are permanent here.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const components = ['api', 'web'];
const dump = r => path.join(r.archive, 'database-before.sql.gz');
const tag = (r, c) => 'mamage-' + c + ':release-' + r.sha.slice(0,12);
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
    && Number.isFinite(Date.parse(r.at)) && components.every(c => {
      const image = r.images?.[c];
      return image && image.repository + ':' + image.tag === tag(r,c) && /^sha256:[a-f0-9]{64}$/.test(image.digest);
    });
}
function plan(root) {
  const dir = path.join(root, 'releases');
  assert.equal(fs.realpathSync(dir), dir);
  const current = read(path.join(root, 'current-kubernetes-release.json'));
  const records = [], blocked = new Set();
  for (const item of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!item.isDirectory() || !/^[a-f0-9]{40}-\d{13}$/.test(item.name)) continue;
    const archive = path.join(dir, item.name);
    const file = path.join(archive, 'receipt.json');
    if (stat(path.join(archive,'attention.json')) || stat(path.join(archive,'.keep')) || !safe(file)) {
      blocked.add(item.name.slice(0,12));
      continue;
    }
    const r = read(file);
    if (valid(r,archive)) records.push(r);
    else blocked.add(item.name.slice(0,12));
  }
  records.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  assert.deepEqual(records[0],current,'Latest successful receipt must match the current release');
  const previous = records.find(r=>r.sha!==current.sha);
  assert.ok(previous,'Two distinct verified releases required');
  const keep = [current,previous];
  for (const r of keep) {
    assert.ok(safe(dump(r)), 'Missing protected database snapshot');
    blocked.add(r.sha.slice(0,12));
  }
  const eligible = records.filter(r=>!blocked.has(r.sha.slice(0,12)) && Date.parse(r.at)<Date.parse(previous.at));
  const expire = eligible.filter(r=>safe(dump(r)));
  const retry = eligible.filter(r=>!stat(dump(r)) && safe(path.join(r.archive,'snapshot-retired.json')));
  return {keep,expire,retry,bytes:expire.reduce((sum,r)=>sum+stat(dump(r)).size,0)};
}

function retireDumps(root, approved, backup) {
  const age = Date.now() - Date.parse(backup.createdAt);
  assert.ok(backup.checked && age >= 0 && age < 36 * 3600000, 'A recent verified offsite backup is required');
  assert.deepEqual(plan(root),approved,'Release inventory changed, repeat the review');
  for (const r of approved.expire) {
    assert.ok(!stat(path.join(r.archive,'snapshot-retired.json')));
    assert.ok(safe(dump(r)) && !stat(path.join(r.archive,'attention.json')) && !stat(path.join(r.archive,'.keep')));
    fs.unlinkSync(dump(r));
    fs.writeFileSync(path.join(r.archive,'snapshot-retired.json'),JSON.stringify({
      sha:r.sha,at:new Date().toISOString(),backup:backup.createdAt
    }), {mode:0o600,flag:'wx'});
  }
}

function inspect(root, options) {
  const {namespace, release} = options;
  assert.equal(namespace,'mamage');
  assert.equal(release,'school');
  const inventory = plan(root);
  const run = (...args) => execFileSync('sudo',['-n',...args],{encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024}).trim();
  const kube = (...args)=>JSON.parse(run('k3s','kubectl','-n',namespace,...args,'-o','json'));
  const deployments = kube('get','deployments').items;
  const pods = kube('get','pods').items;
  assert.ok(!pods.some(p=>p.metadata.name.includes('-release-')), 'Unresolved transition guard');
  const current = inventory.keep[0];
  const inUse = new Set();
  for (const c of components) {
    const d = deployments.find(d=>d.metadata.name === release+'-mamage-'+c);
    const image = 'mamage-'+c+'@'+current.images[c].digest;
    assert.ok(d?.status.readyReplicas && d.status.updatedReplicas===d.spec.replicas &&
      d.spec.template.spec.containers.some(container=>container.image===image),'Deployment not current: '+c);
  }
  for (const pod of pods) {
    for (const container of [...(pod.spec.initContainers || []), ...pod.spec.containers]) {
      inUse.add(container.image.split('@').at(-1));
      inUse.add(container.image.split('/').at(-1));
    }
  }
  const images = new Map(run('docker','image','ls','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}')
    .split('\n').map(line=>line.split(' ')));
  for (const r of inventory.keep) for (const c of components) {
    assert.equal(images.get(tag(r,c)),r.images[c].digest, 'Missing rollback image: '+tag(r,c));
  }
  const remove = [];
  for (const r of [...inventory.expire,...inventory.retry]) for (const c of components) {
    const ref = tag(r,c), id = r.images[c].digest;
    if (images.get(ref) === id && !inUse.has(id) && !inUse.has(ref)) remove.push({ref,id,sha:r.sha});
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
    bytes:inventory.bytes, tags:remove.length, candidates:inventory.expire.map(r=>path.basename(r.archive)) };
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
  const lock = path.join(os.homedir(),'mamage-deploy/kubernetes-release.lock');
  const apply = process.argv[2]==='--apply';
  const drill = process.argv[2]==='--restore';
  const fd = fs.openSync(lock,'wx',0o600);
  try {
    fs.writeFileSync(fd,JSON.stringify({pid:process.pid,retention:true}));
    if (drill) {
      const disk = fs.statfsSync(os.homedir());
      assert.ok(disk.bavail*disk.bsize >= 18*1024**3, 'Need space for an isolated restore');
      console.log(JSON.stringify(require('./verify-release-backup.cjs').verify(options,true)));
    } else console.log(JSON.stringify(maintain(options,apply)));
  } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
}
module.exports = {plan,retireDumps,maintain,overBudget};
