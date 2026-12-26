const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { text } = require('node:stream/consumers');
const { inspectControl, legacyOwner, serveControl, stopControl } = require('./control.cjs');
const worktree = fs.realpathSync(path.join(__dirname, '../..'));

async function fixture(t, handle) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-control-'));
  const socket = path.join(base, 'control.sock');
  const server = net.createServer(handle);
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(base,{recursive:true,force:true});
  });
  return socket;
}

async function send(socket, command) {
  const client = net.createConnection(socket);
  await once(client, 'connect');
  client.write(command);
  return text(client);
}

test('new sessions reject another worktree, stale PID and unscoped legacy stop', async t => {
  const status = {id:'empty',mysqlPid:123,pid:456,worktree};
  let stopped = 0;
  const socket = await fixture(t, client=>serveControl(client, () => status, () => { stopped++; client.end(); }));
  assert.deepEqual(await inspectControl(socket), status);
  await assert.rejects(stopControl(socket, path.dirname(worktree)), /DEV_CONTROL_OTHER_WORKTREE/);
  assert.equal(await send(socket, 'stop'), 'scoped-stop-required');
  assert.equal(await send(socket, JSON.stringify({stopFrom:worktree,pid:789})+'\n'), '');
  assert.equal(stopped, 0);
  assert.equal(await stopControl(socket, worktree), true);
  assert.equal(stopped, 1);
});

test('legacy stops only a confirmed same-worktree owner on a stable connection', async t => {
  const commands = [];
  const socket = await fixture(t, client=>client.once('data', data=>{ commands.push(data.toString()); client.end(); }));
  assert.deepEqual(await inspectControl(socket), {});
  await assert.rejects(stopControl(socket, worktree, () => ({pid:456,worktree:path.dirname(worktree)})), /DEV_CONTROL_OTHER_WORKTREE/);
  await assert.rejects(stopControl(socket, worktree, () => { throw Error('DEV_CONTROL_OWNER_UNVERIFIED'); }), /DEV_CONTROL_OWNER_UNVERIFIED/);
  let pid = 456;
  await assert.rejects(stopControl(socket, worktree, () => ({pid:pid++,worktree})), /DEV_CONTROL_OWNER_CHANGED/);
  assert.ok(commands.every(command => command === '?'));
  assert.equal(await stopControl(socket, worktree, () => ({pid:456,worktree})), true);
  assert.equal(commands.at(-1), 'stop');
});

test('legacy OS lookup requires an unambiguous owner and supports macOS and Linux lsof fields', () => {
  const socket = '/fixture/control.sock';
  for (const suffix of ['', ' type=STREAM', ' type=STREAM (LISTEN)']) {
    const listing = `p456\nn${socket}${suffix}\np789\nn/unrelated.sock\n`;
    const execute = (command,args) => {
      assert.equal(command,'lsof');
      return args.includes('-U') ? listing : `n${worktree}\n`;
    };
    assert.deepEqual(legacyOwner(socket,execute),{pid:456,worktree});
  }
  assert.throws(()=>legacyOwner(socket,()=>`p456\nn${socket}\np789\nn${socket}\n`), /DEV_CONTROL_OWNER_UNVERIFIED/);
});
