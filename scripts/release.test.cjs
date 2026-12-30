const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { release } = require('./release.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mamage release '));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const main = path.join(dir,'main tree'), dev = path.join(dir,'work tree');
  const git = (cwd, ...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
  const commit = (cwd, name) => {
    fs.writeFileSync(path.join(cwd,name),name);
    git(cwd,'add',name);
    git(cwd,'commit','-qm',name);
    return git(cwd,'rev-parse','HEAD');
  };
  git(dir,'init','-q','-b','main',main);
  for (const [key,val] of [['user.name','test'],['user.email','test@example.invalid'],['commit.gpgsign','false']])
    git(main,'config',key,val);
  git(main,'remote','add','origin','https://github.com/liwenyu2002/mamage');
  git(main,'remote','add','gitee','https://z.gitee.cn/Levy/MaMage.git');
  const before = commit(main,'before');
  git(main,'worktree','add','-qb','dev/desktop',dev);
  const sha = commit(dev,'next');
  const calls = [];
  const run = (...argv) => release(dev,argv.includes('--plan') ? argv : ['--production',...argv], (cwd, id) => {
    assert.equal(git(cwd,'branch','--show-current'),'main');
    assert.equal(git(cwd,'status','--porcelain'),'');
    assert.equal(git(cwd,'rev-parse','HEAD'),id);
    calls.push(id);
  });
  return { main, dev, git, commit, run, calls, before, sha };
}

test('plan is offline, pins HEAD and leaves main alone; explicit release only advances main', async t => {
  const {main,dev,git,run,calls,before,sha} = fixture(t);
  const plan = await run('--plan');
  assert.equal(plan.sha,sha);
  assert.equal(plan.commits,1);
  assert.equal(git(main,'rev-parse','HEAD'),before);
  assert.deepEqual(calls,[]);
  await run();
  assert.deepEqual(calls,[sha]);
  assert.equal(git(dev,'branch','--show-current'),'dev/desktop');
  await run();
  assert.deepEqual(calls,[sha,sha]);
});

test('dirty dev needs explicit committed-only mode; dirty main always blocks', async t => {
  const {dev,main,run,calls,sha} = fixture(t);
  fs.writeFileSync(path.join(dev,'notes'),'private draft');
  await assert.rejects(run(),/--committed/);
  await run('--committed');
  assert.deepEqual(calls,[sha]);
  assert.ok(!fs.existsSync(path.join(main,'notes')));
  fs.writeFileSync(path.join(main,'notes'),'private draft');
  await assert.rejects(run('--committed'),/main/);
});

test('divergence and unexpected mirror push destinations stop before main advances', async t => {
  const {main,git,commit,run,calls,before} = fixture(t);
  git(main,'remote','set-url','--add','--push','gitee','https://example.invalid/untrusted');
  await assert.rejects(run(),/gitee/);
  assert.equal(git(main,'rev-parse','HEAD'),before);
  git(main,'config','--unset-all','remote.gitee.pushurl');
  const other = commit(main,'other');
  await assert.rejects(run(),/快进/);
  assert.equal(git(main,'rev-parse','HEAD'),other);
  assert.deepEqual(calls,[]);
});

test('a new clone can release from its clean main and from another branch with main unoccupied', async t => {
  const {dev,main,git,run,calls,sha,before} = fixture(t);
  await release(main,['--production'], (cwd, id) => calls.push(id));
  git(main,'switch','--detach');
  await run();
  assert.deepEqual(calls,[before,sha]);
});

test('the release CLI requires an explicit production entry even when npm strips a flag', async t => {
  const {dev,main,git,before} = fixture(t);
  const scripts = require('../package.json').scripts;
  assert.equal(scripts['release:prod'],'node scripts/release.cjs --production');
  assert.equal(scripts['release:preview'],'node scripts/release.cjs --plan');
  assert.equal((await release(dev,[],assert.fail)).sha,git(dev,'rev-parse','HEAD'));
  for (const argv of [['--committed'],['--production','--plan'],['--production','--plna']]) {
    await assert.rejects(release(dev,argv,assert.fail),/Usage/);
  }
  assert.equal(git(main,'rev-parse','HEAD'),before);
});

test('neither CLI interprets a misspelt dry run as a publish', () => {
  for (const [name,args] of [['release',['--plna']],['deploy',['--status']],['deploy',['--preflight','--skip-push']]]) {
    const result = spawnSync(process.execPath,[path.join(__dirname,name+'.cjs'),...args],
      {env:{...process.env,PATH:''},encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Usage/);
  }
});

function schoolFixture(failAt, current = false, overrides = {}) {
  const { publishSchool } = require('./release-pipeline.cjs');
  const calls = [];
  const call = name => {
    calls.push(name);
    if (name === failAt) throw Error('fixture '+name);
  };
  let nonce;
  const run = () => publishSchool({
    sha:'a'.repeat(40), values:null,
    verifyBuild() {call('ci');return {runId:1};},
    ssh(command, input) {
      const [,action,id] = command.match(/^bash -s -- auto-(open|close) ([a-f0-9]{32})$/);
      if (action === 'open') nonce = id;
      assert.equal(id,nonce);
      assert.match(input.toString(),/auto-open/);
      call(action);
    },
    preflight() {call('check');return {};},
    currentRelease(_,__,stage) {call(stage ? 'proof' : 'current');return stage || current;},
    upload() {call('upload');return 'stage';},
    verifySource() {call('source');},
    rollout() {call('rollout');},
    log() {},
    ...overrides,
  });
  return {calls,run};
}

test('automatic publish requires CI before opening and fresh proof after rollout', async () => {
  const {calls,run} = schoolFixture();
  assert.equal((await run()).state,'deployed');
  assert.deepEqual(calls,['ci','open','check','current','source','upload','source','rollout','proof','close']);
  for (const point of calls) {
    const failing = schoolFixture(point);
    await assert.rejects(failing.run(),new RegExp('fixture '+point));
    if (point === 'ci') assert.deepEqual(failing.calls,['ci']);
    else assert.equal(failing.calls.at(-1),'close');
    assert.ok(failing.calls.filter(name=>name==='rollout').length <= 1);
    if (['open','source','check','current'].includes(point)) assert.ok(!failing.calls.includes('rollout'));
  }
});

test('verified success avoids a second upload; value overrides always require rollout', async () => {
  const same = schoolFixture(null,true);
  assert.equal((await same.run()).state,'current');
  assert.deepEqual(same.calls,['ci','open','check','current','close']);
  const changed = schoolFixture(null,true,{values:Buffer.from('{}')});
  assert.equal((await changed.run()).state,'deployed');
  assert.ok(!changed.calls.includes('current'));
  const missing = schoolFixture(null,false,{currentRelease:()=>false});
  await assert.rejects(missing.run(),/回执/);
  assert.equal(missing.calls.at(-1),'close');
});

test('npm dry-run mode cannot trigger either publisher, even when npm consumed the flag', () => {
  for (const name of ['deploy','release']) {
    const result = spawnSync(process.execPath,[path.join(__dirname,name+'.cjs')],
      {env:{...process.env,npm_config_dry_run:'true',PATH:''},encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/release:preview/);
  }
});

test('cancellation after preflight closes this window and does not stage a build', async () => {
  const count = process.listenerCount('SIGINT');
  const {run,calls} = schoolFixture(null,false,{
    preflight() {process.emit('SIGINT','SIGINT');return {};},
  });
  await assert.rejects(run(),/SIGINT/);
  assert.deepEqual(calls,['ci','open','close']);
  assert.equal(process.listenerCount('SIGINT'),count);
});

test('a failure to restore a window must retain the original failure', async () => {
  const {run} = schoolFixture('close',false,{upload(){throw Error('interrupted upload');}});
  await assert.rejects(run(),/interrupted upload[\s\S]*fixture close[\s\S]*mamage-release-window/);
});

test('hangup cancels the next operation and still closes the owned window', async () => {
  const count = process.listenerCount('SIGHUP');
  const {run,calls} = schoolFixture(null,false,{
    preflight() {process.emit('SIGHUP','SIGHUP');return {};},
  });
  await assert.rejects(run(),/SIGHUP/);
  assert.deepEqual(calls,['ci','open','close']);
  assert.equal(process.listenerCount('SIGHUP'),count);
});

test('a late signal cannot turn into a successful release after cleanup', async () => {
  for (const phase of ['current','proof','close']) {
    const signal = phase === 'close' ? 'SIGINT' : 'SIGTERM';
    const {run,calls} = schoolFixture(null,phase === 'current',{
      log(line) {
        // Like an OS signal queued during a synchronous subprocess.
        if (line === '[release] ' + phase) setImmediate(()=>process.emit(signal,signal));
      },
    });
    await assert.rejects(run(),new RegExp(signal));
    assert.equal(calls.filter(x=>x==='close').length,1);
    assert.equal(calls.filter(x=>x==='rollout').length,phase === 'current' ? 0 : 1);
  }
});
