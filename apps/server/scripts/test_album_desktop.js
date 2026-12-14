const assert = require('node:assert/strict');
const { validateGroups, validatePreferences } = require('../lib/album_desktop');
const ids = new Set([1, 2, 3]);
const branch = Array.from({ length: 5 }, (_, i) => ({ id: `folder-${i}`, name: `第${i + 1}级`, parentId: i ? `folder-${i - 1}` : null }));
assert.equal(validateGroups(branch, ids)[4].parentId, 'folder-3');
assert.throws(() => validateGroups([...branch, { id: 'too-deep', name: '第六级', parentId: 'folder-4' }], ids), /最多支持 5 级/);
assert.throws(() => validateGroups([{ id: 'a', name: 'A', parentId: 'a' }], ids), /不能移入/);
assert.throws(() => validateGroups([{ id: 'a', name: 'A', parentId: 'b' }, { id: 'b', name: 'B', parentId: 'a' }], ids), /不能移入/);
assert.throws(() => validateGroups([{ id: 'a', name: 'A', parentId: 'foreign' }], ids), /目标文件夹/);
const groups = validateGroups([{ id: 'campus', name: '校园风光', projectIds: [1, 1, 2] }], ids);
assert.deepEqual(groups[0].projectIds, [1, 2]);
assert.throws(() => validateGroups([{ id: 'campus', name: '越权', projectIds: [99] }], ids), error => error.status === 403);
assert.throws(() => validateGroups([{id:'x',name:'一'},{id:'x',name:'二'}], ids));
assert.throws(() => validateGroups([{id:'x',name:' '}], ids));
assert.throws(() => validateGroups([{id:'x',name:'年份',kind:'smart',rule:{year:'bad'}}], ids));
assert.deepEqual(validateGroups([{ id:'term', name:'活动', kind:'smart', rule:{year:'2026', text:'活动', group:'campus'} }], ids)[0].rule,
  {year:'2026', text:'活动', group:'campus'});
const preferences = validatePreferences({ pins: ['album:1','album:99','group:campus','group:hidden'],
  recentItems: [{id:1,visitedAt:1},{id:1},{id:99}], colors:{campus:'#fafafa',hidden:'#ffffff'}, dismissed:[1,99] },groups,ids);
assert.deepEqual(preferences.pins,['album:1','group:campus']);
assert.deepEqual(preferences.recentItems,[{id:1,visitedAt:1}]);
assert.deepEqual(preferences.colors,{campus:'#fafafa'});
assert.equal(Object.hasOwn(preferences, 'dismissed'), false, 'retired suggestion preferences are ignored');
const shortcuts = validatePreferences({
  pins: ['album:76', 'shared-folder:12', 'shared-folder:13'],
  sharedFolderLocations: { 12: 'campus', 13: 'campus', 14: 'hidden', 15: 'smart', 16: null, 17: null },
}, [...groups, { id: 'smart', kind: 'smart' }], new Set([76]), new Set([12, 14, 15, 16]));
assert.deepEqual(shortcuts.pins, ['album:76', 'shared-folder:12']);
assert.deepEqual(shortcuts.sharedFolderLocations, { 12: 'campus', 16: null });
assert.deepEqual(validatePreferences(shortcuts, groups, new Set(), new Set()), { pins: [], recentItems: [], colors: {} },
  'Revoked shares cannot be read back through saved pins or folder locations');

// Route integration with isolated SQL doubles: no production database is used.
const shared = { state: { groups }, revision: 2 };
const personal = { state: { ...preferences, dismissed: [1] }, revision: 4 };
const calls = [];
let committed = false, rolledBack = false;
let readSnapshot;
let concurrentCatalog = false;
let catalogIds = [1,2,3];
const db = { async query(sql, params) {
  calls.push({sql,params});
  if(sql.startsWith('SET TRANSACTION ISOLATION LEVEL'))return [{}];
  if (/^\s*SELECT (?:s\.project_id AS projectId|link\.project_id AS projectId|fs\.source_folder_id AS folderId)/.test(sql)) return [[]];
  if(sql.startsWith('INSERT'))return [{}];
  if(sql.startsWith('SELECT p.id')) {
    assert(sql.includes('p.organization_id = ? AND p.unit_id = ?'));
    const full = sql.includes('p.name');
    const scoped = sql.includes('photographer_id = ?');
    if (scoped) assert.equal(sql.match(/photographer_id = \?/g).length, 2);
    assert.deepEqual(params, full ? (scoped ? [7,12,7,12,7,9] : [7,7,7,9]) : [7,9]);
    const rows=(sql.includes('p.name') ? readSnapshot.ids : catalogIds).map(id=>({id,createdAt:'2026-10-01'}));
    if(concurrentCatalog && sql.includes('p.name')) {
      concurrentCatalog=false;catalogIds.push(4);
      shared.state={groups:[{...groups[0],projectIds:[1,2,4]}]};shared.revision=3;
    }
    return [rows];
  }
  if(sql.includes('SELECT state, revision FROM album_desktop_workspaces'))return [[sql.includes('FOR UPDATE') ? shared : readSnapshot.shared]];
  if(sql.includes('SELECT state, revision FROM album_desktop_users'))return [[sql.includes('FOR UPDATE') ? personal : readSnapshot.personal]];
  if(sql.startsWith('UPDATE album_desktop_workspaces')){assert.deepEqual(params.slice(1),[7,9]);return [{}];}
  if(sql.startsWith('UPDATE album_desktop_users')){assert.deepEqual(params.slice(1),[12,7,9]);return [{}];}
  throw new Error('Unexpected SQL '+sql);
}, async beginTransaction(){readSnapshot=structuredClone({shared,personal,ids:catalogIds});},async commit(){committed=true},async rollback(){rolledBack=true},release(){} };
const stub=(name,exports)=>{require.cache[require.resolve(name)]={id:require.resolve(name),filename:require.resolve(name),loaded:true,exports};};
stub('../db',{pool:{...db,async getConnection(){return db}}});
stub('../lib/permissions',{requirePermission:()=> (req,res,next)=>{req.user={id:12,organization_id:7,role:'admin'};next()}});
stub('../lib/media_access',{buildMediaUrl:value=>value});
stub('../lib/shared_albums',{listSharedAlbums:async()=>[]});
stub('../lib/folder_shares',{listFolderShares:async()=>[],syncFolderShares:async()=>{}});
stub('../lib/workspace_access',{
  resolveWorkspace:async req=>({enabled:req.get('x-test-legacy')!=='1',userId:12,orgId:7,unitId:9,
    userRole:req.get('x-test-account-role') || 'admin',collegeAdmin:req.get('x-test-college-admin')==='1',role:req.get('x-test-role') || 'editor',
    ownPhotosOnly:req.get('x-test-own-photos')==='1'}),
  projectListScope:()=>({sql:'p.unit_id = ?',params:[9]}),
  metadataEditScope:workspace=>workspace.collegeAdmin?'organization':workspace.role==='manager'?'unit':'own',
  unitRoleAllows:(role,action)=>action==='manage'?role==='manager':['editor','manager'].includes(role),sendWorkspaceError:()=>false,
});
const express=require('express');const app=express();app.use(express.json());app.use('/desktop',require('../routes/album_desktop'));
const server=app.listen(0,'127.0.0.1',async()=>{
 try{
  const endpoint=`http://127.0.0.1:${server.address().port}/desktop/state`;
  const put=(body,headers={})=>fetch(endpoint,{method:'PUT',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const ok=await put({groups,preferences:{...preferences,dismissed:[1]},workspaceRevision:2,userRevision:4});
  assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{workspaceRevision:3,userRevision:5});assert(committed);
  const savedPreferences=JSON.parse(calls.find(call=>call.sql.startsWith('UPDATE album_desktop_users')).params[0]);
  assert.deepEqual(savedPreferences,preferences,'legacy suggestion fields must not be written by the API');
  const count=calls.filter(c=>c.sql.startsWith('UPDATE')).length;
  assert.equal((await put({groups:[],workspaceRevision:2,canDeleteFolders:true})).status,403,'ordinary editors must not delete folders by omitting them from a full-state save');
  assert.equal(calls.filter(c=>c.sql.startsWith('UPDATE')).length,count,'denied folder deletion must not write shared or personal state');
  const desktop=await(await fetch(endpoint.replace('/state',''))).json();
  assert.deepEqual(desktop.preferences,preferences,'legacy suggestion fields must not be exposed by the API');
  assert.deepEqual(personal.state.dismissed,[1],'reading desktop state must not migrate stored data');
  assert.equal(desktop.canOrganize,true);assert.equal(desktop.canDeleteFolders,false);
  assert.equal((await fetch(endpoint.replace('/state',''),{headers:{'x-test-own-photos':'1'}})).status,200);
  assert(calls.some(call=>call.sql.includes('photographer_id = ?')),'own-only catalog must filter covers and counts');
  assert.equal((await put({groups:[],workspaceRevision:2},{'x-test-role':'manager'})).status,200);
  assert.equal((await put({groups:[],workspaceRevision:2},{'x-test-college-admin':'1'})).status,200);
  assert.equal((await put({groups:[],workspaceRevision:2},{'x-test-legacy':'1','x-test-account-role':'editor'})).status,403);
  assert.equal((await put({groups:[],workspaceRevision:2},{'x-test-legacy':'1','x-test-account-role':'superadmin'})).status,200);
  const afterAdminWrites=calls.filter(c=>c.sql.startsWith('UPDATE')).length;
  assert.equal((await put({groups,workspaceRevision:1})).status,409);assert(rolledBack);
  assert.equal(calls.filter(c=>c.sql.startsWith('UPDATE')).length,afterAdminWrites);
  assert.equal((await put({groups,workspaceRevision:2},{'x-test-role':'member'})).status,403);
  assert.equal((await put({preferences,userRevision:4},{'x-test-role':'member'})).status,200);
  assert.equal((await put({groups:[{id:'foreign',name:'越权',projectIds:[99]}],workspaceRevision:2})).status,403);
  assert.equal((await put({preferences,userRevision:4,scope:{userId:99,organizationId:7,unitId:9}})).status,409);
  shared.state = { groups: branch };
  const beforeNestedDelete=calls.filter(c=>c.sql.startsWith('UPDATE')).length;
  assert.equal((await put({groups:branch.slice(0,-1),workspaceRevision:2})).status,403,'deleting a nested folder must also require manager access');
  assert.equal((await put({groups:[{id:'replacement',name:'Replacement'}],workspaceRevision:2})).status,403,'replacing all folder IDs must not bypass deletion authorization');
  assert.equal((await put({groups:branch.slice(0,-1),preferences:{pins:[]},workspaceRevision:2,userRevision:4})).status,403);
  assert.equal(calls.filter(c=>c.sql.startsWith('UPDATE')).length,beforeNestedDelete);
  const legacyGroups = branch.map(({ parentId, ...group }) => group);
  assert.equal((await put({groups:legacyGroups,workspaceRevision:2})).status,200);
  const savedTree = JSON.parse(calls.filter(call=>call.sql.startsWith('UPDATE album_desktop_workspaces')).at(-1).params[0]).groups;
  assert.equal(savedTree[4].parentId,'folder-3','legacy clients must not flatten saved folders');
  const writeCount=calls.filter(call=>call.sql.startsWith('UPDATE')).length;
  assert.equal((await put({groups:[...branch,{id:'overflow',name:'Too deep',parentId:'folder-4'}],workspaceRevision:2})).status,400);
  assert.equal(calls.filter(call=>call.sql.startsWith('UPDATE')).length,writeCount);
  shared.state={groups};shared.revision=2;concurrentCatalog=true;
  const beforeRace=calls.length;
  const snapshot=await(await fetch(endpoint.replace('/state',''))).json();
  assert.equal(snapshot.workspaceRevision,2,'catalog and folder revisions must use the same snapshot');
  assert(calls.slice(beforeRace).some(call=>call.sql==='SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'));
  assert.equal((await put({groups:snapshot.groups,workspaceRevision:snapshot.workspaceRevision})).status,409);
  assert.deepEqual(shared.state.groups[0].projectIds,[1,2,4],'stale rename must not drop a concurrent album assignment');
  console.log('PASS: desktop validation, scope isolation, personal preferences, revisions, permissions and rollback');
 }catch(error){console.error(error);process.exitCode=1}finally{server.close();}
});
