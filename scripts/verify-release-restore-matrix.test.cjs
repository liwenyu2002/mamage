const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const { dockerRunner, runMatrix } = require('./verify-release-restore-matrix.cjs');

function fixture(version, {wrongDigest = false, wrongDefinerError = false, missingPersonal = false} = {}) {
  const bytes = gzipSync('synthetic dump');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const scopes = missingPersonal ? ['news-017\t9\t0'] : ['news-017\t0\t7','news-017\t9\t0'];
  const restored = [...scopes,`restore-result\t${version}.0\tverified\tverified`,9,1,1,0,0,3].join('\n');
  let calls = 0;
  return (script,input) => {
    if (!calls++) {
      assert.equal(input,undefined);
      assert.match(script,/--log-bin=\/drill\/binlog/);
      assert.match(script,/CREATE TRIGGER activity_web_media_insert/);
      assert.match(script,/20261227_015_video_publications.sql/);
      assert.match(script,/CREATE TABLE IF NOT EXISTS news_publications/);
      assert.match(script,/20261227_017_news_publications.sql/);
      return {status:0,stdout:bytes,stderr:Buffer.from(`matrix-source\t${version}.0\t1419\t1142\tverified\n`)};
    }
    assert.equal(input,bytes);
    assert.match(script,/sha256sum/);
    const marker = 'snapshot-sha256\t' + (wrongDigest ? '0'.repeat(64) : digest) + '\n';
    if (calls === 2) {
      assert.match(script,/SELECT 'news-017', unit_scope_id, personal_scope_id FROM news_publications/);
      return {status:0,stdout:Buffer.from(marker + restored)};
    }
    const error = wrongDefinerError || calls === 4 ? 1142 : 1449;
    return {status:1,stdout:Buffer.from(marker + 'activity-014-mysql-error ' + error)};
  };
}

test('each matrix version requires the same compressed snapshot, valid 014/015/017 and both definer failures', () => {
  for (const version of ['8.4','9.6']) {
    const receipt = runMatrix(version,fixture(version));
    assert.equal(receipt.mysqlVersion,version+'.0');
    assert.equal(receipt.activity014,'verified');
    assert.equal(receipt.videoPublications015,'verified');
    assert.equal(receipt.newsPublications017,'verified');
    assert.deepEqual(receipt.binlog,{untrustedError:1419,missingTriggerGrantError:1142,trusted:'verified'});
    assert.deepEqual(receipt.definerFailures,[1449,1142]);
  }
  assert.throws(()=>runMatrix('8.4',fixture('9.6')),/binlog authorization evidence/);
  assert.throws(()=>runMatrix('9.6',fixture('9.6',{wrongDigest:true})),/same compressed snapshot/);
  assert.throws(()=>runMatrix('9.6',fixture('9.6',{wrongDefinerError:true})),/different check/);
  assert.throws(()=>runMatrix('8.4',fixture('8.4',{missingPersonal:true})),/both 017 scopes/);
  assert.throws(()=>runMatrix('8.4',()=>({status:0,stderr:Buffer.alloc(0)})),/binlog authorization evidence/);
});

test('Docker execution cannot pull, publish ports or inherit credentials and cleans the named container', () => {
  const calls = [];
  const run = dockerRunner('/local/docker.sock','mysql:fixture','/fixture/config',(file,args,options)=>{
    assert.equal(file,'docker');
    assert.deepEqual(args.slice(0,4),['--config','/fixture/config','--host','unix:///local/docker.sock']);
    assert.deepEqual(Object.keys(options.env).sort(),['HOME','PATH']);
    calls.push(args.slice(4));
    if (args[4] === 'run') return {status:124};
    return {status:1,stderr:Buffer.from('No such container')};
  });
  assert.equal(run('fixture script',Buffer.from('fixture')).status,124);
  const [start,remove] = calls;
  assert.ok(start.includes('--pull=never') && start.includes('--read-only') && start.includes('--network'));
  assert.equal(start[start.indexOf('--network') + 1],'none');
  assert.ok(!start.some(arg => ['--publish','--mount','--env','--privileged'].includes(arg)));
  assert.deepEqual(remove,['rm','--force','--volumes',start[start.indexOf('--name')+1]]);
});

const mysqlVersion = spawnSync('mysqld',['--no-defaults','--version'],{encoding:'utf8'}).stdout?.match(/Ver (8\.4|9\.6)\./)?.[1];
test('native socket-only rehearsal validates the real binlog fixture and the exact dump', {
  skip:!mysqlVersion,timeout:75000,
}, t => {
  const root = fs.mkdtempSync('/tmp/mamage-matrix-native-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const receipt = runMatrix(mysqlVersion,(script,input)=>{
    const work = fs.mkdtempSync(path.join(root,'run-'));
    try {
      fs.mkdirSync(path.join(work,'drill'));
      const isolated = script.replaceAll('/drill/',work+'/drill/')
        .replace(/\/tmp\/(matrix|binlog-authorization|check|snapshot-|import-error)/g,work+'/$1');
      return spawnSync('bash',['-euo','pipefail','-c',isolated],{
        input,cwd:work,env:{PATH:process.env.PATH,HOME:work,TZ:'UTC'},timeout:15000,
      });
    } finally { fs.rmSync(work,{recursive:true,force:true}); }
  });
  assert.equal(receipt.videoPublications015,'verified');
  assert.equal(receipt.newsPublications017,'verified');
});
