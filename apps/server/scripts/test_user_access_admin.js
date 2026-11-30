const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const fs = require('node:fs');
const vm = require('node:vm');
const { accountAccess, accessAdministrator, saveAccountAccess, registerUserAccessAdmin } = require('../lib/user_access_admin');

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.function('JSON_UNQUOTE', value => value);
  sql.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, email TEXT, student_no TEXT, department TEXT, role TEXT, organization_id INTEGER, active_unit_id INTEGER, created_at TEXT);
    CREATE TABLE organizations(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE organization_units(id INTEGER PRIMARY KEY, organization_id INTEGER, name TEXT, archived_at TEXT, slug TEXT);
    CREATE TABLE organization_unit_memberships(unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT, PRIMARY KEY(unit_id,user_id));
    CREATE TABLE organization_admin_grants(organization_id INTEGER, user_id INTEGER, granted_by INTEGER, PRIMARY KEY(organization_id,user_id));
    CREATE TABLE face_search_grants(organization_id INTEGER,user_id INTEGER,college_wide INTEGER,can_manage INTEGER,granted_by INTEGER);
    CREATE TABLE iam_login_identities(user_id INTEGER,subject_id TEXT,source_key TEXT);
    CREATE TABLE iam_login_pending(source_key TEXT,subject_id TEXT,claims TEXT,reason TEXT,created_at TEXT);
    CREATE TABLE role_permissions(role TEXT,permission TEXT);
    INSERT INTO role_permissions VALUES('visitor','photos.view'),('photographer','photos.view'),('admin','photos.view'),('superadmin','users.manage_roles');
    CREATE TABLE organization_access_audit(id INTEGER PRIMARY KEY,organization_id INTEGER,unit_id INTEGER,user_id INTEGER,action TEXT,resource_type TEXT,resource_id INTEGER,details TEXT);
    INSERT INTO organizations VALUES(2,'School'),(3,'Other school');
    INSERT INTO organization_units VALUES(1,2,'Media',NULL,'media'),(2,2,'Business',NULL,'business'),(3,3,'Other',NULL,'other'),(4,2,'Archived','2020','archived');
    INSERT INTO users VALUES(1,'Root','root@example.edu','root-no',NULL,'superadmin',2,1,'2026'),
      (2,'Second root','second@example.edu','second-no',NULL,'superadmin',2,1,'2026'),
      (3,'New teacher','new@example.edu','new-no',NULL,'visitor',2,NULL,'2026'),
      (4,'Other teacher','other@example.edu','other-no',NULL,'visitor',3,NULL,'2026'),
      (5,'Manager','manager@example.edu','manager-no',NULL,'admin',2,1,'2026');
    INSERT INTO organization_admin_grants VALUES(2,1,1),(2,2,1);
    INSERT INTO organization_unit_memberships VALUES(1,2,'manager',NULL),(1,5,'manager',NULL);
    INSERT INTO iam_login_identities VALUES(3,'stable-new','school-iam');
    ALTER TABLE users ADD COLUMN view_organization_photos INTEGER NOT NULL DEFAULT 0;`);
  const query = async (text, values = []) => {
    const statement = sql.prepare(text.replace(/\s+FOR UPDATE/g, ''));
    if (/^\s*SELECT/i.test(text)) return [statement.all(...values.map(value => value instanceof Date ? value.toISOString() : value))];
    const result = statement.run(...values);
    return [{ insertId: Number(result.lastInsertRowid), affectedRows: result.changes }];
  };
  const db = { query, async getConnection() { return { query, beginTransaction: async () => sql.exec('BEGIN'), commit: async () => sql.exec('COMMIT'),
    rollback: async () => { if (sql.isTransaction) sql.exec('ROLLBACK'); }, release() {} }; } };
  const body = async (userId = 3) => ({ revision: (await accountAccess(db,userId)).revision, memberships: [{unitId:1,role:'editor'},{unitId:2,role:'manager'}],collegeAdmin:false,facePermissions:{search:true,manage:true} });
  return {sql,db,body,close:()=>sql.close()};
}

test('second superadministrator can assign groups and independent face permissions with an audit', async () => {
  const f=fixture();try {
    assert.deepEqual(await accessAdministrator(f.db,2),{allowed:true,global:true,organizationId:2});
    await saveAccountAccess(f.db,2,3,await f.body());
    const after=await accountAccess(f.db,3);
    assert.equal(after.snapshot.user.active_unit_id,1);assert.equal(after.snapshot.user.role,'admin');
    assert.deepEqual(after.memberships.map(m=>({...m})),[{unitId:1,role:'editor'},{unitId:2,role:'manager'}]);
    assert.deepEqual(after.facePermissions,{search:true,manage:true});
    assert.equal(f.sql.prepare('SELECT subject_id FROM iam_login_identities WHERE user_id=3').get().subject_id,'stable-new');
    assert.equal(f.sql.prepare('SELECT user_id FROM organization_access_audit').get().user_id,2);
    const clear={revision:after.revision,memberships:[],collegeAdmin:false,facePermissions:{search:false,manage:false}};
    await saveAccountAccess(f.db,2,3,clear);
    const cleared=await accountAccess(f.db,3);assert.equal(cleared.memberships.length,0);assert.equal(cleared.snapshot.user.active_unit_id,null);
    assert.equal(cleared.snapshot.user.role,'visitor');assert.deepEqual(cleared.facePermissions,{search:false,manage:false});
  }finally{f.close();}
});

test('photo visibility is an audited independent switch with strict booleans and revision checks', async () => {
  const f = fixture();
  try {
    const before = await f.body();
    assert.equal((await accountAccess(f.db, 3)).viewOrganizationPhotos, false);
    await assert.rejects(saveAccountAccess(f.db, 2, 3, { ...before, viewOrganizationPhotos: 'false' }), { code: 'INVALID_ACCESS' });
    await assert.rejects(saveAccountAccess(f.db, 5, 3, { ...before, viewOrganizationPhotos: true }), { code: 'ACCESS_ADMIN_REQUIRED' });
    await saveAccountAccess(f.db, 2, 3, { ...before, viewOrganizationPhotos: true });
    assert.equal((await accountAccess(f.db, 3)).viewOrganizationPhotos, true);
    await assert.rejects(saveAccountAccess(f.db, 2, 3, { ...before, viewOrganizationPhotos: false }), { code: 'ACCESS_CHANGED' });
    await saveAccountAccess(f.db, 2, 3, await f.body());
    assert.equal((await accountAccess(f.db, 3)).viewOrganizationPhotos, true, 'Older clients preserve the stored switch');
    await saveAccountAccess(f.db, 2, 3, { ...await f.body(), viewOrganizationPhotos: false });
    const after = await accountAccess(f.db, 3);
    assert.equal(after.viewOrganizationPhotos, false);
    assert.equal(after.memberships.length, 2);
    const audit = JSON.parse(f.sql.prepare('SELECT details FROM organization_access_audit ORDER BY id DESC LIMIT 1').get().details);
    assert.equal(audit.before.user.view_organization_photos, 1);
    assert.equal(audit.after.user.view_organization_photos, 0);
  } finally { f.close(); }
});

test('assignment IDs reject coercible booleans, arrays and non-decimal strings', async () => {
  const f = fixture();
  try {
    for (const unitId of [true, [1], '1e0', '0x1']) {
      await assert.rejects(saveAccountAccess(f.db, 2, 3, { ...await f.body(), memberships: [{ unitId, role: 'manager' }] }),
        error => error.code === 'INVALID_MEMBERSHIPS');
    }
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM organization_access_audit').get().n, 0);
  } finally { f.close(); }
});

function legacyRoleApp(f) {
  const router = express.Router(), app = express();
  const source = fs.readFileSync(require.resolve('../routes/users'), 'utf8');
  vm.runInNewContext(source.slice(source.indexOf("router.get('/all',"), source.indexOf('const accountMerge =')), {
    router, pool: f.db, console: { error() {} }, usersDao: require('../lib/queries/users'),
    require: name => { assert.equal(name, '../lib/user_access_admin'); return require(name); },
    authMiddleware: (req, _res, next) => { req.user = { id: Number(req.get('x-test-user')), role: 'superadmin' }; next(); },
    // Simulate a permission precheck that passed before a concurrent revocation.
    requirePermission: () => (_req, _res, next) => next(),
  });
  app.use(express.json()); app.use('/users', router);
  return app;
}

async function withLegacyRoles(f, callback) {
  const server = legacyRoleApp(f).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    await callback(async (target, role, actor = 1) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/users/${target}/role`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', 'x-test-user': String(actor) }, body: JSON.stringify({ role }),
      });
      return { status: response.status, body: await response.json() };
    });
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('legacy role HTTP cannot promote account 147 or modify an existing superadministrator', async () => {
  const f = fixture();
  try {
    f.sql.exec("INSERT INTO users(id,name,role,organization_id) VALUES(147,'Restricted promotion','admin',2)");
    await withLegacyRoles(f, async patch => {
      assert.equal((await patch(147, 'superadmin')).status, 403);
      assert.equal((await patch(2, 'visitor')).status, 403);
      assert.equal((await patch(1, 'visitor')).status, 400);
      assert.equal((await patch('3junk', 'admin')).status, 400);
    });
    assert.equal(f.sql.prepare('SELECT role FROM users WHERE id=147').get().role, 'admin');
    assert.equal(f.sql.prepare('SELECT role FROM users WHERE id=2').get().role, 'superadmin');
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM organization_access_audit').get().n, 0);
  } finally { f.close(); }
});

test('legacy role HTTP rechecks actor grants in the transaction, audits updates and rolls back on failure', async () => {
  const f = fixture();
  try {
    await withLegacyRoles(f, async patch => {
      assert.equal((await patch(3, 'admin', 5)).status, 403);
      f.sql.exec('DELETE FROM organization_admin_grants WHERE user_id=2');
      assert.equal((await patch(3, 'admin', 2)).status, 403);
      assert.equal((await patch(4, 'photographer')).status, 200);
      const audit = f.sql.prepare('SELECT * FROM organization_access_audit').get();
      assert.equal(audit.user_id, 1); assert.equal(audit.organization_id, 3);
      assert.equal(JSON.parse(audit.details).before.user.role, 'visitor');
      assert.equal(JSON.parse(audit.details).after.user.role, 'photographer');
      f.sql.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON organization_access_audit BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
      assert.equal((await patch(3, 'admin')).status, 500);
      assert.equal(f.sql.prepare('SELECT role FROM users WHERE id=3').get().role, 'visitor');
    });
  } finally { f.close(); }
});

test('legacy all-users HTTP rejects non-superadmins and revoked grants despite an earlier permission precheck', async () => {
  const f = fixture();
  const server = legacyRoleApp(f).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const list = actor => fetch(`http://127.0.0.1:${server.address().port}/users/all`, { headers: { 'x-test-user': String(actor) } });
    assert.equal((await list(5)).status, 403);
    f.sql.exec('INSERT INTO organization_admin_grants VALUES(2,5,1)');
    assert.equal((await list(5)).status, 403);
    f.sql.exec('DELETE FROM organization_admin_grants WHERE user_id=2');
    assert.equal((await list(2)).status, 403);
    const response = await list(1);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).users.some(user => user.organizationId === 3));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); f.close(); }
});

test('ordinary manager, self changes, protected root and foreign groups cannot be granted',async()=>{
  const f=fixture();try {
    await assert.rejects(saveAccountAccess(f.db,5,3,await f.body()),e=>e.code==='ACCESS_ADMIN_REQUIRED');
    await assert.rejects(saveAccountAccess(f.db,2,2,await f.body(2)),e=>e.code==='SELF_ACCESS_CHANGE');
    await assert.rejects(saveAccountAccess(f.db,2,1,await f.body(1)),e=>e.code==='PROTECTED_SUPERADMIN');
    for(const unitId of [3,4,999]) await assert.rejects(saveAccountAccess(f.db,2,3,{...await f.body(),memberships:[{unitId,role:'manager'}]}),e=>e.code==='UNIT_OUTSIDE_ORGANIZATION');
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM organization_access_audit').get().n,0);
  }finally{f.close();}
});

test('college administrator cannot manage accounts; promotion and revocation are checked on each call',async()=>{
  const f=fixture();try {
    f.sql.exec('INSERT INTO organization_admin_grants VALUES(2,5,1)');
    assert.equal((await accessAdministrator(f.db,5)).allowed,false);
    await assert.rejects(saveAccountAccess(f.db,5,3,await f.body()),e=>e.code==='ACCESS_ADMIN_REQUIRED');
    f.sql.exec("UPDATE users SET role='superadmin' WHERE id=5");
    assert.equal((await accessAdministrator(f.db,5)).allowed,true);
    f.sql.exec("UPDATE users SET role='admin' WHERE id=5");
    assert.equal((await accessAdministrator(f.db,5)).allowed,false);
    f.sql.exec('DELETE FROM organization_admin_grants WHERE user_id=2');
    assert.equal((await accessAdministrator(f.db,2)).allowed,false);
  }finally{f.close();}
});

test('superadministrators can configure another school without assigning foreign groups',async()=>{
  const f=fixture();try {
    await saveAccountAccess(f.db,2,4,{...await f.body(4),memberships:[{unitId:3,role:'editor'}]});
    const after=await accountAccess(f.db,4);
    assert.equal(after.snapshot.user.organization_id,3);
    assert.equal(after.snapshot.user.active_unit_id,3);
    assert.equal(after.snapshot.faces[0].organization_id,3);
  }finally{f.close();}
});

test('extra IAM, organization and superadmin fields cannot expand an access assignment', async () => {
  const f = fixture();
  try {
    await saveAccountAccess(f.db, 2, 3, { ...await f.body(), role: 'superadmin', organization_id: 3,
      name: 'Forged identity', student_no: 'forged-no', iamLinked: false });
    const user = f.sql.prepare('SELECT * FROM users WHERE id=3').get();
    assert.equal(user.role, 'admin'); assert.equal(user.organization_id, 2);
    assert.equal(user.name, 'New teacher'); assert.equal(user.student_no, 'new-no');
    assert.equal((await accessAdministrator(f.db, 3)).allowed, false);
    assert.equal(f.sql.prepare('SELECT subject_id FROM iam_login_identities WHERE user_id=3').get().subject_id, 'stable-new');
  } finally { f.close(); }
});

test('stale revisions, invalid role, duplicate groups and face dependency fail without partial updates',async()=>{
  const f=fixture();try {
    const body=await f.body();await saveAccountAccess(f.db,1,3,body);
    await assert.rejects(saveAccountAccess(f.db,2,3,body),e=>e.code==='ACCESS_CHANGED');
    await assert.rejects(saveAccountAccess(f.db,2,3,{...await f.body(),memberships:[{unitId:1,role:'superadmin'}]}),e=>e.code==='INVALID_MEMBERSHIPS');
    await assert.rejects(saveAccountAccess(f.db,2,3,{...await f.body(),memberships:[{unitId:1,role:'editor'},{unitId:1,role:'manager'}]}),e=>e.code==='INVALID_MEMBERSHIPS');
    await assert.rejects(saveAccountAccess(f.db,2,3,{...await f.body(),facePermissions:{search:false,manage:true}}),e=>e.code==='FACE_SEARCH_REQUIRED');
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM organization_access_audit').get().n,1);
  }finally{f.close();}
});

test('database failure rolls all grants and user state back',async()=>{
  const f=fixture();try {
    const before=await accountAccess(f.db,3);
    f.sql.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON organization_access_audit BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
    await assert.rejects(saveAccountAccess(f.db,1,3,await f.body()),/synthetic failure/);
    assert.deepEqual(await accountAccess(f.db,3),before);
  }finally{f.close();}
});

test('HTTP lists pending IAM users across schools and rejects unprivileged reads and writes',async()=>{
  const f=fixture(),app=express();app.use(express.json());
  const router=express.Router();registerUserAccessAdmin(router,{db:f.db,auth:async(req,res,next)=>{req.user={id:Number(req.get('x-test-user')),organization_id:2};next();}});app.use('/users',router);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const url=`http://127.0.0.1:${server.address().port}/users`;
  try {
    const fetchAs=(path,user,options={})=>fetch(url+path,{...options,headers:{'x-test-user':String(user),'Content-Type':'application/json'}});
    assert.equal((await fetchAs('/access',5)).status,403);
    assert.equal((await fetchAs('/access?organizationId=3',2)).status,200);
    const result=await(await fetchAs('/access?status=pending',2)).json();
    assert.equal(result.users.length,1);assert.equal(result.users[0].name,'New teacher');assert.equal(result.users[0].iamLinked,true);
    assert.equal(result.organizations.length,2);assert.equal(result.units.length,2);
    assert.equal((await(await fetchAs('/access?organizationId=3',1)).json()).users[0].id,4);
    assert.equal((await fetchAs('/3/access',5,{method:'PUT',body:JSON.stringify(await f.body())})).status,403);
    assert.equal((await fetchAs('/3/access',2,{method:'PUT',body:JSON.stringify(await f.body())})).status,200);
    assert.equal((await(await fetchAs('/access?status=pending',2)).json()).users.length,0);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));f.close();}
});

test('user search finds current school IAM claims without turning unresolved identities into accounts', async () => {
  const f = fixture(), app = express(), router = express.Router();
  const now = new Date(), expired = new Date(now.getTime() - 8 * 86400000);
  const config = { loginReady: true, profileLoginMatching: true, orgId: 2, sourceKey: 'school-iam' };
  const claims = { name: '校园姓名', email: 'manager@example.edu', studentNo: '90000123', secretField: 'not returned' };
  const add = f.sql.prepare('INSERT INTO iam_login_pending VALUES (?,?,?,?,?)');
  for (const [source, subject, date] of [
    ['school-iam', 'unlinked-profile', now], ['school-iam', 'stable-new', now],
    ['previous-provider', 'other-provider', now], ['school-iam', 'expired-profile', expired],
  ]) add.run(source, subject, JSON.stringify(claims), 'IAM_ACCOUNT_MATCH_CONFLICT', date.toISOString());
  registerUserAccessAdmin(router, { db: f.db, readIamConfig: () => config,
    auth: (req, _res, next) => { req.user = { id: Number(req.get('x-test-user')), organization_id: 2 }; next(); } });
  app.use('/users', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const search = (q, extra = {}, actor = 2) => fetch(`http://127.0.0.1:${server.address().port}/users/access?` +
      new URLSearchParams({ q, ...extra }), { headers: { 'x-test-user': String(actor) } });
    const response = await search('校园姓名');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    assert.deepEqual(result.users, []);
    const expected = { name: claims.name, email: claims.email, studentNo: claims.studentNo, createdAt: now.toISOString() };
    assert.deepEqual(result.iamPending, [expected]);
    const emailSearch = await (await search(claims.email)).json();
    assert.deepEqual(emailSearch.iamPending, [expected]);
    assert.deepEqual(emailSearch.users.map(u => u.id), [5], 'Legacy account is discoverable by the claimed mailbox');
    assert.deepEqual((await (await search(claims.studentNo)).json()).iamPending, [expected]);
    for (const [q, extra] of [['%', {}], ['', {}], ['校园姓名', { organizationId: 3 }],
      ['校园姓名', { status: 'pending' }], ['校园姓名', { page: 2 }]]) {
      assert.deepEqual((await (await search(q, extra)).json()).iamPending, []);
    }
    assert.equal((await search('校园姓名', {}, 5)).status, 403);
    f.sql.prepare('INSERT INTO iam_login_identities VALUES (?,?,?)').run(5, 'unlinked-profile', 'school-iam');
    assert.deepEqual((await (await search('校园姓名')).json()).iamPending, []);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    f.close();
  }
});

test('organization management is superadmin-only, college-scoped and audited without changing access', async () => {
  const previousFlag = process.env.ORGANIZATION_UNITS_ACTIVE;
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  const f = fixture(), app = express(), router = express.Router();
  f.sql.exec("INSERT INTO organizations VALUES(4,'Legacy school'); INSERT INTO organization_admin_grants VALUES(2,5,1);");
  app.use(express.json());
  registerUserAccessAdmin(router, { db: f.db, auth: (req, res, next) => {
    if (!req.get('x-test-user')) return res.sendStatus(401);
    req.user = { id: Number(req.get('x-test-user')), organization_id: 2 };
    next();
  } });
  app.use('/users', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/users/access`;
    const create = (name, { actor = 2, organizationId = 2 } = {}) => fetch(`${base}/units`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(actor ? { 'x-test-user': String(actor) } : {}) },
      body: JSON.stringify({ organizationId, name }),
    });
    const rename = (unitId, name, organizationId = 2, actor = 2) => fetch(`${base}/units/${unitId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'x-test-user': String(actor) },
      body: JSON.stringify({ organizationId, name }),
    });
    assert.equal((await create('New group', { actor: 0 })).status, 401);
    assert.equal((await create('New group', { actor: 5 })).status, 403, 'College admins are not superadmins');
    assert.equal((await rename(1, 'New label', 2, 3)).status, 403);
    f.sql.exec("UPDATE users SET role='superadmin' WHERE id=5; DELETE FROM organization_admin_grants WHERE user_id=5;");
    assert.equal((await create('New group', { actor: 5 })).status, 403, 'Role without the required grant is not enough');
    for (const name of ['', '  ', 'two\nlines', 'x'.repeat(61), 42]) assert.equal((await create(name)).status, 400);
    assert.equal((await create('New group', { organizationId: true })).status, 400);
    assert.equal((await create('New group', { organizationId: 30 })).status, 404);
    assert.equal((await create('New group', { organizationId: 4 })).status, 409, 'Do not switch a legacy college to workspace mode by creating a first unit');
    assert.equal((await create(' Media ')).status, 409);
    assert.equal((await rename(3, 'Wrong college')).status, 404);
    assert.equal((await rename(4, 'Archived group')).status, 404);
    assert.equal((await rename(1, 'Business')).status, 409);
    const response = await create('  学生发展中心  ');
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.deepEqual(created, { id: 5, organizationId: 2, name: '学生发展中心' });
    const memberState = await accountAccess(f.db, 2);
    const renameResponse = await rename(1, ' 学生事务部 ');
    assert.equal(renameResponse.status, 200);
    assert.deepEqual(await renameResponse.json(), { id: 1, organizationId: 2, name: '学生事务部' });
    assert.equal(f.sql.prepare('SELECT slug FROM organization_units WHERE id=1').get().slug, 'media');
    assert.deepEqual(await accountAccess(f.db, 2), memberState, 'Rename preserves memberships, rights and active unit');
    assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM organization_unit_memberships WHERE unit_id=5').get().n, 0);
    assert.equal((await rename(1, '学生事务部')).status, 200);
    const get = id => fetch(`${base}?organizationId=${id}`, { headers: { 'x-test-user': '2' } }).then(res => res.json());
    const updated = await get(2);
    assert.equal(updated.canManageUnits, true);
    assert.deepEqual(updated.units, [{ id: 1, name: '学生事务部' }, { id: 2, name: 'Business' }, { id: 5, name: created.name }]);
    assert.equal((await get(4)).canManageUnits, false);
    const audit = f.sql.prepare('SELECT user_id, unit_id, action, details FROM organization_access_audit ORDER BY id').all()
      .map(row => ({ ...row, details: JSON.parse(row.details) }));
    assert.deepEqual(audit, [
      { user_id: 2, unit_id: 5, action: 'workspace.unit.create', details: { name: created.name } },
      { user_id: 2, unit_id: 1, action: 'workspace.unit.rename', details: { before: 'Media', name: '学生事务部' } },
    ]);
    process.env.ORGANIZATION_UNITS_ACTIVE = '0';
    assert.equal((await get(2)).canManageUnits, false);
    assert.equal((await create('Disabled group')).status, 503);
  } finally {
    if (previousFlag === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
    else process.env.ORGANIZATION_UNITS_ACTIVE = previousFlag;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    f.close();
  }
});
