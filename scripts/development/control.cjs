const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { text } = require('node:stream/consumers');

const snapshotRequest = '?';

async function request(socket, command, { timeout = 2000, beforeSend } = {}) {
  const client = net.createConnection(socket);
  client.setTimeout(timeout, () => client.destroy(Error('DEV_CONTROL_TIMEOUT')));
  try {
    try { await once(client, 'connect'); }
    catch (error) {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) return null;
      throw error;
    }
    beforeSend?.();
    client.write(command);
    return await text(client);
  } finally { client.destroy(); }
}

async function inspectControl(socket) {
  const reply = await request(socket, snapshotRequest);
  if (reply === null) return null;
  if (!reply) return {};
  const status = JSON.parse(reply);
  if (!status || typeof status !== 'object' || Array.isArray(status) ||
      ('worktree' in status && (typeof status.worktree !== 'string' || !path.isAbsolute(status.worktree) ||
        !Number.isSafeInteger(status.pid) || status.pid <= 0))) {
    throw Error('DEV_CONTROL_INVALID');
  }
  return status;
}

function legacyOwner(socket, execute = execFileSync) {
  const run = args => execute('lsof', args, { encoding:'utf8', timeout:3000, stdio:['ignore','pipe','ignore'] });
  try {
    let pid;
    const matches = new Set();
    for (const line of run(['-nP','-U','-F','pn']).split('\n')) {
      if (/^p[1-9]\d*$/.test(line)) pid = Number(line.slice(1));
      if (pid && line.startsWith('n'+socket) && ['', ' type=STREAM', ' type=STREAM (LISTEN)'].includes(line.slice(socket.length+1))) matches.add(pid);
    }
    if (matches.size !== 1) throw Error('ambiguous owner');
    [pid] = matches;
    const dirs = run(['-nP','-a','-p',String(pid),'-d','cwd','-F','n']).split('\n').filter(line => line.startsWith('n'));
    if (dirs.length !== 1) throw Error('ambiguous worktree');
    return { pid, worktree:fs.realpathSync(dirs[0].slice(1)) };
  } catch { throw Error('DEV_CONTROL_OWNER_UNVERIFIED'); }
}

function assertWorktree(owner, worktree) {
  if (owner.worktree !== worktree) throw Error('DEV_CONTROL_OTHER_WORKTREE');
}

function socketIdentity(socket) {
  const stat = fs.lstatSync(socket, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isSocket() || stat.uid !== process.getuid()) throw Error('DEV_CONTROL_OWNER_UNVERIFIED');
  return `${stat.dev}:${stat.ino}`;
}

async function stopControl(socket, worktree, findOwner = legacyOwner) {
  const identity = socketIdentity(socket);
  const status = await inspectControl(socket);
  if (!status) return false;
  if (status.worktree) {
    assertWorktree(status, worktree);
    const response = await request(socket, JSON.stringify({ stopFrom:worktree, pid:status.pid })+'\n', {timeout:90000});
    if (response !== 'ok') throw Error('DEV_CONTROL_OWNER_CHANGED');
  } else {
    const owner = findOwner(socket);
    assertWorktree(owner, worktree);
    const response = await request(socket, 'stop', {timeout:90000, beforeSend:() => {
      if (socketIdentity(socket) !== identity) throw Error('DEV_CONTROL_OWNER_CHANGED');
      const current = findOwner(socket);
      assertWorktree(current, worktree);
      if (current.pid !== owner.pid || socketIdentity(socket) !== identity) throw Error('DEV_CONTROL_OWNER_CHANGED');
    }});
    if (response !== '') throw Error('DEV_CONTROL_OWNER_CHANGED');
  }
  return true;
}

function serveControl(client, status, stop) {
  let command = '';
  client.setEncoding('utf8');
  client.on('error', () => client.destroy());
  const receive = data => {
    command += data;
    if (command.startsWith('{') && !command.includes('\n') && command.length < 8192) return;
    client.off('data', receive);
    const owner = status();
    if (command === snapshotRequest) return client.end(owner ? JSON.stringify(owner) : '');
    if (command === 'stop') return client.end('scoped-stop-required');
    let requested;
    try { requested = JSON.parse(command); } catch { return client.end(); }
    if (!owner || requested?.stopFrom !== owner.worktree || requested.pid !== owner.pid) return client.end();
    client.write('ok');
    stop(client);
  };
  client.on('data', receive);
}

module.exports = { snapshotRequest, inspectControl, legacyOwner, assertWorktree, stopControl, serveControl };
