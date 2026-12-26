const assert = require('node:assert/strict');
const { test } = require('node:test');
const { localDocker } = require('./verify-workspace-db.cjs');

const inspect = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];

test('local Docker contexts resolve on Linux, macOS and Windows and pin every container command', () => {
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
    const docker = localDocker(env, (file, args, options) => {
      calls.push({file, args, env:options.env});
      return args[0] === 'context' ? endpoint + '\n' : 'fixture-output\n';
    });
    assert.equal(docker(['run', 'fixture'], {mysqlRootPassword:'fixture-only'}), 'fixture-output');
    for (const command of ['port', 'logs', 'stop']) docker([command, 'fixture']);
    assert.deepEqual(calls, [
      {file:'docker', args:[...inspect, ...(context ? ['--', context] : [])], env:localEnv},
      {file:'docker', args:['--host', endpoint, 'run', 'fixture'], env:{...localEnv, MYSQL_ROOT_PASSWORD:'fixture-only'}},
      ...['port', 'logs', 'stop'].map(command => ({file:'docker', args:['--host', endpoint, command, 'fixture'], env:localEnv})),
    ]);
  }
});

test('explicit local DOCKER_HOST bypasses the selected context', () => {
  const endpoint = 'unix:///Users/dev/VM files/docker.sock';
  let calls = 0;
  const docker = localDocker({ DOCKER_HOST: endpoint }, (file, args, {env}) => {
    calls++;
    assert.equal(file, 'docker');
    assert.deepEqual(args, ['--host', endpoint, 'port', 'fixture']);
    assert.deepEqual(env, {});
    return '127.0.0.1:12345\n';
  });
  assert.equal(docker(['port', 'fixture']), '127.0.0.1:12345');
  assert.equal(calls, 1);
});

test('remote, ambiguous, or missing Docker endpoints fail before a daemon command', () => {
  for (const endpoint of ['ssh://fixture.example.test', 'tcp://fixture.example.test:2376', 'tcp://127.0.0.1:2375',
    'npipe:////fixture.example.test/pipe/docker_engine', 'unix://relative.sock', 'unix:////server/docker.sock', '']) {
    for (const env of [{ DOCKER_CONTEXT:'fixture', DOCKER_HOST:'unix:///var/run/docker.sock' }, { DOCKER_HOST:endpoint }]) {
      assert.throws(() => localDocker(env, (file, args) => {
        assert.equal(file, 'docker');
        assert.ok(!env.DOCKER_HOST || env.DOCKER_CONTEXT, 'unexpected command for explicit remote endpoint');
        assert.deepEqual(args, [...inspect, ...(env.DOCKER_CONTEXT ? ['--', env.DOCKER_CONTEXT] : [])]);
        return endpoint + '\n';
      }), /require a local Docker/);
    }
  }
});
