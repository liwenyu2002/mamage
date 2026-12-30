const assert = require('node:assert/strict');
const { test } = require('node:test');
const { waitForCI, readMirrorTip } = require('./deploy-kubernetes.cjs');

const sha = 'a'.repeat(40);
const main = 'refs/heads/main';

test('a relayed publication rereads the canonical GitHub ref on every check, Gitee stays independent', () => {
  const newer = 'c'.repeat(40);
  const calls = [];
  const read = (remote, tip) => readMirrorTip('.',remote,{apiFirst:true,wait:assert.fail,execute(file,args) {
    calls.push(file);
    if (file === 'gh') {
      assert.deepEqual(args,['api','--hostname','github.com','repos/liwenyu2002/mamage/git/ref/heads/main']);
      return JSON.stringify({ref:main,object:{type:'commit',sha:tip}});
    }
    assert.deepEqual(args,['ls-remote','gitee',main]);
    return tip+'\t'+main;
  }});
  assert.equal(read('origin',sha),sha);
  assert.equal(read('gitee',sha),sha);
  assert.equal(read('origin',newer),newer);
  assert.throws(()=>read('origin',sha.slice(0,8)),/Invalid GitHub main ref/);
  assert.deepEqual(calls,['gh','git','gh','gh']);
});

test('a transient GitHub transport error can read the same commit ref via GitHub API', () => {
  const calls = [];
  const read = response => readMirrorTip('.', 'origin', {wait() {}, execute(file,args,opts) {
    assert.ok(opts.timeout > 0 && opts.timeout <= 45000);
    calls.push(file);
    if (file === 'git') {
      assert.deepEqual(args,['ls-remote','origin',main]);
      throw Error('Error in the HTTP2 framing layer');
    }
    assert.deepEqual(args,['api','--hostname','github.com','repos/liwenyu2002/mamage/git/ref/heads/main']);
    return JSON.stringify(response);
  }});
  const ref = {ref:main,object:{type:'commit',sha}};
  assert.equal(read(ref),sha);
  assert.deepEqual(calls,['git','gh']);
  for (const other of [{...ref,ref:'refs/heads/main-old'},{...ref,object:{type:'tag',sha}},
    {...ref,object:{type:'commit',sha:sha.slice(0,12)}}]) assert.throws(() => read(other),/Invalid/);
});

test('mirror retries stay bounded, preserve cancellation and never replace Gitee with GitHub', () => {
  for (const [remote,error,count] of [
    ['gitee',Error('connection reset'),3],
    ['origin',Error('access denied'),1],
    ['origin',Object.assign(Error('connection reset'),{signal:'SIGINT'}),1],
  ]) {
    let calls = 0;
    assert.throws(() => readMirrorTip('.',remote,{wait() {},execute(file,args) {
      calls++;
      assert.equal(file,'git');
      assert.deepEqual(args,['ls-remote',remote,main]);
      throw error;
    }}),error);
    assert.equal(calls,count);
  }
  assert.throws(() => readMirrorTip('.','origin',{execute:()=>sha+'\trefs/heads/other'}),/Invalid/);
});
const successfulRun = {
  databaseId: 123,
  headSha: sha,
  headBranch: 'main',
  event: 'push',
  status: 'completed',
  conclusion: 'success'
};
const proofStep = {
  name: 'Require Verify suites and release container compatibility',
  status: 'completed',
  conclusion: 'success'
};
const verifyJob = { name: 'verify', status: 'completed', conclusion: 'success', steps: [proofStep] };

function fixture(list, jobs = [verifyJob]) {
  const calls = [];
  let time = 0;
  let listings = 0;
  const options = {
    now: () => time,
    wait: (ms = 12000) => { time += ms; },
    execute(command, args) {
      assert.equal(command, 'gh');
      calls.push(args);
      if (args[1] === 'list') return JSON.stringify(list(listings++));
      assert.equal(args[1], 'view');
      return JSON.stringify({ jobs });
    }
  };
  return { options, calls };
}

test('release checks container evidence on the successful Verify run for the exact main push', () => {
  const { options, calls } = fixture(index => [index === 0
    ? { ...successfulRun, status: 'in_progress' } : successfulRun]);
  assert.equal(waitForCI(sha, options), 123);
  assert.deepEqual(calls.map(args => args[1]), ['list', 'list', 'view']);
  assert.deepEqual(calls[0].slice(4, 14), ['--workflow', 'ci.yml', '--branch', 'main', '--event', 'push',
    '--commit', sha, '--json', 'databaseId,headSha,headBranch,event,status,conclusion']);
  assert.deepEqual(calls[2], ['run', 'view', '123', '-R', 'liwenyu2002/mamage', '--json', 'jobs']);
});

test('a successful Verify run stops immediately when its release evidence is missing or unsuccessful', () => {
  for (const jobs of [
    [],
    [{ ...verifyJob, steps: [] }],
    [{ ...verifyJob, steps: [{ ...proofStep, conclusion: 'skipped' }] }],
    [{ ...verifyJob, steps: [{ ...proofStep, conclusion: 'failure' }] }],
    [{ ...verifyJob, name: 'unrelated-job' }]
  ]) {
    const { options, calls } = fixture(() => [successfulRun], jobs);
    assert.throws(() => waitForCI(sha, options), /lacks successful release container compatibility evidence/);
    assert.deepEqual(calls.map(args => args[1]), ['list', 'view']);
  }
});

test('an absent Verify trigger has a bounded discovery window and a failed run never fetches evidence', () => {
  const absent = fixture(() => [{ ...successfulRun, event: 'pull_request' }]);
  assert.throws(() => waitForCI(sha, absent.options), /No Verify main push run found/);
  assert.equal(absent.options.now(), 120000);
  assert.ok(absent.calls.every(args => args[1] === 'list'));

  const failed = fixture(() => [{ ...successfulRun, conclusion: 'failure' }]);
  assert.throws(() => waitForCI(sha, failed.options), /CI failed/);
  assert.deepEqual(failed.calls.map(args => args[1]), ['list']);
});

test('a vanished main push gets a fresh discovery window, while a visible run can take longer', () => {
  const running = { ...successfulRun, status: 'in_progress', conclusion: '' };
  const unrelated = [{ ...successfulRun, event: 'pull_request' }, { ...successfulRun, headBranch: 'dev' },
    { ...successfulRun, headSha: 'b'.repeat(40) }];
  const lost = fixture(i => i <= 20 ? [running] : unrelated);
  assert.throws(() => waitForCI(sha, lost.options), /No Verify main push run found/);
  assert.equal(lost.options.now(), 20 * 12000 + 120000);
  assert.ok(lost.calls.every(args => args[1] === 'list'));

  const recovered = fixture(i => i < 20 ? [running] : i < 22 ? [] : [successfulRun]);
  assert.equal(waitForCI(sha, recovered.options), 123);
  assert.equal(recovered.options.now(), 22 * 12000);
});

test('slow list attempts and retry delays share the discovery deadline', () => {
  const { options } = fixture(() => []);
  const timeouts = [];
  options.execute = (file, args, { timeout }) => {
    timeouts.push(timeout);
    options.wait(timeout - 1);
    throw Error('HTTP 503: unavailable');
  };
  assert.throws(() => waitForCI(sha, options), /HTTP 503/);
  assert.equal(options.now(), 119999);
  assert.deepEqual(timeouts, [60000, 58001]);
});

test('a Verify proof arriving past the overall deadline cannot start a release', () => {
  const lastPoll = 60 * 60000 / 12000 - 1;
  const { options } = fixture(i => [i < lastPoll
    ? { ...successfulRun, status: 'in_progress', conclusion: '' } : successfulRun]);
  const { execute } = options;
  let proofTimeout;
  options.execute = (file, args, { timeout }) => {
    if (args[1] === 'view') {
      proofTimeout = timeout;
      options.wait(12001);
    }
    return execute(file, args);
  };
  assert.throws(() => waitForCI(sha, options), /CI timeout/);
  assert.equal(proofTimeout, 12000);
});

test('intermittent GitHub reads retry only the failed request and retain the same commit evidence', () => {
  const {options, calls} = fixture(()=>[successfulRun]);
  const {execute} = options;
  let attempts = 0;
  options.execute = (file,args) => {
    if (args[1] === 'view' && ++attempts <= 2) {
      options.wait(60000);
      throw Object.assign(Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT', signal: attempts === 1 ? 'SIGTERM' : null });
    }
    return execute(file,args);
  };
  assert.equal(waitForCI(sha,options),123);
  assert.equal(attempts,3);
  assert.equal(options.now(), 2 * 60000 + 2000 + 4000);
  assert.deepEqual(calls.map(a=>a[1]),['list','view']);
});

test('a change of network during CI polling retries only the read and keeps the original revision', () => {
  const {options, calls} = fixture(()=>[successfulRun]);
  const {execute} = options;
  const errors = ['connect: network is unreachable', "read: can't assign requested address"];
  options.execute = (file,args) => {
    if (errors.length) throw Error(errors.shift());
    return execute(file,args);
  };
  assert.equal(waitForCI(sha,options),123);
  assert.deepEqual(calls.map(args=>args[1]),['list','view']);
  assert.equal(calls[0][calls[0].indexOf('--commit')+1],sha);
  assert.equal(options.now(),40000);
});

test('external signals still interrupt a transient read immediately', () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const { options } = fixture(() => []);
    const error = Object.assign(Error('connection reset'), { signal });
    options.execute = () => { throw error; };
    assert.throws(() => waitForCI(sha, options), error);
    assert.equal(options.now(), 0);
  }
});

test('non-transient errors stop immediately and persistent transport failures are bounded', () => {
  for (const [msg, limit] of [['HTTP 403: forbidden',1],['HTTP 503: unavailable',3]]) {
    let attempts = 0;
    const {options} = fixture(()=>[]);
    options.execute = () => {attempts++;throw Error(msg);};
    assert.throws(()=>waitForCI(sha,options),new RegExp(msg));
    assert.equal(attempts,limit);
  }
});
