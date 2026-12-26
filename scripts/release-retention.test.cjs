const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {plan,inspect,retireDumps} = require('./release-retention.cjs');
const digestOf = content => 'sha256:'+createHash('sha256').update(content).digest('hex');
const layerOf = id => digestOf('layer:'+id);
const manifest = id => JSON.stringify({config:{digest:id},layers:[{digest:layerOf(id)}]})+'\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-retain-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const records = [1,2,3,4].map(i=>{
    const sha = String(i).repeat(40);
    const archive = path.join(root,'releases', sha + '-' + (1700000000000+i));
    const images = {};
    for (const component of ['api','web']) {
      const dockerConfigId = digestOf(sha+component);
      images[component] = { repository:'mamage-'+component, tag:'release-'+sha.slice(0,12),
        digest:digestOf(manifest(dockerConfigId)), dockerConfigId };
    }
    const record = {sha,archive,images,dataVerified:true,at:new Date(1700000000000+i).toISOString()};
    fs.mkdirSync(archive,{recursive:true});
    fs.writeFileSync(path.join(archive,'receipt.json'),JSON.stringify(record));
    fs.writeFileSync(path.join(archive,'database-before.sql.gz'),'abc');
    return record;
  });
  fs.writeFileSync(path.join(root,'current-kubernetes-release.json'),JSON.stringify(records.at(-1)));
  return {root,records};
}

test('plan retains current and previous verified releases and unresolved attempts, without touching files',t=>{
  const {root,records} = fixture(t);
  fs.writeFileSync(path.join(records[1].archive,'attention.json'),'{}');
  const result = plan(root);
  assert.deepEqual(result.keep.map(r=>r.sha),[records[3].sha,records[2].sha]);
  assert.deepEqual(result.expire.map(r=>r.sha),[records[0].sha]);
  assert.equal(result.bytes,3);
  assert.equal(fs.readFileSync(path.join(records[0].archive,'database-before.sql.gz'),'utf8'),'abc');
});

test('missing rollback dump or inconsistent live version prevents cleanup, symlinks are ignored', t=>{
  const {root,records} = fixture(t);
  const snapshot = i=>path.join(records[i].archive, 'database-before.sql.gz');
  fs.unlinkSync(snapshot(0));
  fs.symlinkSync(snapshot(1), snapshot(0));
  assert.deepEqual(plan(root).expire.map(r=>r.sha), [records[1].sha]);
  fs.writeFileSync(path.join(root,'current-kubernetes-release.json'), JSON.stringify(records[2]));
  assert.throws(()=>plan(root), /Latest successful/);
  fs.writeFileSync(path.join(root,'current-kubernetes-release.json'), JSON.stringify(records[3]));
  fs.unlinkSync(snapshot(2));
  assert.throws(()=>plan(root), /protected/);
});

test('only delete individual verified dumps, never the incident, receipt, log or another backup',t=>{
  const {root,records} = fixture(t);
  const file = (i, name='database-before.sql.gz')=>path.join(records[i].archive, name);
  fs.writeFileSync(file(0,'build.log'),'audit');
  fs.writeFileSync(file(1,'.keep'),'incident');
  const {retireDumps}=require('./release-retention.cjs');
  const initial=plan(root);
  assert.throws(()=>retireDumps(root,initial,{checked:false}));
  assert.ok(fs.existsSync(file(0)));
  retireDumps(root,initial,{checked:true,createdAt:new Date().toISOString()});
  assert.equal(fs.existsSync(file(0)),false);
  assert.ok(fs.existsSync(file(0,'receipt.json')) && fs.existsSync(file(0,'build.log')));
  for (const i of [1,2,3]) assert.ok(fs.existsSync(file(i)));
  assert.equal(plan(root).bytes,0);
});

test('cache budget counts only private reclaimable MaMage layers, oldest first',()=>{
  const {overBudget} = require('./release-retention.cjs');
  const block = (id, day, kind='mamage-api', flags='Shared: false') =>
    `ID: ${id.repeat(25)}
Created at: 2026-12-0${day} 11:00:00 +0000 UTC
Reclaimable: true
${flags}
Size: 1.1GB
Description:  [${kind} 2/3] COPY apps/server/ /app/
Type: regular`;
  const inventory = [block('a',4),block('b',2),block('c',1,'another-build'),
    block('d',1,'mamage-web','Shared: true'),block('e',1,'mamage-api','Shared: false').replace('true','false')].join('\n\n');
  assert.deepEqual(overBudget(inventory),['b'.repeat(25)]);
  assert.deepEqual(overBudget(block('a',3)),[]);
});

test('stale evidence or a new hold during review cancels retirement', t=>{
  const {root,records}=fixture(t);
  const {retireDumps}=require('./release-retention.cjs');
  const before=plan(root);
  assert.throws(()=>retireDumps(root,before,{checked:true,createdAt:'2021-12-14T00:00:00Z'}), /recent/);
  fs.writeFileSync(path.join(records[1].archive,'.keep'),'investigating');
  assert.throws(()=>retireDumps(root,before,{checked:true,createdAt:new Date().toISOString()}),/inventory changed/);
  assert.equal(plan(root).bytes,3);
});

test('image cleanup can resume when a previous tag was still referenced', t=>{
  const {root,records}=fixture(t);
  const {retireDumps}=require('./release-retention.cjs');
  retireDumps(root,plan(root),{checked:true,createdAt:new Date().toISOString()});
  assert.deepEqual(plan(root).retry.map(r=>r.sha),[records[1].sha,records[0].sha]);
  fs.writeFileSync(path.join(records[1].archive,'.keep'),'preserve');
  assert.deepEqual(plan(root).retry.map(r=>r.sha),[records[0].sha]);
});

test('retirement preserves the dump on ENOSPC and resumes after a failed unlink', t=>{
  const {root,records} = fixture(t);
  const archive = records[1].archive;
  const dump = path.join(archive,'database-before.sql.gz');
  const marker = path.join(archive,'snapshot-retired.json');
  const backup = {checked:true,createdAt:new Date().toISOString()};
  const write = fs.writeFileSync;
  const failWrite = t.mock.method(fs,'writeFileSync',(file,...args)=>{
    if (Number.isInteger(file)) throw Object.assign(Error('ENOSPC'), {code:'ENOSPC'});
    return write(file,...args);
  });
  assert.throws(()=>retireDumps(root,plan(root),backup), /ENOSPC/);
  failWrite.mock.restore();
  assert.equal(fs.readFileSync(dump,'utf8'),'abc');
  assert.equal(fs.existsSync(marker),false);
  assert.ok(!fs.readdirSync(archive).some(name=>name.startsWith('snapshot-retired')));

  const unlink = fs.unlinkSync;
  const failUnlink = t.mock.method(fs,'unlinkSync',(file)=>{
    if (file === dump) throw Error('interrupted deletion');
    return unlink(file);
  });
  assert.throws(()=>retireDumps(root,plan(root),backup), /interrupted deletion/);
  failUnlink.mock.restore();
  const saved = fs.readFileSync(marker,'utf8');
  assert.equal(fs.readFileSync(dump,'utf8'),'abc');
  assert.ok(plan(root).expire.some(r=>r.archive===archive));
  assert.ok(!plan(root).retry.some(r=>r.archive===archive));
  retireDumps(root,plan(root),backup);
  retireDumps(root,plan(root),backup);
  assert.equal(fs.readFileSync(marker,'utf8'),saved);
  assert.ok(plan(root).retry.some(r=>r.archive===archive));
});

test('a retirement marker cannot authorize deletion of a replacement snapshot', t=>{
  const {root,records} = fixture(t);
  const archive = records[1].archive;
  const dump = path.join(archive,'database-before.sql.gz');
  const backup = {checked:true,createdAt:new Date().toISOString()};
  retireDumps(root,plan(root),backup);
  fs.writeFileSync(dump,'replacement');
  assert.throws(()=>retireDumps(root,plan(root),backup), /Invalid snapshot retirement marker/);
  assert.equal(fs.readFileSync(dump,'utf8'),'replacement');
});

test('legacy receipts never nominate removals or let retention skip the immediate rollback release', t=>{
  const {root, records} = fixture(t);
  const makeLegacy = (record, current = false) => {
    for (const image of Object.values(record.images)) delete image.dockerConfigId;
    fs.writeFileSync(path.join(record.archive,'receipt.json'),JSON.stringify(record));
    if (current) fs.writeFileSync(path.join(root,'current-kubernetes-release.json'),JSON.stringify(record));
  };
  makeLegacy(records[0]);
  assert.deepEqual(plan(root).expire.map(r=>r.sha),[records[1].sha]);
  makeLegacy(records[2]);
  assert.throws(()=>plan(root),/lacks verified Docker config IDs/);
  makeLegacy(records[3], true);
  assert.throws(()=>plan(root),/lacks verified Docker config IDs/);
});

function liveFixture(t, prepare = () => {}) {
  const {root, records} = fixture(t);
  prepare(records);
  const mediaType = 'application/vnd.oci.image.manifest.v1+json';
  const images = records.flatMap(r=>Object.values(r.images));
  const dockerTags = new Map(images.map(i=>[i.repository+':'+i.tag,i.dockerConfigId]));
  const revisions = new Map(records.flatMap(r=>Object.values(r.images).map(i=>[i.repository+':'+i.tag,r.sha])));
  const blobs = new Map(images.map(i=>[i.digest,manifest(i.dockerConfigId)]));
  const stored = new Set(images.flatMap(i=>[i.digest,i.dockerConfigId,layerOf(i.dockerConfigId)]));
  const targets = new Map(images.map(i=>['docker.io/library/'+i.repository+'@'+i.digest,i.digest]));
  const deployments = Object.entries(records.at(-1).images).map(([c,i])=>({
    metadata:{name:'school-mamage-'+c}, status:{readyReplicas:1,updatedReplicas:1},
    spec:{replicas:1,template:{spec:{containers:[{image:i.repository+'@'+i.digest}]}}}
  }));
  const pods = [{
    metadata:{name:'other-workload'},
    spec:{containers:[{image:'mamage-api@'+records[0].images.api.digest}]},
    status:{containerStatuses:[{imageID:'containerd://'+records[1].images.api.dockerConfigId}]}
  }];
  const options = {namespace:'mamage',release:'school'};
  const execute = (command, args) => {
    assert.equal(command, 'sudo');
    const key = args.slice(1,4).join(' ');
    switch (key) {
      case 'k3s kubectl -n': return JSON.stringify({items:args[6] === 'deployments' ? deployments : pods});
      case 'docker image ls': return [...dockerTags].map(row=>row.join(' ')).join('\n');
      case 'docker image inspect': return JSON.stringify({Id:dockerTags.get(args.at(-1)),Os:'linux',Architecture:'amd64',
        Config:{Labels:{'org.opencontainers.image.revision':revisions.get(args.at(-1))}}});
      case 'k3s ctr images': return 'REF TYPE DIGEST\n'+[...targets].map(([ref,digest])=>[ref,mediaType,digest].join(' ')).join('\n');
      case 'k3s ctr content':
        if (args[4] === 'ls') {
          assert.deepEqual(args.slice(4), ['ls','--quiet']);
          return [...stored].join('\n');
        }
        assert.equal(args[4], 'get');
        assert.ok(blobs.has(args.at(-1)), 'Only manifests can be read in this fixture');
        return blobs.get(args.at(-1));
      default: assert.fail('Unexpected fixture command: '+args.join(' '));
    }
  };
  const result = () => inspect(root, options, execute);
  return {root, records, dockerTags, revisions, targets, blobs, stored, result};
}

test('an older scoped attempt at the protected SHA uses its own exact tag and preserves legacy rollback', t=>{
  const {records,result} = liveFixture(t, records=>{
    const [old,,,current] = records;
    const previousArchive = old.archive;
    old.sha = current.sha;
    old.archive = path.join(path.dirname(previousArchive), old.sha + '-1700000000001');
    fs.renameSync(previousArchive,old.archive);
    for (const image of Object.values(old.images)) image.tag = current.images.api.tag + '-1700000000001-abcdef0123456789';
    fs.writeFileSync(path.join(old.archive,'receipt.json'),JSON.stringify(old));
  });
  const {inventory,remove} = result();
  assert.deepEqual(inventory.keep.map(r=>r.archive),[records[3].archive,records[2].archive]);
  assert.ok(remove.some(({ref})=>ref==='mamage-web:'+records[0].images.web.tag));
  assert.ok(!remove.some(({ref})=>ref==='mamage-web:'+records[3].images.web.tag));
});

test('restore preflight checks extraction peak, MySQL limit and the real emptyDir device independently', t=>{
  const {GiB, checkRestoreCapacity} = require('./release-capacity.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-kubelet-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const emptyDir = root+'/pods/fixture-uid/volumes/kubernetes.io~empty-dir/tmp';
  const now = Date.parse('2026-12-26T08:00:00Z');
  const ready = {type:'Ready',status:'True'};
  const node = {metadata:{name:'fixture'},spec:{},status:{conditions:[ready,{type:'DiskPressure',status:'False'}]}};
  const pod = {metadata:{name:'api-pod',uid:'fixture-uid'},spec:{nodeName:'fixture'},status:{
    conditions:[ready],containerStatuses:[{name:'api',containerID:'containerd://'+'a'.repeat(64)}]
  }};
  const cron = {spec:{suspend:false,jobTemplate:{spec:{template:{spec:{volumes:[
    {name:'work',emptyDir:{sizeLimit:'4Gi'}}
  ]}}}}}};
  const receipt = {database:2 * GiB,backup:GiB,at:'2026-12-26T07:00:00Z',verified:true};
  let free = 10 * GiB;
  const kube = (...args) => {
    if (args[0] === 'exec') {
      assert.deepEqual(args.slice(0,7), ['exec','api-pod','-c','api','--','node','-e']);
      return JSON.stringify(receipt);
    }
    assert.equal(args[0],'get');
    switch (args[1]) {
      case 'cronjob': return JSON.stringify(cron);
      case 'nodes': return JSON.stringify({items:[node]});
      case 'pods': return JSON.stringify({items:[pod]});
      default: assert.fail('Unexpected read: ' + args.join(' '));
    }
  };
  const run = (...args) => {
    if (args[0] === 'k3s') {
      assert.deepEqual(args, ['k3s','crictl','inspect','a'.repeat(64)]);
      return JSON.stringify({status:{mounts:[{containerPath:'/tmp',hostPath:emptyDir}]}});
    }
    assert.equal(args.at(-1),emptyDir);
    if (args[0] === 'stat') return '1';
    assert.equal(args[0],'df');
    return 'Avail\n' + free;
  };
  const check = () => checkRestoreCapacity(run,kube,'school',now);
  check();
  receipt.backup = 1.5 * GiB;
  assert.throws(check,/Backup work emptyDir limit/);
  receipt.backup = GiB;
  receipt.database = 5 * GiB;
  assert.throws(check,/MySQL drill emptyDir limit/);
  receipt.database = 2 * GiB;
  free = 4 * GiB;
  assert.throws(check,/Kubelet emptyDir filesystem/);
  free = 5 * GiB;
  check();
});

test('legacy image identity requires both matching revisions and manifests without modifying the receipts', t=>{
  const {root, records, revisions, targets, result} = liveFixture(t);
  const legacy = [records[0], records[2]];
  const files = legacy.map(r=>path.join(r.archive,'receipt.json'));
  const originals = legacy.map((r,i)=>{
    const text = JSON.stringify(r, (key,value)=>key==='dockerConfigId' ? undefined : value);
    fs.writeFileSync(files[i],text);
    return text;
  });
  const ref = r=>'mamage-web:'+r.images.web.tag;
  const previous = records[2];
  revisions.delete(ref(previous));
  assert.throws(result, /lacks verified Docker config IDs/);
  revisions.set(ref(previous), previous.sha);
  revisions.set(ref(records[0]), previous.sha);
  assert.deepEqual(result().inventory.expire.map(r=>r.sha),[records[1].sha]);
  revisions.set(ref(records[0]), records[0].sha);
  const key = 'docker.io/library/mamage-web@'+records[0].images.web.digest;
  targets.delete(key);
  assert.deepEqual(result().inventory.expire.map(r=>r.sha),[records[1].sha]);
  targets.set(key, records[0].images.web.digest);
  const { inventory, remove } = result();
  assert.deepEqual(inventory.expire.map(r=>r.sha),[records[1].sha,records[0].sha]);
  assert.equal(inventory.legacyConfigIds[previous.archive].api,previous.images.api.dockerConfigId);
  assert.ok(remove.some(i=>i.ref===ref(records[0]) && i.id===records[0].images.web.dockerConfigId));
  assert.ok(!remove.some(i=>i.ref===ref(previous)));
  const {retireDumps} = require('./release-retention.cjs');
  const backup = {checked:true,createdAt:new Date().toISOString()};
  fs.writeFileSync(files[0],JSON.stringify({...JSON.parse(originals[0]),dataVerified:false}));
  assert.throws(()=>retireDumps(root,inventory,backup), /inventory changed/);
  fs.writeFileSync(files[0],originals[0]);
  retireDumps(root,inventory,backup);
  assert.deepEqual(files.map(file=>fs.readFileSync(file,'utf8')),originals);
  assert.ok(fs.existsSync(path.join(previous.archive,'database-before.sql.gz')));
});

test('retention checks rollback tags by Docker config, ties them to containerd manifests, and protects either live identifier', t=>{
  const {records, dockerTags, targets, blobs, result} = liveFixture(t);
  assert.deepEqual(result().remove.map(i=>i.ref), records.slice(0,2).reverse().map(r=>'mamage-web:'+r.images.web.tag));
  targets.delete('docker.io/library/mamage-web@'+records[0].images.web.digest);
  assert.deepEqual(result().remove.map(i=>i.ref), ['mamage-web:'+records[1].images.web.tag]);
  const previous = records[2].images.web;
  const ref = 'mamage-web:'+previous.tag;
  dockerTags.set(ref, previous.digest);
  assert.throws(result,/Missing rollback image/);
  dockerTags.set(ref, previous.dockerConfigId);
  const alias = 'docker.io/library/mamage-web@'+previous.digest;
  targets.set(alias, records[1].images.web.digest);
  assert.throws(result,/Missing containerd rollback image/);
  targets.set(alias, previous.digest);
  blobs.set(previous.digest,manifest(records[1].images.web.dockerConfigId));
  assert.throws(result,/Containerd content digest mismatch/);
});

test('rollback verification fails when containerd lacks the config or a layer', t=>{
  const {records, stored, result} = liveFixture(t);
  const id = records[2].images.web.dockerConfigId;
  for (const digest of [id,layerOf(id)]) {
    stored.delete(digest);
    assert.throws(result, /Missing containerd blob/);
    stored.add(digest);
  }
  assert.equal(result().inventory.keep.length, 2);
});

test('legacy cleanup retries only a verified remaining tag after snapshot retirement', t=>{
  const {root, records, dockerTags, revisions, result} = liveFixture(t);
  const record = records[1];
  const receipt = path.join(record.archive,'receipt.json');
  const snapshot = path.join(record.archive,'database-before.sql.gz');
  const marker = path.join(record.archive,'snapshot-retired.json');
  const api = 'mamage-api:'+record.images.api.tag, web = 'mamage-web:'+record.images.web.tag;
  const legacy = JSON.stringify(record, (k,v)=>k==='dockerConfigId' ? undefined : v);
  fs.writeFileSync(receipt,legacy);
  dockerTags.delete(api);
  assert.ok(!result().inventory.expire.some(r=>r.sha===record.sha));
  assert.ok(!result().remove.some(item=>item.ref===web));

  fs.unlinkSync(snapshot);
  const retirement = {sha:record.sha,at:record.at,backup:record.at};
  fs.writeFileSync(marker, JSON.stringify({...retirement,sha:records[0].sha}));
  assert.ok(!result().remove.some(item=>item.ref===web));
  fs.writeFileSync(marker, JSON.stringify(retirement));
  const {inventory, remove} = result();
  assert.ok(inventory.retry.some(r=>r.sha===record.sha));
  assert.deepEqual(remove.filter(item=>item.sha===record.sha), [{ref:web,id:record.images.web.dockerConfigId,sha:record.sha}]);
  assert.equal(fs.readFileSync(receipt,'utf8'),legacy);

  revisions.set(web, records[0].sha);
  assert.ok(!result().remove.some(item=>item.ref===web));
  revisions.set(web, record.sha);
  fs.writeFileSync(path.join(record.archive,'.keep'),'hold');
  assert.ok(!result().remove.some(item=>item.ref===web));
});
