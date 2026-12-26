const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { localDocker, mysqlImage, withCancellation, withMysqlContainer } = require('./verify-workspace-db.cjs');

const inspect = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];

test('local Docker contexts resolve on Linux, macOS and Windows and pin every container command', async () => {
  for (const [context, endpoint] of [
    [undefined, 'unix:///var/run/docker.sock'],
    ['rootless', 'unix:///run/user/1000/docker.sock'],
    ['desktop-linux', 'unix:///Users/dev/.docker/run/docker.sock'],
    ['colima', 'unix:///Users/dev/.colima/default/docker.sock'],
    ['rancher-desktop', 'unix:///Users/dev/.rd/docker.sock'],
    ['default', 'npipe:////./pipe/docker_engine'],
    ['desktop-linux', 'npipe:////./pipe/dockerDesktopLinuxEngine'],
  ]) {
    const calls = [];
    const localEnv = { DOCKER_CONFIG: '/fixture/contexts' };
    const env = context ? { ...localEnv, DOCKER_CONTEXT: context, DOCKER_HOST: 'ssh://unused.example.test',
      DOCKER_TLS: '1', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/fixture/certs' } : localEnv;
    const docker = await localDocker(env, (file, args, options) => {
      calls.push({file, args, env:options.env});
      return { stdout: args[0] === 'context' ? endpoint + '\n' : 'fixture-output\n' };
    });
    assert.equal(await docker(['run', 'fixture'], {mysqlRootPassword:'fixture-only'}), 'fixture-output');
    for (const command of ['port', 'logs', 'stop']) await docker([command, 'fixture']);
    assert.deepEqual(calls, [
      {file:'docker', args:[...inspect, ...(context ? ['--', context] : [])], env:localEnv},
      {file:'docker', args:['--host', endpoint, 'run', 'fixture'], env:{...localEnv, MYSQL_ROOT_PASSWORD:'fixture-only'}},
      ...['port', 'logs', 'stop'].map(command => ({file:'docker', args:['--host', endpoint, command, 'fixture'], env:localEnv})),
    ]);
  }
});

test('explicit local DOCKER_HOST bypasses the selected context', async () => {
  const endpoint = 'unix:///Users/dev/VM files/docker.sock';
  let calls = 0;
  const docker = await localDocker({ DOCKER_HOST: endpoint }, (file, args, {env}) => {
    calls++;
    assert.equal(file, 'docker');
    assert.deepEqual(args, ['--host', endpoint, 'port', 'fixture']);
    assert.deepEqual(env, {});
    return { stdout: '127.0.0.1:12345\n' };
  });
  assert.equal(await docker(['port', 'fixture']), '127.0.0.1:12345');
  assert.equal(calls, 1);
});

test('remote, ambiguous, or missing Docker endpoints fail before a daemon command', async () => {
  for (const endpoint of ['ssh://fixture.example.test', 'tcp://fixture.example.test:2376', 'tcp://127.0.0.1:2375',
    'npipe:////fixture.example.test/pipe/docker_engine', 'unix://relative.sock', 'unix:////server/docker.sock', '']) {
    for (const env of [{ DOCKER_CONTEXT:'fixture', DOCKER_HOST:'unix:///var/run/docker.sock' }, { DOCKER_HOST:endpoint }]) {
      await assert.rejects(() => localDocker(env, (file, args) => {
        assert.equal(file, 'docker');
        assert.ok(!env.DOCKER_HOST || env.DOCKER_CONTEXT, 'unexpected command for explicit remote endpoint');
        assert.deepEqual(args, [...inspect, ...(env.DOCKER_CONTEXT ? ['--', env.DOCKER_CONTEXT] : [])]);
        return { stdout: endpoint + '\n' };
      }), /require a local Docker/);
    }
  }
});

test('both CI MySQL versions resolve to pinned images and arbitrary versions fail', () => {
  assert.match(mysqlImage('8.4'), /^mysql:8\.4@sha256:[0-9a-f]{64}$/);
  assert.match(mysqlImage('9.6'), /^mysql:9\.6\.\d+@sha256:[0-9a-f]{64}$/);
  assert.throws(() => mysqlImage('9.6', () => 'FROM mysql:9.6 AS entrypoint'), /pinned MySQL 9\.6/);
  assert.throws(() => mysqlImage('latest'), /8\.4 or 9\.6/);
});

const containerFixture = {
  image: mysqlImage('8.4'),
  rootPassword: 'synthetic-password',
  saveLogs: () => {},
};

test('the container is named before creation and its anonymous volumes are removed on success', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const docker = async (args, options) => {
    calls.push({ args, options });
    return args[0] === 'port' ? '127.0.0.1:51234' : '';
  };
  await withMysqlContainer(docker, { ...containerFixture, signal }, async port => assert.equal(port, 51234));
  const name = calls[1].args[3];
  assert.match(name, /^mamage-workspace-db-[0-9a-f]{24}$/);
  assert.deepEqual(calls.map(call => call.args), [
    ['pull', containerFixture.image],
    ['create', '--pull=never', '--name', name, '--rm', '--publish', '127.0.0.1::3306',
      '--env', 'MYSQL_ROOT_HOST=%', '--env', 'MYSQL_ROOT_PASSWORD', containerFixture.image, '--mysqlx=OFF', '--skip-log-bin'],
    ['start', name], ['port', name, '3306/tcp'], ['rm', '--force', '--volumes', name],
  ]);
  assert.equal(calls[1].options.mysqlRootPassword, containerFixture.rootPassword);
  assert.equal(calls[3].options.signal, signal);
  assert.equal(calls[4].options.signal, undefined);
});

test('a lost create response still removes the preassigned name and preserves the original error', async () => {
  const timeout = Error('create timed out');
  const signal = new AbortController().signal;
  const calls = [];
  const docker = async args => {
    calls.push(args);
    if (args[0] === 'create') throw timeout;
    if (args[0] === 'logs') throw Error('logs unavailable');
  };
  await assert.rejects(withMysqlContainer(docker, { ...containerFixture, signal }, () => assert.fail('unexpected verification')),
    error => error === timeout);
  assert.deepEqual(calls.map(args => args[0]), ['pull', 'create', 'logs', 'rm']);
  assert.deepEqual(calls.at(-1), ['rm', '--force', '--volumes', calls[1][3]]);
});

test('SIGINT and SIGTERM immediately remove the container and retain cancellation exit codes', async () => {
  for (const [event, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const source = new EventEmitter();
    const calls = [];
    const removed = Promise.withResolvers();
    const docker = async (args, options) => {
      calls.push(args);
      if (args[0] === 'port') return '127.0.0.1:51234';
      if (args[0] === 'rm') {
        assert.equal(options.signal, undefined);
        removed.resolve();
      }
    };
    await assert.rejects(withCancellation(signal => withMysqlContainer(docker, { ...containerFixture, signal }, async () => {
      source.emit(event);
      await removed.promise;
    }), source), { exitCode });
    assert.deepEqual(calls.map(args => args[0]), ['pull', 'create', 'start', 'port', 'rm']);
    assert.equal(source.listenerCount(event), 0);
  }
});

test('a signal during creation waits for the name to be registered before removing it', async () => {
  const source = new EventEmitter();
  const calls = [];
  const docker = async (args, options) => {
    calls.push(args);
    if (args[0] === 'create') {
      assert.equal(options.signal, undefined);
      source.emit('SIGTERM');
      await Promise.resolve();
      assert.equal(calls.length, 2);
    }
  };
  await assert.rejects(withCancellation(signal => withMysqlContainer(docker, { ...containerFixture, signal },
    () => assert.fail('unexpected verification')), source), { exitCode: 143 });
  assert.deepEqual(calls.map(args => args[0]), ['pull', 'create', 'rm']);
});

test('cleanup tolerates auto-removal and reports daemon errors without masking verification failures', async () => {
  const missing = Object.assign(Error('docker rm failed'), { stderr: 'Error response from daemon: No such container' });
  const signal = new AbortController().signal;
  const warnings = [];
  const output = [];
  const port = async args => args[0] === 'port' ? '127.0.0.1:51234' : '';
  const options = { ...containerFixture, signal, warn: value => warnings.push(value), saveLogs: value => output.push(value) };
  await withMysqlContainer(async args => {
    if (args[0] === 'rm') throw missing;
    return port(args);
  }, options, async () => {});
  const denied = async args => {
    if (args[0] === 'rm') throw Error('daemon unavailable');
    if (args[0] === 'logs') return 'synthetic log';
    return port(args);
  };
  const failure = Error('migration could not run');
  await assert.rejects(withMysqlContainer(denied, options, async () => { throw failure; }), error => error === failure);
  assert.deepEqual(output, ['synthetic log']);
  assert.match(warnings[0], /Could not remove isolated MySQL container .*daemon unavailable/);
  await assert.rejects(withMysqlContainer(denied, options, async () => {}), /daemon unavailable/);
});

test('cancellation during a Docker pull leaves no fixture and uses the signal exit code', async () => {
  const source = new EventEmitter();
  const calls = [];
  const docker = async (args, options) => {
    calls.push(args[0]);
    source.emit('SIGINT');
    assert.equal(options.signal.aborted, true);
    throw Error('Docker CLI stopped');
  };
  await assert.rejects(withCancellation(signal => withMysqlContainer(docker, { ...containerFixture, signal },
    () => assert.fail('unexpected verification')), source), { exitCode: 130 });
  assert.deepEqual(calls, ['pull']);
});

test('failed isolated databases retain diagnostics and release only the current data directory', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { finishScratch } = require('./verify-workspace-db.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'workspace-fixture-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = path.join(root, 'current'), neighbor = path.join(root, 'neighbor');
  for (const item of [current, neighbor]) {
    fs.mkdirSync(path.join(item, 'data'), { recursive: true });
    fs.writeFileSync(path.join(item, 'data', 'ibdata1'), 'test');
    fs.writeFileSync(path.join(item, 'mysql.log'), 'keep');
  }
  finishScratch(current, false);
  assert.equal(fs.readFileSync(path.join(current, 'mysql.log'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(current, 'data')), false);
  finishScratch(current, true);
  assert.equal(fs.existsSync(current), false);
  assert.equal(fs.readFileSync(path.join(neighbor, 'data', 'ibdata1'), 'utf8'), 'test');
});
