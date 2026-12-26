const { fork } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const { once } = require('node:events');
const { parseArgs } = require('node:util');
const { init, selected, root, server, catalog, controlPath } = require('./paths.cjs');
const { inspectControl, stopControl, serveControl, assertWorktree } = require('./control.cjs');
const { environment, launch, prepare } = require('./database.cjs');
const { seed } = require('./seed.cjs');
const { startWeb } = require('./web.cjs');

let daemon, api, vite, stopping, control;

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  await exit;
}
async function stop(code) {
  if (stopping) return;
  stopping = true;
  await vite?.close();
  await stopChild(api);
  await stopChild(daemon);
  control?.close();
  process.exit(code);
}
function monitor(child, label) {
  child.on('error', error => { console.error(label, error.code); void stop(1); });
  child.on('exit', () => {
    if (!stopping) { console.error(label, '意外停止'); void stop(1); }
  });
  return child;
}
async function start() {
  const { values } = parseArgs({ options: { api: { type: 'boolean' }, stop: { type: 'boolean' }, snapshot: { type: 'string' } } });
  const worktree = fs.realpathSync(root);
  if (values.stop) {
    console.log(await stopControl(controlPath, worktree) ? 'MaMage 本地服务已停止' : '未发现运行中的本地服务');
    return;
  }
  init();
  const existing = await inspectControl(controlPath);
  if (existing) {
    if (!existing.worktree) throw Error('检测到旧版 MaMage dev。请在其工作树运行 npm run dev:stop，或在原启动终端按 Ctrl+C。');
    assertWorktree(existing, worktree);
    throw Error('当前工作树的本地服务正在运行，切换副本前请先运行 npm run dev:stop');
  }
  const profile = selected(values.snapshot);
  const data = catalog(profile);
  const env = environment(profile);
  console.log('MaMage 本地开发 ·', profile.id, '·', data.unit.name);
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));
  daemon = monitor(launch(), 'MySQL');
  const db = await prepare(daemon, env);
  try { await seed(db, profile); } finally { await db.end(); }
  api = monitor(fork(require.resolve('./api.cjs'), [], { cwd: server, env }), 'API');
  await once(api, 'message');
  console.log('API http://127.0.0.1:8000/api/health/ready');
  if (!values.api) {
    vite = await startWeb(env);
    console.log('本地图库 http://127.0.0.1:5188/');
    if (data.article) console.log('相关文章 http://127.0.0.1:5188/?projectId=' + data.article.projectId);
  }
  // Only the process that owns the private MySQL instance can replace a stale control socket.
  if (fs.existsSync(controlPath) && fs.lstatSync(controlPath).isSocket()) fs.unlinkSync(controlPath);
  const status = () => stopping ? null : { id:profile.id, mysqlPid:daemon.pid, worktree, pid:process.pid };
  control = net.createServer(client => serveControl(client, status, () => { void stop(0); }));
  control.listen(controlPath);
  await once(control, 'listening');
}
start().catch(error => {
  const messages = {
    DEV_CONTROL_OTHER_WORKTREE: 'MaMage dev 属于另一工作树。请在原启动终端停止，或切到对应工作树运行 npm run dev:stop。',
    DEV_CONTROL_OWNER_UNVERIFIED: '无法核验旧版 dev 的所属工作树，请在原启动终端按 Ctrl+C。',
    DEV_CONTROL_OWNER_CHANGED: '控制会话发生变化，请重新确认工作树或在原启动终端停止。',
  };
  if (messages[error.message]) console.error(messages[error.message]);
  else console.error('开发环境启动失败', error.code || error.message, error.stack?.split('\n').find(s => s.includes('scripts/development/')));
  void stop(1);
});
