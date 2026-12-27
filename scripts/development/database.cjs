const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { home, server, socket, serverRequire } = require('./paths.cjs');
const { bootstrapDatabase } = require('./database-bootstrap.cjs');
const mysql = serverRequire('mysql2/promise');

async function verifySnapshotDatabase(db, profile) {
  const [[vars]] = await db.query('SELECT @@datadir AS dir, @@skip_networking AS offline, DATABASE() AS db, @@pid_file AS pid');
  const pidFile = path.join(profile.base, 'mysql.pid');
  // A restart can reuse the socket and the database while changing the MySQL process.
  if (path.resolve(vars.dir) !== path.join(profile.base, 'mysql') || Number(vars.offline) !== 1 ||
      vars.db !== profile.database || vars.pid !== pidFile ||
      fs.readFileSync(pidFile, 'utf8').trim() !== String(profile.mysqlPid)) {
    throw Error('UNEXPECTED_MYSQL');
  }
}

function environment(profile) {
  fs.mkdirSync(profile.overlay, { recursive: true });
  return {
    PATH: process.env.PATH, HOME: home, TMPDIR: profile.overlay,
    PYTHONPATH: execFileSync('python3', ['-c', 'import site; print(site.getusersitepackages())'], { encoding: 'utf8' }).trim(),
    CORS_ORIGIN: 'http://127.0.0.1:5188', REQUEST_LOGS: '0',
    NODE_ENV: 'development', TZ: 'Asia/Shanghai', PORT: '8000',
    MAMAGE_CONTAINER: '0', MAMAGE_DISTRIBUTED_RUNTIME: '0', ORGANIZATION_UNITS_ACTIVE: '1',
    MAMAGE_DEV_SOCKET: socket, MAMAGE_DEV_PROFILE: profile.id,
    DB_HOST: '127.0.0.1', DB_PORT: '1', DB_USER: 'mamage_dev', DB_NAME: profile.database,
    DB_PASSWORD: crypto.randomBytes(32).toString('hex'), JWT_SECRET: crypto.randomBytes(48).toString('hex'),
    AI_VISION_PROVIDER: 'off', AI_REQUEUE_ON_BOOT: '0', VIDEO_RENDER_RECOVER_ON_BOOT: '0',
    VIDEO_TRANSCRIPT_ENABLED: '0', VIDEO_WORK_DIR: path.join(profile.overlay, 'video-work'),
    UPLOAD_ABS_DIR: path.join(profile.overlay, 'uploads'),
    UPLOAD_BASE_URL: 'http://127.0.0.1:5188/api/image', INTERNAL_UPLOAD_BASE_URL: 'http://127.0.0.1:8000/api/image',
  };
}

function launch() {
  const data = path.join(home, 'mysql');
  const log = path.join(home, 'mysql.log');
  const args = ['--no-defaults', '--datadir=' + data, '--log-error=' + log];
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home }, stdio: 'inherit' };
  if (Buffer.byteLength(socket + '.lock') > 103) throw Error('MySQL socket path too long');
  if (!fs.existsSync(data)) {
    execFileSync('mysqld', [...args, '--initialize-insecure'], { ...options, timeout: 120000 });
  }
  return spawn('mysqld', [...args, '--skip-networking', '--mysqlx=OFF', '--skip-log-bin',
    '--innodb-buffer-pool-size=96M', '--socket=' + socket, '--pid-file=' + path.join(home, 'mysql.pid')], options);
}

async function prepare(daemon, env) {
  let db;
  for (let i = 0; i < 160 && daemon.pid && daemon.exitCode === null; i++) {
    await sleep(250);
    try {
      db = await mysql.createConnection({ socketPath: socket, user: 'root', multipleStatements: true, connectTimeout: 1000 });
      break;
    } catch {}
  }
  if (!db) throw Error('Private MySQL unavailable, check ' + path.join(home, 'mysql.log'));
  try {
    const [[vars]] = await db.query('SELECT @@datadir AS dir, @@skip_networking AS offline, @@pid_file AS pid');
    if (path.resolve(vars.dir) !== path.join(home, 'mysql') || !vars.offline ||
        Number(fs.readFileSync(vars.pid, 'utf8')) !== daemon.pid) throw Error('Unexpected MySQL instance');
    const name = env.DB_NAME;
    await bootstrapDatabase(db, name, env.MAMAGE_DEV_PROFILE);
    await db.query("DROP USER IF EXISTS 'mamage_dev'@'localhost'");
    await db.query("CREATE USER 'mamage_dev'@'localhost' IDENTIFIED BY ?", [env.DB_PASSWORD]);
    await db.query("GRANT ALL ON ??.* TO 'mamage_dev'@'localhost'", [name]);
    execFileSync(process.execPath, ['scripts/run_migrations.js'], { cwd: server, env, timeout: 150000, stdio: ['ignore', 'ignore', 'inherit'] });
    return db;
  } catch (error) {
    await db.end();
    throw error;
  }
}
module.exports = { launch, prepare, environment, verifySnapshotDatabase };
