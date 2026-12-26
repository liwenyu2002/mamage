const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createIamAuthRouter } = require('../routes/auth_iam');
const { createOidcAuthRouter } = require('../routes/auth_oidc');
const { sha256 } = require('../lib/iam_protocol');
const { createSharedStore } = require('../lib/shared_runtime_state');

process.env.IAM_ACCOUNT_GUARD = '1';

const config = {
  loginReady:true, publicOrigin:'https://photos.example.test', sourceKey:'oidc-fixture',
  flowKey:'fixture-login', profileLoginMatching:false, orgId:2
};
const account = {id:7,role:'photographer'};
const secret = 'fixture-auth-signing-secret';
const browser = 'b'.repeat(43), code = 'c'.repeat(43);
const accountStateQuery = 'SELECT disabled, session_version, media_revoked_before FROM iam_user_state WHERE user_id = ?';
const principalQuery = 'SELECT id, role FROM users WHERE id = ?';
const boundUserQuery = 'SELECT id, role, organization_id FROM users WHERE id = ? LIMIT 1';
const bindingQuery = 'SELECT user_id FROM iam_login_identities WHERE source_key = ? AND subject_id = ?';

async function serve(router, run) {
  const app = express();
  app.use(router);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    return await run('http://127.0.0.1:'+server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function fixture(kind, entry, query) {
  const store = createSharedStore('auth-fixture', {enabled:false});
  await store.set(sha256(code), {
    sourceKey:config.sourceKey, flowKey:config.flowKey, browserHash:sha256(browser),
    returnTo:'/workspace', expiresAt:Date.now()+60000, ...entry
  });
  return {
    options:{config:() => config, store, db:{query}, secret:() => secret},
    cookie:'__Host-mamage_'+kind+'='+browser
  };
}

test('IAM and OIDC handoff use the same session lookup without requiring the organization column', async () => {
  for (const [kind, createRouter] of [['iam',createIamAuthRouter], ['oidc',createOidcAuthRouter]]) {
    for (const scenario of ['allowed','revoked','missing']) {
      const queries = [];
      const { options, cookie } = await fixture(kind, {kind:'handoff',userId:account.id,version:4}, async (sql, params) => {
        assert.deepEqual(params, [account.id]);
        queries.push(sql);
        if (sql === accountStateQuery) return [[{disabled:false,session_version:scenario === 'revoked' ? 5 : 4}]];
        assert.equal(sql, principalQuery);
        return [scenario === 'missing' ? [] : [account]];
      });
      await serve(createRouter(options), async base => {
        const res = await fetch(base+'/session', {method:'POST', headers:{
          origin:config.publicOrigin, cookie, 'content-type':'application/json'
        }, body:JSON.stringify({code})});
        const data = await res.json();
        if (scenario === 'allowed') {
          assert.equal(res.status, 200);
          const claims = jwt.verify(data.token, secret);
          assert.deepEqual({id:claims.id,role:claims.role,iav:claims.iav}, {...account,iav:4});
          assert.equal(data.returnTo, '/workspace');
          assert.deepEqual(queries, [accountStateQuery,principalQuery,accountStateQuery]);
        } else if (scenario === 'revoked') {
          assert.equal(res.status, 401);
          assert.equal(data.error, 'ACCOUNT_SESSION_REVOKED');
          assert.deepEqual(queries, [accountStateQuery]);
        } else {
          assert.equal(res.status, 403);
          assert.equal(data.error, kind.toUpperCase()+'_ACCOUNT_NOT_AUTHORIZED');
          assert.deepEqual(queries, [accountStateQuery,principalQuery]);
        }
      });
    }
  }
});

test('OIDC binding-only login uses the verified source and subject and retains the organization check', async () => {
  const subject = 'verified/subject';
  const client = {
    discovery:async () => ({}), exchangeCode:async () => ({}),
    verifyIdToken:async () => ({sub:subject}), userinfo:async () => ({sub:subject})
  };
  for (const [scenario, linked, redirect] of [
    ['unbound',null,/oidc_error=IAM_ACCOUNT_LINK_REQUIRED$/],
    ['removed',null,/oidc_error=IAM_ACCOUNT_LINK_INVALID$/],
    ['other organization',{...account,organization_id:3},/oidc_error=IAM_ACCOUNT_LINK_INVALID$/],
    ['matching organization',{...account,organization_id:'2'},/oidc_code=[\w-]{43}$/]
  ]) {
    const queries = [];
    const { options, cookie } = await fixture('oidc', {kind:'oauth'}, async (sql, params) => {
      queries.push(sql);
      if (sql === bindingQuery) {
        assert.deepEqual(params, [config.sourceKey,subject]);
        return [scenario === 'unbound' ? [] : [{user_id:account.id}]];
      }
      assert.deepEqual(params, [account.id]);
      if (sql === boundUserQuery) return [linked ? [linked] : []];
      assert.equal(sql, accountStateQuery);
      return [[{disabled:false,session_version:4}]];
    });
    await serve(createOidcAuthRouter({...options,client}), async base => {
      const response = await fetch(base+'/callback?code=fixture&state='+code, {headers:{cookie},redirect:'manual'});
      assert.equal(response.status, 302);
      assert.match(response.headers.get('location'), redirect);
    });
    if (scenario === 'unbound') assert.deepEqual(queries, [bindingQuery]);
    else if (!linked || linked.organization_id === 3) assert.deepEqual(queries, [bindingQuery,boundUserQuery]);
    else assert.deepEqual(queries, [bindingQuery,boundUserQuery,accountStateQuery]);
  }
});
