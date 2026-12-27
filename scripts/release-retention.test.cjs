const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {plan,inspect,retireDumps,dockerConfig,verifyContainerdConfig} = require('./release-retention.cjs');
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

test('Docker descriptor IDs pin the imported manifest or index and still require all platform blobs', () => {
  const configId = digestOf('config');
  const body = manifest(configId);
  const image = {mediaType:'application/vnd.oci.image.manifest.v1+json',digest:digestOf(body)};
  const indexBody = JSON.stringify({manifests:[{...image,platform:{os:'linux',architecture:'amd64'}}]});
  const index = {mediaType:'application/vnd.oci.image.index.v1+json',digest:digestOf(indexBody)};
  const contents = new Map([[image.digest,body],[index.digest,indexBody]]);
  const stored = new Set([configId,layerOf(configId)]);
  const verify = (target, Id, Descriptor) => {
    const run = (...args) => {
      if (args[0] === 'docker') return JSON.stringify({Id,Descriptor,Os:'linux',Architecture:'amd64'});
      assert.deepEqual(args.slice(0,4), ['k3s','ctr','content','get']);
      return contents.get(args[4]);
    };
    verifyContainerdConfig(run, target, dockerConfig(run,'mamage-web:test'), () => stored);
  };
  for (const target of [image,index]) {
    verify(target,target.digest,target);
    verify(target,configId);
    assert.throws(() => verify(target,target.digest), /does not reference the Docker config ID/);
    assert.throws(() => verify(target,digestOf('unrelated'),target), /does not reference the Docker config ID/);
    for (const digest of [configId,layerOf(configId)]) {
      stored.delete(digest);
      assert.throws(() => verify(target,target.digest,target), /Missing containerd blob/);
      stored.add(digest);
    }
  }
  assert.throws(() => verify(index,index.digest,image), /does not reference the Docker config ID/);
  assert.throws(() => verify(index,image.digest,image), /Docker descriptor digest/);
  assert.throws(() => verify(image,index.digest,index), /Docker descriptor digest/);
  contents.set(image.digest,manifest(digestOf('tampered')));
  assert.throws(() => verify(index,index.digest,index), /Containerd content digest mismatch/);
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

test('pre-build capacity separates cold, compatible, refresh and same-SHA retry estimates', () => {
  const { GiB } = require('./release-capacity.cjs');
  const { planBuildBudget, assertBuildBudget } = require('./release-build-budget.cjs');
  const paths = {dockerRoot:'/docker', storage:{content:['/content'], snapshots:['/snapshots']},
    archive:'/archive', sources:{api:'/api', web:'/web'}, snapshotBytes:2*GiB};
  const devices = {'/docker':'1','/content':'1','/snapshots':'1','/archive':'1'};
  let free = 24 * GiB;
  const run = (...args) => {
    if (args[0] === 'stat') return devices[args.at(-1)];
    if (args[0] === 'df') return 'Avail\n' + free;
    if (args[0] === 'du') return '512\t' + args.at(-1);
    assert.deepEqual(args.slice(0,5), ['docker','image','inspect','--format','{{.Size}}']);
    return String(3*GiB);
  };
  const cold = planBuildBudget(run, paths);
  const compat = planBuildBudget(run, {...paths, compatibility:true});
  const refresh = planBuildBudget(run, {...paths, compatibility:true, apiBase:'pinned'});
  assert.equal(cold.mode, 'cold');
  assert.equal(compat.mode, 'compatible');
  assert.equal(refresh.mode, 'refresh');
  assert.ok(refresh.devices[0].need < cold.devices[0].need && cold.devices[0].need < compat.devices[0].need);
  assertBuildBudget(cold);
  assert.throws(() => assertBuildBudget(compat), /Docker compatible build.*K3s image content.*unpacked layers.*release archive/);

  devices['/content'] = '2';
  devices['/snapshots'] = '3';
  devices['/archive'] = '4';
  assertBuildBudget(planBuildBudget(run, {...paths, compatibility:true}));
  const attempts = [{archive:'/old-attempt', outputs:{api:{size:7*GiB}}}];
  const retry = planBuildBudget(run, {...paths, attempts});
  assert.equal(retry.retry, true);
  assert.deepEqual(retry.priorAttempts, ['/old-attempt']);
  assert.equal(retry.api, 7*GiB);
  assert.equal(retry.devices.find(device => device.device === '1').need, 7*GiB + cold.web + cold.work + GiB);
  free = 7*GiB;
  assert.throws(() => assertBuildBudget(planBuildBudget(run, {...paths, attempts})), /Docker cold build/);
});

function failedBuildFixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'mamage-failed-build-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const root = path.join(home,'mamage-deploy');
  const sha = 'a'.repeat(40);
  const id = 'sha256:' + 'b'.repeat(64);
  const write = (dir,name,value) => fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{mode:0o600});
  function add(counter, phase = 'build', sharedStage) {
    const time = String(1700000000000 + counter);
    const archive = path.join(root,'releases',sha + '-' + time);
    fs.mkdirSync(archive,{recursive:true,mode:0o700});
    const tag = 'release-' + sha.slice(0,12) + '-' + time + '-1234567890abcdef';
    write(archive,'attention.json',{error:'fixture failure'});
    write(archive,'candidate-tag.json',{tag});
    write(archive,'build-attempt.json',{sha,tag,phase});
    const stageId = sharedStage || sha + '-' + time + '-fedcba0987654321';
    const stage = path.join(home,'mamage-releases',stageId);
    const source = path.join(stage,'source');
    fs.mkdirSync(source,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(stage,'.source-stage'),stageId,{mode:0o600});
    write(archive,'source-stage.json',{stageId,path:source});
    const output = {ref:'mamage-api:' + tag,id,size:4096};
    write(archive,'build-output-api.json',output);
    return {archive,source,stageId,tag,output};
  }
  return { home, root, sha, id, write, add };
}

function sharedDiskBudget({root, sha}, archive, free, options = {}) {
  const { GiB } = require('./release-capacity.cjs');
  const { failedAttempts } = require('./release-attempts.cjs');
  const { planBuildBudget } = require('./release-build-budget.cjs');
  const run = (...args) => {
    if (args[0] === 'stat') return '3';
    if (args[0] === 'df') return 'Avail\n' + free;
    if (args[0] === 'du') return GiB / 8 + '\t' + args.at(-1);
    assert.deepEqual(args.slice(0,5), ['docker','image','inspect','--format','{{.Size}}']);
    return String(3 * GiB);
  };
  return planBuildBudget(run, {
    dockerRoot:'/docker', storage:{content:['/content'], snapshots:['/snapshots']},
    archive, sources:{api:'/api', web:'/web'}, snapshotBytes:2 * GiB,
    attempts:failedAttempts(root, sha), ...options,
  });
}

test('interrupted builds inform the next budget but never nominate artifacts or count the active attempt', t => {
  const { GiB } = require('./release-capacity.cjs');
  const { assertBuildBudget } = require('./release-build-budget.cjs');
  const { failedBuildPlan } = require('./release-attempts.cjs');
  const fixture = failedBuildFixture(t);
  const { root, home, add, write } = fixture;
  const first = add(1);
  fs.unlinkSync(path.join(first.archive,'attention.json'));
  write(first.archive,'build-output-api.json',{...first.output,size:7 * GiB});
  const report = failedBuildPlan(root,home,() => assert.fail('No cleanup inventory needed'));
  assert.deepEqual(report.potential,[]);
  assert.deepEqual(report.manualReview.map(row=>row.archive),[first.archive]);

  const current = add(2);
  fs.unlinkSync(path.join(current.archive,'attention.json'));
  fs.unlinkSync(path.join(current.archive,'build-output-api.json'));
  const retry = sharedDiskBudget(fixture,current.archive,25 * GiB);
  assert.deepEqual(retry.priorAttempts,[first.archive]);
  assert.equal(retry.devices[0].need,31.25 * GiB);
  assert.throws(() => assertBuildBudget(retry),/Docker cold build/);
});

test('same-SHA retries reuse measured sizes only for the matching build mode and component base', t => {
  const { GiB } = require('./release-capacity.cjs');
  const { assertBuildBudget } = require('./release-build-budget.cjs');
  const fixture = failedBuildFixture(t);
  const { add, write } = fixture;
  const free = 20 * GiB;
  const apiBase = 'sha256:' + '1'.repeat(64);
  const webBase = 'sha256:' + '2'.repeat(64);
  const compatible = add(1);
  write(compatible.archive,'build-budget.json',{mode:'compatible'});
  write(compatible.archive,'build-output-api.json',{...compatible.output,size:7 * GiB});
  const refresh = add(2);
  const fresh = sharedDiskBudget(fixture,refresh.archive,free,{apiBase,compatibility:true});
  assert.equal(fresh.devices[0].need,16 * GiB);
  assertBuildBudget(fresh);
  assert.equal(sharedDiskBudget(fixture,refresh.archive,free,{compatibility:true}).api,7 * GiB);
  assert.equal(sharedDiskBudget(fixture,refresh.archive,free).api,4.25 * GiB);

  write(refresh.archive,'build-budget.json',sharedDiskBudget(fixture,refresh.archive,free,{apiBase, webBase}));
  write(refresh.archive,'build-output-api.json',{...refresh.output,size:6 * GiB});
  write(refresh.archive,'build-output-web.json',{...refresh.output,ref:'mamage-web:'+refresh.tag,size:5 * GiB});
  const retry = (api,web) => sharedDiskBudget(fixture,'/next',free,{apiBase:api,webBase:web});
  const other = 'sha256:' + '3'.repeat(64);
  assert.equal(retry(apiBase,other).api,6 * GiB);
  assert.equal(retry(apiBase,other).web,3.25 * GiB);
  assert.equal(retry(other,webBase).api,3.25 * GiB);
  assert.equal(retry(other,webBase).web,5 * GiB);
  assert.deepEqual(retry(apiBase,webBase),retry(apiBase,webBase));
});

test('a source shared across retries is counted once and any protected owner vetoes its nomination', t => {
  const { failedBuildPlan, recordImportStart } = require('./release-attempts.cjs');
  const { GiB } = require('./release-capacity.cjs');
  const { root, home, add, write, sha } = failedBuildFixture(t);
  const shared = add(1);
  add(2,'build',shared.stageId);
  const pair = i => add(i + 1,'build',add(i).stageId);
  write(pair(3).archive,'.keep',true);
  const imported = pair(5);
  recordImportStart(imported.archive,sha,imported.tag);
  const completed = pair(7);
  write(completed.archive,'receipt.json',{sha,stageId:completed.stageId,dataVerified:true});
  const interrupted = pair(9);
  fs.unlinkSync(path.join(interrupted.archive,'attention.json'));
  const inContainerd = pair(11);
  const current = add(13);
  write(root,'current-kubernetes-release.json',{sha,archive:path.join(root,'other'),stageId:current.stageId});
  const measured = [];
  const run = (...args) => {
    switch (args.slice(0,3).join(' ')) {
      case 'docker image ls':
      case 'docker ps -aq': return '';
      case 'k3s ctr images': return 'REF TYPE DIGEST\ndocker.io/library/' + inContainerd.output.ref + ' manifest digest';
      case 'du -s -B1':
        measured.push(args.at(-1));
        return GiB / 2 + '\t' + args.at(-1);
      default: assert.fail('Unexpected command ' + JSON.stringify(args));
    }
  };
  const report = failedBuildPlan(root,home,run);
  assert.deepEqual(measured,[shared.source]);
  assert.deepEqual(report.potential,[{archive:shared.archive, source:shared.source, sourceBytes:GiB / 2, tags:[]}]);
  assert.deepEqual(failedBuildPlan(root,home,run),report);
});

test('failed build cleanup inventory is read-only and requires exact owned artifacts before import', t => {
  const { failedBuildPlan, failedAttempts, recordImportStart } = require('./release-attempts.cjs');
  const { home, root, sha, id, write, add } = failedBuildFixture(t);
  const eligible = add(1);
  const imported = add(2,'import');
  const kept = add(3);
  write(kept.archive,'.keep',true);
  const stalePhase = add(4);
  recordImportStart(stalePhase.archive, sha, stalePhase.output.ref.split(':')[1]);
  const actualImport = add(5);
  const success = add(6);
  write(success.archive,'receipt.json',{dataVerified:true});
  const unsafeSource = add(7);
  fs.rmdirSync(unsafeSource.source);
  fs.symlinkSync(eligible.source,unsafeSource.source);
  const calls = [];
  let live = false, rewritten = false;
  const run = (...args) => {
    calls.push(args);
    switch (args.slice(0,3).join(' ')) {
      case 'docker image ls': return eligible.output.ref + ' ' + id;
      case 'docker ps -aq': return live ? 'f'.repeat(64) : '';
      case 'docker container inspect': return id;
      case 'docker image inspect': return JSON.stringify({Id:id, Size:4096,
        Config:{Labels:{'org.opencontainers.image.revision':rewritten ? 'c'.repeat(40) : sha}}});
      case 'k3s ctr images': return 'REF TYPE DIGEST\ndocker.io/library/' + actualImport.output.ref + ' manifest digest';
      case 'du -s -B1': return '8192\t' + eligible.source;
      default: assert.fail('Unexpected command ' + JSON.stringify(args));
    }
  };
  assert.equal(failedAttempts(root,sha).length,6);
  const report = failedBuildPlan(root,home,run);
  assert.equal(report.readOnly,true);
  assert.deepEqual(report.potential,[{archive:eligible.archive, source:eligible.source, sourceBytes:8192, tags:[eligible.output]}]);
  assert.deepEqual(new Set(report.manualReview.map(row=>row.archive)),
    new Set([imported.archive,kept.archive,stalePhase.archive,actualImport.archive,unsafeSource.archive]));
  live = true;
  assert.deepEqual(failedBuildPlan(root,home,run).potential[0].tags,[]);
  live = false;
  rewritten = true;
  assert.deepEqual(failedBuildPlan(root,home,run).potential[0].tags,[]);
  assert.ok(calls.every(args => !args.some(arg => ['rm','rmi','prune'].includes(arg))));
  assert.ok(fs.existsSync(eligible.source) && fs.existsSync(success.archive));
});

test('compatible-build failure records the completed intermediate image without nominating an unbuilt final image', () => {
  const { buildReleaseApi } = require('./deploy-kubernetes-remote.cjs');
  const outputs = [];
  const failCompilation = (stage) => {
    if (stage === 'api-compatible-build') throw Error('Fixture compilation failure');
  };
  assert.throws(() => buildReleaseApi(() => assert.fail('Unexpected cleanup'), failCompilation, {
    compatibility:true, sha:'a'.repeat(40), tag:'fixture', onBuilt:kind => outputs.push(kind),
  }), /Fixture compilation failure/);
  assert.deepEqual(outputs,['api-base']);

  const source = fs.readFileSync(require.resolve('./deploy-kubernetes-remote.cjs'),'utf8');
  assert.match(source, /assertBuildBudget\(budget\)[\s\S]*buildReleaseApi\(run, logRun, \{ apiBase,[\s\S]*checkImageImport\(storage,[\s\S]*recordImportStart\(archive,[\s\S]*importReleaseImage\(/);
});
