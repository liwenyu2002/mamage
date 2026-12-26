const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const { snapshotRequest, inspectControl, legacyOwner, assertWorktree } = require('./control.cjs');

const root = path.resolve(__dirname, '../..');
const server = path.join(root, 'apps/server');
const web = path.join(root, 'apps/web');
const home = path.join(os.userInfo().homedir, '.local/share/mamage/development');
const socket = path.join(home, 'db.sock');
const controlPath = path.join(home, 'control.sock');
const serverRequire = createRequire(path.join(server, 'package.json'));
const webRequire = createRequire(path.join(web, 'package.json'));

function init() {
  process.umask(0o077);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(home);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid()) {
    throw Error('Expected private development directory (0700)');
  }
  if (fs.existsSync(path.join(server, '.env'))) throw Error('Isolated dev requires apps/server/.env to be absent');
}
function version(id, base = home) {
  if (typeof id !== 'string' || (id !== 'empty' && !/^\d{17}$/.test(id))) throw Error('Invalid snapshot ID');
  return {
    id, base, database: 'mamage_dev_' + id,
    snapshot: path.join(base, 'snapshots', id),
    overlay: path.join(base, 'local', id),
  };
}
function selected(id) {
  const pointer = path.join(home, 'current');
  return version(id ?? (fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8').trim() : 'empty'));
}
async function runningSnapshot(id, base = home) {
  if (id !== undefined) version(id, base);
  const control = path.join(base, 'control.sock');
  let reply, profile;
  try {
    reply = await inspectControl(control);
    if (reply && !Object.hasOwn(reply, 'id')) throw Error('DEV_SNAPSHOT_LEGACY');
    profile = version(reply.id, base);
    if (!Number.isSafeInteger(reply.mysqlPid) || reply.mysqlPid <= 0) throw Error('Invalid MySQL PID');
  } catch (error) {
    if (error.message === 'DEV_SNAPSHOT_LEGACY') throw error;
    throw Error('DEV_SNAPSHOT_UNAVAILABLE');
  }
  assertWorktree(reply.worktree ? reply : legacyOwner(control), fs.realpathSync(root));
  if (id !== undefined && id !== profile.id) throw Error('DEV_SNAPSHOT_MISMATCH');
  return { ...profile, mysqlPid:reply.mysqlPid };
}
function catalog({ id, snapshot }) {
  if (id === 'empty') return { unit: { organization: 'MaMage', name: '开发空间' }, photos: [], groups: [], projects: [], sections: [] };
  return JSON.parse(fs.readFileSync(path.join(snapshot, 'catalog.json'), 'utf8'));
}
module.exports = {
  root, server, web, home, socket, controlPath, snapshotRequest, serverRequire, webRequire,
  init, version, selected, runningSnapshot, catalog,
};
