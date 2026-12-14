const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {plan} = require('./release-retention.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-retain-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const records = [1,2,3,4].map(i=>{
    const sha = String(i).repeat(40);
    const archive = path.join(root,'releases', sha + '-' + (1700000000000+i));
    const images = {};
    for (const component of ['api','web']) images[component] = { repository:'mamage-'+component, tag:'release-'+sha.slice(0,12), digest:'sha256:'+String(i).repeat(64) };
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
