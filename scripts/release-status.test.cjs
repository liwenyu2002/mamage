const { test } = require('node:test');
const assert = require('node:assert/strict');
const { collect, activitySummary, readStatus, describe, exitCode } = require('./release-status.cjs');

const sha = 'a'.repeat(40);
const activity = { sha, web:true, intel:true, wechat:true, cos:true,
  linked:33, archived:33, illustrated:25, partial:8, noImage:5, missingImages:9,
  cappedImages:0, cappedArticles:0, blocked:4, noJob:4, cooldownMinutes:75, searched24h:19 };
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
    {data:{...activity,linked:'private'}}, {data:{...activity,archived:-1}},
    {data:{...activity,linked:[33]}}, {data:{...activity,archived:24}}, {data:{...activity,noJob:9}},
    {data:{...activity,noImage:9}}, {data:{...activity,missingImages:-1}},
    {data:{...activity,cappedImages:10,cappedArticles:1}}, {data:{...activity,cappedImages:4,cappedArticles:4}},
    {data:{...activity,cappedImages:1,cappedArticles:2}}, {data:{...activity,cappedImages:1,cappedArticles:0}}]) {
    const {status} = probe(options);
    assert.equal(exitCode(status),1);
    assert.doesNotMatch(describe(status),/private/);
  }
  const unknown = probe({config:''}).status;
  assert.equal(exitCode(unknown),1);
  assert.doesNotMatch(describe(unknown),/版本不一致/);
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
    if (fail) await assert.rejects(activitySummary(pool, {}), /fixture/);
    else await activitySummary(pool, {});
    assert.equal(sql[0],'START TRANSACTION READ ONLY');
    assert.deepEqual(sql.slice(-3),['ROLLBACK','RELEASE','END']);
    assert.equal(sql.length,5);
    assert.match(sql[1].trim(),/^SELECT\b/i);
  }
});

test('status transport is read-only and closed on malformed or failed probes', () => {
  const valid = JSON.stringify(probe().status);
  const invalid = JSON.stringify({...probe().status, api:{settled:'false'}});
  for (const result of ['bad', null, 'null', invalid, valid]) {
    let calls = 0;
    let closed = false;
    const session = {
      read(command) { calls++; assert.doesNotMatch(command,/auto-open|setfacl|apply -f/);
        if (result === null) throw Error('private payload');
        return result; },
      close() { closed = true; },
    };
    if (result === valid) assert.equal(exitCode(readStatus(session)),0);
    else assert.throws(() => readStatus(session), e => !e.message.includes('private'));
    assert.equal(calls,1);
    assert.equal(closed,true);
  }
});

function reportFixture(t) {
  const { DatabaseSync } = require('node:sqlite');
  const { createHash } = require('node:crypto');
  const now = 1700000000000;
  t.mock.timers.enable({apis:['Date'],now});
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('SHA2', (url,bits) => url && createHash('sha'+bits).update(url).digest('hex'));
  db.function('GREATEST', {varargs:true}, (...args) => Math.max(...args));
  db.exec(`
    CREATE TABLE activity_assets(id, event_id, state, article_id, revision_id);
    CREATE TABLE activity_events(id, scope_key);
    CREATE TABLE wechat_monitor_articles(id, scope_key, current_revision_id);
    CREATE TABLE activity_intel_reviews(asset_id, intel_id, version);
    CREATE TABLE activity_intel_articles(id, scope_key, version);
    INSERT INTO activity_events VALUES (1,'scope');
    CREATE TABLE activity_history(id, event_id, asset_id, action);
    CREATE TABLE activity_article_archives(asset_id, partial, blocks);
    CREATE TABLE activity_article_archive_images(asset_id, image_key);
    CREATE TABLE activity_wechat_archive_jobs(asset_id, approval_id, state, next_run);
    CREATE TABLE runtime_state(namespace, state_key, expires_at);
    CREATE TABLE activity_web_polls(project_id, last_success);
  `);
  const connection = {
    async query(sql, params) {
      if (sql === 'START TRANSACTION READ ONLY') return;
      // Execute the report with SQLite's equivalent JSON table and binary comparison.
      const query = sql.replace(/JSON_TABLE\(COALESCE\(c.blocks,JSON_ARRAY\(\)\),[\s\S]*?\)\) AS image/, 'json_each(c.blocks) AS image')
        .replace(/image\.(kind|url|alt)\b/g, (_,key) => "json_extract(image.value,'$."+(key === 'kind' ? 'type' : key)+"')")
        .replaceAll(' AS BINARY)',' AS TEXT)');
      return [[db.prepare(query).get(...params)]];
    },
    async rollback(){}, release(){},
  };
  const summary = () => activitySummary({async getConnection(){return connection;},async end(){}}, {});
  return {db,summary,now};
}

test('only the current approval counts, while old blocks still cool the whole queue', async t => {
  const {db,summary,now} = reportFixture(t);
  db.exec(`
    INSERT INTO activity_assets(id,event_id,state) VALUES (1,1,'linked'),(2,1,'linked'),(3,1,'linked'),(4,1,'linked'),
      (5,1,'linked'),(6,1,'linked'),(7,1,'linked'),(8,1,'excluded'),(9,1,'linked'),(10,1,'linked');
    INSERT INTO activity_history VALUES (1,1,1,'linked'),(2,1,1,'pending'),(3,1,1,'linked'),
      (4,1,2,'linked'),(5,1,3,'linked'),(6,1,3,'edited'),(7,1,8,'linked'),(8,1,8,'excluded');
    INSERT INTO activity_wechat_archive_jobs VALUES (1,1,'blocked',${now+120001}),
      (2,4,'blocked',${now}),(3,5,'blocked',${now+60000}),(8,7,'blocked',${now+240000});
    INSERT INTO activity_article_archives VALUES
      (1,1,'[]'),(2,1,'[]'),(3,1,'[]'),
      (4,0,'[{"type":"paragraph","text":"body"},{"type":"image","url":"a"},{"type":"image","url":"b"},{"type":"image","url":"b"}]'),
      (5,0,'[{"type":"paragraph","text":"body"},{"type":"image","url":"a"},{"type":"image","url":"a"}]'),
      (6,0,'[{"type":"paragraph","text":"body"},{"type":"image","url":"new"}]'),
      (9,0,'[{"type":"image","url":"a"}]'),(10,0,'[{"type":"paragraph","text":"body"}]');
    INSERT INTO activity_article_archive_images VALUES
      (4,SHA2('a',256)),(5,SHA2('a',256)),(6,SHA2('old',256)),(9,SHA2('a',256));
    INSERT INTO activity_web_polls VALUES (1,${now}),(1,${now-1}),(2,${now-86400000}),(3,${now-86400001}),(4,${now+1});
  `);
  const row = await summary();
  const {linked,archived,illustrated,partial,noJob,blocked,cooldownMinutes,searched24h} = row;
  assert.deepEqual({linked,archived,illustrated,partial,noJob,blocked,cooldownMinutes,searched24h},
    {linked:9,archived:8,illustrated:3,partial:6,noJob:4,blocked:1,cooldownMinutes:4,searched24h:2});
  const {status} = probe({data:{...row,sha}});
  assert.equal(exitCode(status),0);
  assert.match(describe(status), /未归档 1 篇.*归档不完整 6 篇/);
  assert.equal(row.noImage,4);
  assert.equal(row.missingImages,2);
  assert.match(describe(status), /未存图 4 篇.*已有配图 2 篇.*缺少 2 张/);
  assert.doesNotMatch(describe(status), /单篇张数上限/);
  assert.match(describe(status), /仍受限 1 篇.*无公众号补图任务 4 篇.*冷却剩余 4 分钟/);
  db.exec('DELETE FROM activity_wechat_archive_jobs WHERE asset_id=8');
  assert.equal((await summary()).cooldownMinutes,3);
  db.exec(`INSERT INTO runtime_state VALUES ('activity-wechat-archive','restricted',${now+300000})`);
  assert.equal((await summary()).cooldownMinutes,5);
  t.mock.timers.tick(300000);
  const expired = await summary();
  assert.equal(expired.cooldownMinutes,0);
  assert.equal(expired.blocked,0);
  assert.equal(expired.noJob,4);
});

test('only distinct images saved for this edition count towards the per-article limit', async t => {
  const {db,summary} = reportFixture(t);
  const add = (id, total, saved, extra = []) => {
    const images = Array.from({length:total}, (_,i) => ({type:'image',url:'photo-'+i}));
    const blocks = [{type:'paragraph',text:'body'}, ...images, images[0], images.at(-1), ...extra];
    db.prepare("INSERT INTO activity_assets(id,event_id,state) VALUES (?,1,'linked')").run(id);
    db.prepare('INSERT INTO activity_article_archives VALUES (?,0,?)').run(id,JSON.stringify(blocks));
    const store = db.prepare('INSERT INTO activity_article_archive_images VALUES (?,SHA2(?,256))');
    for (const image of images.slice(0,saved)) store.run(id,image.url);
  };
  add(1,37,32);
  add(2,37,32);
  add(3,56,32);
  const row = await summary();
  assert.equal(row.missingImages,34);
  const data = {...row,sha,cappedImages:String(row.cappedImages)};
  assert.match(describe(probe({data}).status), /已知图位缺少 34 张.*其中因达到单篇张数上限未存 34 张（3 篇）/);
  assert.doesNotMatch(describe(probe({data,config:'b'.repeat(40)}).status), /单篇张数上限/);

  add(4,33,31); // One repeated saved position and an obsolete key do not fill the current copy.
  add(5,32,32); // Exactly full, with no known missing image.
  add(6,34,33); // An unexpected historical inventory cannot prove this limit.
  add(7,33,32);
  add(8,33,32);
  add(9,32,32,[{type:'image'}, {type:'image',url:''}, {type:'image',url:'  '}]);
  db.exec(`
    UPDATE activity_article_archives SET partial=1 WHERE asset_id=3;
    INSERT INTO activity_article_archive_images VALUES (4,SHA2('old',256));
    UPDATE activity_assets SET article_id=7,revision_id=1 WHERE id=7;
    INSERT INTO wechat_monitor_articles VALUES (7,'scope',2);
    INSERT INTO activity_intel_reviews VALUES (8,8,'old');
    INSERT INTO activity_intel_articles VALUES (8,'scope','new');
  `);
  const mixed = await summary();
  assert.equal(mixed.linked,9);
  assert.equal(mixed.missingImages,39);
  assert.equal(mixed.partial,8);
  assert.equal(mixed.cappedImages,34);
  assert.equal(mixed.cappedArticles,3);
  db.exec(`
    UPDATE wechat_monitor_articles SET current_revision_id=1;
    UPDATE activity_intel_reviews SET version='new';
  `);
  const current = await summary();
  assert.equal(current.cappedImages,36);
  assert.equal(current.cappedArticles,5);
});

test('configuration reflects valid scopes, subscriptions and the offline worker guards', async () => {
  const db = {async query(){return [[{}]];},async rollback(){},release(){}};
  const pool = {async getConnection(){return db;},async end(){}};
  const env = {ACTIVITY_WEB_ENABLED:'1',ACTIVITY_INTEL_ENABLED:'1',ACTIVITY_WECHAT_ARCHIVE_ENABLED:'1',
    ACTIVITY_ARCHIVE_STORAGE:'cos'};
  const scopes = new Map(), feeds = new Map();
  const config = {
    './lib/activity_web_config':{configuredWebScopes:() => scopes},
    './lib/activity_intel_config':{configuredFeeds:() => feeds},
  };
  const flags = async (extra = {}) => {
    const {web,intel,wechat,cos} = await activitySummary(pool, {...env,...extra}, path => config[path]);
    return {web,intel,wechat,cos};
  };
  assert.deepEqual(await flags(), {web:false,intel:false,wechat:false,cos:true});
  scopes.set('1:2', {});
  feeds.set('1:2', new Map([['one',{kind:'official'}]]));
  assert.deepEqual(await flags(), {web:true,intel:true,wechat:false,cos:true});
  feeds.get('1:2').set('two',{kind:'wechat'});
  assert.deepEqual(await flags(), {web:true,intel:true,wechat:true,cos:true});
  assert.deepEqual(await flags({ACTIVITY_INTEL_ENABLED:'0'}), {web:true,intel:false,wechat:false,cos:true});
  assert.deepEqual(await flags({MAMAGE_DEV_SOCKET:'fixture'}), {web:true,intel:true,wechat:false,cos:false});
  assert.equal((await flags({ACTIVITY_INTEL_INTERVAL_MINUTES:'14'})).intel,false);
});

test('a failed pool checkout still closes the probe pool', async () => {
  let closed = false;
  await assert.rejects(activitySummary({async getConnection(){throw Error('fixture');},
    async end(){closed = true;}}, {}), /fixture/);
  assert.equal(closed,true);
});
