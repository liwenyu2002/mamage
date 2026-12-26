const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '../..');
const server = path.join(root, 'apps/server');
const web = path.join(root, 'apps/web');
const home = path.join(os.userInfo().homedir, '.local/share/mamage/development');
const socket = path.join(home, 'db.sock');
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
    id, database: 'mamage_dev_' + id,
    snapshot: path.join(base, 'snapshots', id),
    overlay: path.join(base, 'local', id),
  };
}
function selected(id) {
  const pointer = path.join(home, 'current');
  return version(id || (fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8').trim() : 'empty'));
}
function catalog({ id, snapshot }) {
  if (id === 'empty') return { unit: { organization: 'MaMage', name: '开发空间' }, photos: [], groups: [], projects: [], sections: [] };
  return JSON.parse(fs.readFileSync(path.join(snapshot, 'catalog.json'), 'utf8'));
}
module.exports = { server, web, home, socket, serverRequire, webRequire, init, version, selected, catalog };
