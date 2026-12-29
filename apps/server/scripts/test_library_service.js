const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { Readable, PassThrough } = require('node:stream');
const express = require('express');

if (process.env.NODE_ENV !== 'test' || !String(process.env.DB_NAME).endsWith('_workspace_test')) {
  throw Error('Use npm run test:workspace:isolated -- test_library_service');
}
const { pool } = require('../db');
const { createLibraryRouter } = require('../routes/library');
const { recentDownloads, prune } = require('../lib/queries/library_audit');
const { main:queryAudit } = require('./library_audit');
const storage = require('../lib/cos_storage');
const { issuer, service, serviceIssuerFixture } = require('./fixtures/service_issuer');

async function main() {
  const conn = await pool.getConnection();
  const servers = [];
  const insert = async (sql, args) => (await conn.query(sql, args))[0].insertId;
  const key = () => randomBytes(32).toString('base64url');
  const secret = key(), allSecret = key();
  const client = (name, token, workspaces) => ({ name, tokenSha256: createHash('sha256').update(token).digest('hex'),
    peers:'10.5.1.2', workspaces });
  const reads = [];
  const store = { ...storage, async getObject(object) {
    reads.push(object);
    return { Body:Readable.from([Buffer.from('photo bytes')]), ContentType:'image/jpeg', ContentLength:11 };
  } };
  const serve = async (services, extra = {}) => {
    const app = express();
    const env = services ? { REQUEST_LOGS:'0', MAMAGE_LIBRARY_GATEWAY:'127.0.0.1', OIDC_ISSUER:issuer,
      MAMAGE_LIBRARY_SERVICES:JSON.stringify(services) } : {};
    app.use('/api/integrations/library/v1', createLibraryRouter({ env, db:conn, store, ...extra }));
    const server = app.listen(0,'127.0.0.1');
    servers.push(server);
    await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/integrations/library/v1';
    return (path, token = secret, options = {}) => fetch(base + path, { method:options.method || 'GET',
      headers:{ ...(token && { Authorization:'Bearer ' + token }), 'X-MaMage-Client-IP':'10.5.1.2', ...options.headers } });
  };
  try {
    await conn.beginTransaction();
    const org = await insert('INSERT INTO organizations (name,slug) VALUES (?,?)', ['API test',key()]);
    const org2 = await insert('INSERT INTO organizations (name,slug) VALUES (?,?)', ['Other',key()]);
    const unit = (organization, name) => insert('INSERT INTO organization_units (organization_id,name,slug) VALUES (?,?,?)',[organization,name,key()]);
    const w = await unit(org,'校内'), other = await unit(org,'其他'), foreign = await unit(org2,'另一个组织');
    const album = (workspace,name, tags = null) => insert('INSERT INTO projects (uuid,organization_id,unit_id,name,tags,description) VALUES (UUID(),?,?,?,?,?)',
      [org,workspace,name,tags,'社团活动']);
    const a = await album(w,'棋艺交流'), empty = await album(w,'空相册'), blocked = await album(w,'内部项目','禁止外发');
    const personal = await album(w,'私人');
    const owner = await insert("INSERT INTO users (student_no,name,role,organization_id) VALUES (?,?,'photographer',?)",[key().slice(0,12),'Tester',org]);
    await conn.query('UPDATE projects SET restricted_to_user_id=? WHERE id=?',[owner,personal]);
    const photo = (workspace, albumId, title, tags = [], source = null) => insert(
      'INSERT INTO photos (uuid,organization_id,unit_id,project_id,title,tags,source_attribution,url) VALUES (UUID(),?,?,?,?,?,?,?)',
      [org,workspace,albumId,title,JSON.stringify(tags),source && JSON.stringify(source),'uploads/units/'+workspace+'/'+key()+'.jpg']);
    const p1 = await photo(w,a,'林间合影',['合影']), p2 = await photo(w,a,'对弈');
    const hidden = [await photo(w,blocked,'限制'), await photo(w,personal,'私有'), await photo(w,a,'禁止',['仅限内部']),
      await photo(w,a,'副本',[],{type:'copy',shareId:2}), await photo(w,a,'脱敏',['人脸打码']),
      await photo(w,a,'待审核',['需脱敏']), await photo(w,await album(w,'审核中','待打码'),'受限相册'),
      await photo(other,await album(other,'第二小组'),'另一个组')];
    const original = client('reader',secret,[w]);
    const all = client('catalog',allSecret,'*');
    const { sign, oidc } = serviceIssuerFixture();
    const story = sign();
    const call = await serve([original,all,service],{oidc});
    const root = '/workspaces/' + w;
    const audit = async (response, outcome) => {
      const requestId = response.headers.get('x-mamage-request-id');
      assert.match(requestId || '', /^[a-f0-9-]{36}$/);
      for (let i=0; i<100; i++) {
        const [rows] = await conn.query('SELECT * FROM library_transfer_audit WHERE request_id=?',[requestId]);
        if (rows[0]?.outcome === outcome) {
          assert.equal(rows.length,1);
          assert.equal(rows[0].finished_at == null, outcome === 'started');
          return rows[0];
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('Missing library audit outcome ' + outcome);
    };
    const account = sign({aud:'account'});
    const rejected = await call('/identity',account);
    assert.equal(rejected.status,401);
    const rejectedAudit = await audit(rejected,'denied');
    assert.equal(rejectedAudit.service_name,null);
    assert.equal(rejectedAudit.http_status,401);
    assert.equal(rejectedAudit.operation,'identity');
    const compatible = await serve([service],{oidc,env:{
      REQUEST_LOGS:'0', OIDC_ISSUER:issuer, MAMAGE_LIBRARY_GATEWAY:'127.0.0.1',
      MAMAGE_LIBRARY_SERVICES:JSON.stringify([service]), MAMAGE_LIBRARY_ACCOUNT_AZP:service.keycloak.azp
    }});
    const results = await compatible(root+'/search?q=社团%20对弈',account);
    assert.equal(results.status,200);
    assert.deepEqual((await results.json()).photos.map(x=>x.id),[p2]);
    const searchAudit = await audit(results,'completed');
    assert.equal(searchAudit.operation,'search');
    assert.equal(searchAudit.service_name,service.name);
    assert.equal(searchAudit.client_id,service.keycloak.azp);
    assert.equal(searchAudit.peer_ip,'10.5.1.2');
    assert.equal(searchAudit.bytes_sent,0);
    assert.equal(searchAudit.sha256,null);
    assert.doesNotMatch(JSON.stringify(searchAudit), /社团|对弈|Bearer|service-story/);
    assert.equal((await compatible(root+'/albums/'+personal,account)).status,404);
    assert.equal((await compatible(root+'/photos/'+p1,account,{method:'DELETE'})).status,405);
    const json = async (path, token) => {
      const res = await call(path,token);
      assert.equal(res.status,200, path + ' ' + await res.clone().text());
      return res.json();
    };
    for (const disabled of [undefined, [], [{...original,workspaces:[]}], [original,{...original,name:'ambiguous',workspaces:'*'}]]) {
      assert.equal((await (await serve(disabled))('/workspaces')).status,404);
    }
    for (const token of [null, key()]) assert.equal((await call('/workspaces',token)).status,401);
    assert.equal((await call('/workspaces',secret,{headers:{'X-MaMage-Client-IP':'10.5.1.3','X-Forwarded-For':'10.5.1.2'}})).status,401);
    const wrongGateway = await serve([original],{ env:{ MAMAGE_LIBRARY_GATEWAY:'10.1.1.1', MAMAGE_LIBRARY_SERVICES:JSON.stringify([original]) } });
    assert.equal((await wrongGateway('/workspaces')).status,401);
    for (const method of ['POST','PUT','PATCH','DELETE','HEAD']) {
      assert.equal((await call(root+'/photos',secret,{method})).status,405);
    }
    assert.deepEqual((await json('/workspaces')).workspaces.map(x=>x.id), [w]);
    const every = (await json('/workspaces?limit=100',allSecret)).workspaces.map(x=>x.id);
    assert.ok([w,other,foreign].every(id=>every.includes(id)));
    assert.equal((await call('/workspaces/'+other+'/photos',secret,{headers:{'X-Mamage-Unit-Id':other}})).status,404);
    assert.equal((await call('/workspaces/'+other+'/photos',allSecret)).status,200);
    const later = await unit(org2,'新工作空间');
    assert.equal((await json('/identity')).name,'svc:reader');
    assert.equal((await json('/identity',story)).name,'svc:story-fixture');
    assert.equal((await call('/identity?workspaceId=1',story)).status,400);
    assert.equal((await call('/workspaces/'+later+'/albums',story)).status,200);
    assert.equal((await call('/workspaces/'+foreign+'/photos',story)).status,200);
    assert.deepEqual((await json(root+'/albums',story)).albums.map(x=>x.id),[a,empty]);
    assert.deepEqual((await json(root+'/search?q=社团%20对弈',story)).photos.map(x=>x.id),[p2]);
    assert.equal((await call(root+'/albums/'+personal,story)).status,404);
    assert.equal((await call(root+'/photos/'+p1,sign({sub:'person'}))).status,401);
    const limited = await serve([{...service,workspaces:[w]}],{oidc});
    assert.equal((await limited('/workspaces/'+other+'/photos',story)).status,404);
    assert.equal((await call('/workspaces/'+later+'/albums',allSecret)).status,200);
    assert.equal((await call('/workspaces/'+later+'/albums',secret)).status,404);
    assert.deepEqual((await json(root+'/albums')).albums.map(x=>x.id),[a,empty]);
    assert.equal((await json(root+'/albums/'+a)).name,'棋艺交流');
    assert.equal((await call(root+'/albums/'+personal)).status,404);
    assert.equal((await call(root+'/albums/'+blocked)).status,404);
    assert.deepEqual((await json(root+'/albums?after='+a)).albums.map(x=>x.id),[empty]);
    assert.equal((await json(root+'/search?q=private')).photos.length,0);
    assert.equal((await json(root+'/search?q=私有')).photos.length,0);
    const page1 = await json(root+'/photos?limit=1');
    assert.equal(page1.nextCursor,p1);
    assert.deepEqual((await json(root+'/photos?after='+page1.nextCursor)).photos.map(x=>x.id),[p2]);
    assert.equal((await json(root+'/photos?albumId='+empty)).photos.length,0);
    assert.equal((await json(root+'/photos/'+p1)).id,p1);
    assert.deepEqual((await json(root+'/search?q=社团%20对弈')).photos.map(x=>x.id),[p2]);
    assert.deepEqual((await json(root+'/search?q=棋艺')).photos.map(x=>x.id),[p1,p2]);
    assert.equal((await json(root+'/search?q=%25')).photos.length,0);
    for (const invalid of ['/search?q=','/photos?after=0','/photos?limit=101','/photos?albumId=2&albumId=3','/photos?unitId=12']) {
      assert.equal((await call(root+invalid)).status,400,invalid);
    }
    const payload = await json(root+'/photos');
    assert.doesNotMatch(JSON.stringify(payload), /uploads\/|photographer|source_attribution|tokenSha256|face/);
    for (const id of hidden) {
      assert.equal((await call(root+'/photos/'+id)).status,404);
      assert.equal((await call(root+'/photos/'+id+'/download',allSecret)).status,404);
      assert.equal((await call(root+'/photos/'+id+'/download',story)).status,404);
      assert.equal((await compatible(root+'/photos/'+id+'/download',account)).status,404);
    }
    assert.equal(reads.length,0);
    const downloadPath = payload.photos[0].downloadPath.replace('/api/integrations/library/v1','');
    const downloaded = await call(downloadPath,secret,{headers:{'X-MaMage-Request-Id':'spoof','X-Forwarded-For':'10.9.9.9'}});
    assert.equal(downloaded.status,200);
    assert.match(downloaded.headers.get('content-disposition'),/^attachment/);
    assert.equal(await downloaded.text(),'photo bytes');
    const success = await audit(downloaded,'completed');
    assert.deepEqual([success.service_name,success.operation,success.workspace_id,success.album_id,success.photo_id,
      success.http_status,success.bytes_sent,success.expected_bytes,success.peer_ip],
      ['reader','download',w,a,p1,200,11,11,'10.5.1.2']);
    assert.deepEqual(success.sha256,createHash('sha256').update('photo bytes').digest());
    assert(!JSON.stringify(success).includes(secret));
    assert.doesNotMatch(JSON.stringify(success),/uploads\/|spoof|photo bytes/);
    assert.equal(reads.length,1);
    assert.equal(await (await call(root+'/photos/'+p1+'/download',story)).text(),'photo bytes');
    assert.equal(await (await compatible(root+'/photos/'+p1+'/download',account)).text(),'photo bytes');
    // Verify against the real HTTP pipeline, including partially delivered 200s.
    let source;
    const live = await serve([service],{oidc,store:{...storage, async getObject(){
      return {Body:source,ContentLength:11,ContentType:'image/jpeg'};
    }}});
    for (const outcome of ['interrupted','failed']) {
      source = new PassThrough();
      source.write('first');
      const partial = await live(downloadPath,story);
      const reader = partial.body.getReader();
      assert.equal(Buffer.from((await reader.read()).value).toString(),'first');
      assert.equal((await audit(partial,'started')).photo_id,p1);
      if (outcome === 'interrupted') await reader.cancel();
      else {
        source.end();
        await assert.rejects(reader.read());
      }
      const row = await audit(partial,outcome);
      assert.equal(row.http_status,200);
      assert.equal(row.bytes_sent,5);
      assert.equal(row.expected_bytes,11);
      assert.equal(row.sha256,null);
      assert(source.destroyed);
    }
    const unavailable = await serve([service],{oidc,store:{...storage, async getObject(){
      throw Error('private upstream details');
    }}});
    const failed = await unavailable(downloadPath,story);
    assert.equal(failed.status,502);
    assert.doesNotMatch(JSON.stringify(await audit(failed,'failed')),/private upstream/);
    const absent = await serve([service],{oidc,store:{...storage, async getObject(){
      throw Object.assign(Error(), { name:'NoSuchKey' });
    }}});
    const missingFile = await absent(downloadPath,story);
    assert.equal(missingFile.status,404);
    assert.equal((await audit(missingFile,'failed')).reason,'upstream');
    await conn.query('UPDATE photos SET tags=JSON_ARRAY(?) WHERE id=?',['保密',p1]);
    const revoked = await compatible(root+'/photos/'+p1+'/download',account);
    assert.equal(revoked.status,404);
    const noFile = await audit(revoked,'denied');
    assert.deepEqual([noFile.photo_id,noFile.album_id,noFile.bytes_sent,noFile.sha256],[p1,null,0,null]);
    assert.equal((await call(root+'/photos/'+p1+'/download',story)).status,404);
    assert.equal((await call(root+'/photos/'+p1+'/download')).status,404);
    await conn.query('UPDATE photos SET url=? WHERE id=?',['uploads/units/'+other+'/file.jpg',p2]);
    assert.equal((await call(root+'/photos/'+p2+'/download')).status,404);
    assert.equal(reads.length,3);
    const recent = await recentDownloads(conn,org,p1);
    assert(recent.some(row=>row.requestId === success.request_id && row.outcome === 'completed'));
    assert(recent.some(row=>row.outcome === 'interrupted'));
    assert(recent.every(row=>row.photoId === p1 && row.workspaceId === w && row.startedAt.endsWith('Z')));
    assert.doesNotMatch(JSON.stringify(recent),/sha256|10\.5\.1\.2|peer_ip|client_id|story-fixture/);
    assert.deepEqual(await recentDownloads(conn,org2,null),[]);
    let output = '';
    const code = await queryAudit(['--request',success.request_id],
      () => ({execute:conn.execute.bind(conn), end:async()=>{}}),
      {stdout:{write:line=>{output+=line;}},stderr:process.stderr});
    assert.equal(code,0);
    const line = JSON.parse(output);
    assert.equal(line.sha256,success.sha256.toString('hex'));
    assert(Math.abs(Date.parse(line.started_at)-Date.now())<60000);
    await conn.query('UPDATE library_transfer_audit SET started_at=UTC_TIMESTAMP()-INTERVAL 91 DAY WHERE request_id=?',[success.request_id]);
    assert(!(await recentDownloads(conn,org,p1)).some(row=>row.requestId === success.request_id));
    const [reset] = await prune(conn);
    assert.equal(reset.affectedRows,1);
    const throttled = await serve([original],{ limiter:{ take:async()=>({allowed:false,retryAfterSec:5}) } });
    const response = await throttled('/workspaces');
    assert.equal(response.status,429);
    assert.equal((await audit(response,'denied')).http_status,429);
    assert.equal(response.headers.get('retry-after'),'5');
    await conn.query('UPDATE organization_units SET archived_at=NOW() WHERE id=?',[w]);
    assert.equal((await call(root+'/photos',allSecret)).status,404);
    assert.deepEqual((await json('/workspaces')).workspaces,[]);
    console.log('Read-only library service: workspace grants, search, revocation and download passed');
  } finally {
    for (const server of servers) server.close();
    await conn.rollback();
    conn.release();
    await pool.end();
  }
}
main().catch(error=>{ console.error(error); process.exitCode=1; });
