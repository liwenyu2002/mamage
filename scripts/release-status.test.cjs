const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collect, activitySummary, readStatus, describe, exitCode } = require('./release-status.cjs');

const sha = 'a'.repeat(40);
const activity = { sha, web:true, intel:true, wechat:true, cos:true,
  linked:33, archived:33, illustrated:25, partial:8, blocked:4, noJob:4, cooldownMinutes:75, searched24h:19 };
function probe({ready = 2, locked = false, window = false, config = sha, api = 'ready', data = activity} = {}) {
  const calls = [];
  const execute = (file,args,opts) => {
    calls.push([file, ...args]);
    if (file === 'curl') {
      return args.at(-1).endsWith('/api/health/ready') ? JSON.stringify({status:api})+'200' : '<!doctype html><html></html>200';
    }
    assert.equal(file,'sudo');
    assert.deepEqual(args.slice(0,5),['-n','k3s','kubectl','-n','mamage']);
    if (args[5] === 'exec') {
      assert.match(opts.input,/START TRANSACTION READ ONLY/);
      if (!data) throw Error('private database details');
      return JSON.stringify({...data, internal:'private'});
    }
    assert.equal(args[5],'get');
    if (args[6] === 'configmap') return config;
    return JSON.stringify({items:['api','web'].map(component => ({
      metadata:{name:'school-mamage-'+component, generation:4}, spec:{replicas:2},
      status:{observedGeneration:4, replicas:2, updatedReplicas:2, availableReplicas:2, readyReplicas:component === 'web' ? 2 : ready},
    }))});
  };
  const stat = file => file.endsWith('/kubernetes-release.lock') ? locked : window;
  return { status:collect(execute,stat), calls };
}

test('one read reports live replicas, origin and aggregate activity only; a cooldown is not an outage', () => {
  const {status,calls} = probe();
  assert.equal(exitCode(status),0);
  assert.match(describe(status),/API 2\/2.*Web 2\/2/);
  assert.match(describe(status),/25.*33/);
  assert.match(describe(status),/75 分钟/);
  assert.doesNotMatch(JSON.stringify(status),/private/);
  assert.ok(calls.every(call => !call.some(value => /^(apply|patch|delete|setfacl|rollout|secret)$/.test(value))));
});

test('a changing version, unready service or missing metrics must not print a clean result', () => {
  for (const options of [{config:'b'.repeat(40)}, {ready:1}, {api:'starting'}, {data:null},
    {data:{...activity,linked:'private'}}, {data:{...activity,archived:-1}}]) {
    const {status} = probe(options);
    assert.equal(exitCode(status),1);
    assert.doesNotMatch(describe(status),/private/);
  }
  for (const options of [{locked:true},{window:true}]) assert.equal(exitCode(probe(options).status),2);
});

test('querying the API pod uses a read-only transaction with rollback even on failure', async () => {
  for (const fail of [true,false]) {
    const sql = [];
    const db = {
      async query(statement) {
        sql.push(statement);
        if (sql.length === 2 && fail) throw Error('fixture');
        return [[activity]];
      },
      async rollback() { sql.push('ROLLBACK'); },
      release() { sql.push('RELEASE'); },
    };
    const pool = {async getConnection(){return db;},async end(){sql.push('END');}};
    if (fail) await assert.rejects(activitySummary(pool), /fixture/);
    else await activitySummary(pool);
    assert.equal(sql[0],'START TRANSACTION READ ONLY');
    assert.deepEqual(sql.slice(-3),['ROLLBACK','RELEASE','END']);
    for (const statement of sql.slice(1,-3)) assert.match(statement.trim(),/^SELECT\b/i);
  }
});

test('status transport is read-only and closed on malformed or failed probes', () => {
  for (const result of ['bad', null, JSON.stringify(probe().status)]) {
    let calls = 0;
    let closed = false;
    const session = {
      read(command) { calls++; assert.doesNotMatch(command,/auto-open|setfacl|apply -f/);
        if (result === null) throw Error('private payload');
        return result; },
      close() { closed = true; },
    };
    if (result?.startsWith('{')) assert.equal(exitCode(readStatus(session)),0);
    else assert.throws(() => readStatus(session), e => !e.message.includes('private'));
    assert.equal(calls,1);
    assert.equal(closed,true);
  }
});
