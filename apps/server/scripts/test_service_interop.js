const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const express = require('express');
const { checkPhotoStory } = require('../lib/photostory');
const { libraryConfig } = require('../lib/library_policy');
const { createLibraryRouter } = require('../routes/library');
const { createOidcClient } = require('../lib/oidc_client');
const { issuer, story, service, serviceIssuerFixture } = require('./fixtures/service_issuer');

const env = { OIDC_ISSUER:issuer, OIDC_CLIENT_ID:'mamage', OIDC_CLIENT_SECRET:'fixture-secret',
  REQUEST_LOGS:'0', MAMAGE_LIBRARY_GATEWAY:'127.0.0.1', MAMAGE_LIBRARY_SERVICES:JSON.stringify([service]) };

test('only explicitly bound service accounts can use the library', () => {
  const valid = libraryConfig(env);
  assert.equal(valid.clients.get(service.name).workspaces,'*');
  for (const bad of ['', 'http://example.test/realms/test', issuer+'?x=1']) {
    assert.equal(libraryConfig({...env,OIDC_ISSUER:bad}),null);
  }
  for (const other of [{keycloak:null}, {keycloak:{azp:'story-fixture'}}, {keycloak:{sub:'unbound'}},
    {keycloak:{...service.keycloak,extra:1}}, {tokenSha256:'0'.repeat(64)}, {peers:'0.0.0.0/0'}, {workspaces:[]}]) {
    assert.equal(libraryConfig({...env,MAMAGE_LIBRARY_SERVICES:JSON.stringify([{...service,...other}])}),null);
  }
  const duplicate = {...service,name:'extra',workspaces:[1]};
  assert.equal(libraryConfig({...env,MAMAGE_LIBRARY_SERVICES:JSON.stringify([service,duplicate])}),null);
});

async function endpoint(t, oidc, settings = env) {
  const app = express();
  const charges = [];
  app.use('/library',createLibraryRouter({env:settings,oidc,db:{query:async()=>[[]]},store:{},
    limiter:{ async take(name) { charges.push(name); return {allowed:true}; } }}));
  const server = app.listen(0,'127.0.0.1');
  t.after(() => server.close());
  await once(server,'listening');
  return {
    charges,
    call:(token, method = 'GET', peer = service.peers) => fetch('http://127.0.0.1:'+server.address().port+'/library/identity',
      {method,headers:{ 'X-MaMage-Client-IP':peer, 'X-Forwarded-For':service.peers, Authorization:'Bearer '+token }})
  };
}

test('Story → MaMage checks peer, signature, subject, service audience and read-only identity', async t => {
  const {sign,oidc,calls} = serviceIssuerFixture();
  const {call,charges} = await endpoint(t,oidc);
  const token = sign({aud:['account','mamage-library']});
  assert.equal((await call(token,'GET','10.5.1.3')).status,401);
  assert.equal(calls.length,0);
  const [a,b] = await Promise.all([call(token),call(token)]);
  assert.equal(a.status,200);
  assert.equal(b.status,200);
  assert.match(a.headers.get('Cache-Control'),/no-store/);
  assert.deepEqual(await a.json(),{ name:'svc:story-fixture',service_account_azp:'story-fixture',
    is_service_account:true, isAdmin:false, readOnly:true });
  assert.equal((await call(token,'POST')).status,405);
  const future = Math.floor(Date.now()/1000)+90;
  for (const invalid of [sign({azp:'other'}),sign({sub:'person-id'}),sign({aud:'story-api'}),
    sign({iss:issuer+'-other'}),sign({typ:'ID'}),sign({nbf:future}),sign({iat:future}),
    sign({exp:1}),sign({},{noTimestamp:true}),sign({},{keyid:'unknown'}),
    serviceIssuerFixture().sign(),'not-a-jwt','invalid.jwt.format']) {
    const rejected = await call(invalid);
    assert.equal(rejected.status,401);
    assert.deepEqual(await rejected.json(),{error:'UNAUTHORIZED'});
  }
  assert.equal(calls.length,2);
  assert.ok(calls.every(c => c.options.redirect === 'error' && !c.options.headers));
  assert.deepEqual(charges,['photostory','photostory']);
});

test('only the designated machine on its fixed peer can use the Keycloak account audience', async t => {
  const {sign,oidc} = serviceIssuerFixture();
  const second = {...service,name:'second',keycloak:{azp:'another',sub:'other-service'}};
  const settings = {...env,MAMAGE_LIBRARY_SERVICES:JSON.stringify([service,second]),
    MAMAGE_LIBRARY_ACCOUNT_AZP:service.keycloak.azp};
  const {call,charges} = await endpoint(t,oidc,settings);
  const token = sign({aud:'account'});
  const response = await call(token);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{name:'svc:story-fixture',service_account_azp:'story-fixture',
    is_service_account:true,isAdmin:false,readOnly:true});
  assert.equal((await call(sign({aud:['account']}))).status,200);
  assert.equal((await call(token,'POST')).status,405);
  assert.equal((await call(token,'GET','10.5.1.3')).status,401);
  for (const other of [second.keycloak,{sub:'ordinary-user'},{azp:'another'},{typ:'ID'},
    {exp:1},{iss:issuer+'-other'},{aud:undefined},{aud:'unrelated'},{aud:['unrelated','account']}]) {
    assert.equal((await call(sign({aud:'account',...other}))).status,401);
  }
  assert.equal((await call(serviceIssuerFixture().sign({aud:'account'}))).status,401);
  assert.equal((await call(sign({...second.keycloak,aud:['account','mamage-library']}))).status,200);
  assert.deepEqual(charges,['photostory','photostory','second']);
  const strict = await endpoint(t,oidc);
  assert.equal((await strict.call(token)).status,401);
});

test('identity diagnostics distinguish rejection causes without logging credentials or claims', async t => {
  const lines = [];
  t.mock.method(console,'info',(...args) => lines.push(args.join(' ')));
  const {sign,oidc} = serviceIssuerFixture();
  const {call} = await endpoint(t,oidc,{...env,MAMAGE_LIBRARY_IDENTITY_LOGS:'1'});
  for (const [claims,reason] of [[{aud:'account'},'audience'],[{iss:issuer+'/wrong'},'issuer'],
    [{sub:'private-subject'},'subject'],[{azp:'other-client'},'client'],[{exp:1},'expired']]) {
    const response = await call(sign(claims));
    assert.deepEqual(await response.json(),{error:'UNAUTHORIZED'});
    assert.deepEqual(lines.splice(0),['[library] /identity 401 '+reason]);
  }
  assert.equal((await call(serviceIssuerFixture().sign())).status,401);
  assert.equal((await call(sign(),'GET','10.5.1.3')).status,401);
  assert.equal((await call(sign())).status,200);
  assert.deepEqual(lines,['[library] /identity 401 signature','[library] /identity 401 peer',
    '[library] /identity 200 matched']);
});

test('SSO outages do not expose upstream data or grant access', async t => {
  const oidc = createOidcClient({ request:async () => { throw Error('private upstream details'); } });
  const {call} = await endpoint(t,oidc);
  const failed = await call(serviceIssuerFixture().sign());
  assert.equal(failed.status,503);
  assert.deepEqual(await failed.json(),{error:'IDENTITY_UNAVAILABLE'});
});

const machine = {id:0,name:'svc:mamage',isAdmin:false,is_service_account:true,service_account_azp:'mamage'};
test('MaMage → Story only sends a verified service token to the fixed identity endpoint', async () => {
  const f = serviceIssuerFixture();
  const token = f.sign({azp:'mamage',sub:'service-mamage',aud:'story-api'});
  f.grant = () => Response.json({token_type:'Bearer',access_token:token});
  f.identity = () => Response.json(machine);
  for (const auth of ['client_secret_basic','client_secret_post']) {
    f.calls.length = 0;
    const result = await checkPhotoStory({ env:{...env,OIDC_CLIENT_AUTH:auth},request:f.request });
    assert.deepEqual(result,{ok:true,stage:'story',status:200,name:'svc:mamage'});
    assert.deepEqual(f.calls.map(c=>c.url),[issuer+'/.well-known/openid-configuration',issuer+'/token',issuer+'/keys',story]);
    assert.ok(f.calls.every(c=>c.options.redirect==='error' && c.options.signal));
    const post = f.calls[1].options, get = f.calls[3].options;
    const form = new URLSearchParams(post.body);
    assert.equal(post.method,'POST');
    assert.equal(form.get('grant_type'),'client_credentials');
    if (auth === 'client_secret_basic') assert.match(post.headers.Authorization,/^Basic /);
    else assert.equal(form.get('client_secret'),env.OIDC_CLIENT_SECRET);
    assert.equal(get.method,'GET');
    assert.equal(get.headers.Authorization,'Bearer '+token);
    assert.equal(get.body,undefined);
    assert.ok(!JSON.stringify(get).includes(env.OIDC_CLIENT_SECRET));
  }
});

test('the operator check only uses account tokens from the pinned MaMage service account', async () => {
  const f = serviceIssuerFixture();
  const settings = {...env,MAMAGE_PHOTOSTORY_ACCOUNT_SUB:'service-mamage'};
  const check = claims => {
    const access_token = f.sign({azp:'mamage',sub:'service-mamage',aud:'account',...claims});
    f.grant = () => Response.json({token_type:'bearer',access_token});
    return checkPhotoStory({env:settings,request:f.request});
  };
  f.identity = () => Response.json(machine);
  assert.equal((await check({})).ok,true);
  assert.equal((await check({aud:'story-api'})).ok,true);
  for (const invalid of [{sub:'person'},{azp:'other'},{aud:'unrelated'},{aud:['account','unrelated']},
    {sub:'another',aud:'story-api'},{aud:undefined},{exp:1}]) {
    assert.equal((await check(invalid)).stage,'verify');
  }
  assert.equal(f.calls.filter(c=>c.url===story).length,2);
});

test('outgoing check stops at failed grants and misdirected tokens, rejects human or admin identities', async () => {
  const f = serviceIssuerFixture();
  const check = () => checkPhotoStory({env,request:f.request});
  assert.equal((await checkPhotoStory({env:{...env, OIDC_ISSUER:'https://other.invalid'},request:f.request})).stage,'config');
  assert.equal(f.calls.length,0);
  f.grant = () => Response.json({error:'unauthorized_client',error_description:'private'},{status:401});
  assert.deepEqual(await check(),{ok:false,stage:'sso',status:401,error:'CLIENT_GRANT_DENIED'});
  for (const access_token of [f.sign(),f.sign({azp:'mamage',aud:'account'}),f.sign({aud:'story-api'})]) {
    f.grant = () => Response.json({token_type:'bearer',access_token});
    assert.equal((await check()).stage,'verify');
  }
  assert.ok(!f.calls.some(c=>c.url===story));
  f.grant = () => Response.json({token_type:'bearer',access_token:f.sign({azp:'mamage',aud:'story-api'})});
  for (const wrong of [{id:1},{isAdmin:true},{name:'person'},{is_service_account:false},{service_account_azp:'other'}]) {
    f.identity = () => Response.json({...machine,...wrong});
    assert.equal((await check()).error,'UNEXPECTED_IDENTITY');
  }
  f.identity = () => Response.json({detail:'private'},{status:403});
  assert.deepEqual(await check(),{ok:false,stage:'story',status:403,error:'IDENTITY_REQUEST_FAILED'});
  f.metadata.token_endpoint = 'https://other.invalid/token';
  assert.equal((await check()).stage,'sso');
  assert.ok(!f.calls.some(c=>c.url.startsWith('https://other.invalid')));
});
