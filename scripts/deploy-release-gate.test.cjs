const assert = require('node:assert/strict');
const { test } = require('node:test');
const { waitForCI } = require('./deploy-kubernetes.cjs');

const sha = 'a'.repeat(40);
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
    wait: () => { time += 12000; },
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

test('intermittent GitHub reads retry only the failed request and retain the same commit evidence', () => {
  const {options, calls} = fixture(()=>[successfulRun]);
  const {execute} = options;
  let attempts = 0;
  options.execute = (file,args) => {
    if (args[1] === 'view' && ++attempts <= 2) throw Object.assign(Error('timeout'),{code:'ETIMEDOUT'});
    return execute(file,args);
  };
  assert.equal(waitForCI(sha,options),123);
  assert.equal(attempts,3);
  assert.deepEqual(calls.map(a=>a[1]),['list','view']);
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
