const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const load = createRequire(path.join(root, 'apps/server/package.json'));
const mysql = load('mysql2/promise');
const serverRoot = path.join(root, 'apps/server');
const activitySuite = 'test_activity_assets';
const suites = ['test_migration_recovery_mysql', 'test_workspace_access', 'test_workspace_share', 'test_workspace_copy',
  'test_workspace_internal_share_route', 'test_workspace_video_assets', 'test_workspace_desktop',
  'test_photo_album_transfer', 'test_upload_commit_recovery_mysql', 'test_ai_media_revision', 'test_face_profile_maintenance', 'test_face_feedback_mysql', 'test_search_telemetry_mysql', 'test_distributed_runtime', 'test_wechat_archive_mysql', 'test_library_service', activitySuite];

async function unusedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function activityPythonEnv() {
  const python = process.env.IMAGE_SIMILARITY_PYTHON_PATH;
  if (python) {
    return { IMAGE_SIMILARITY_PYTHON_PATH: python.includes(path.sep) ? path.resolve(python) : python };
  }
  // Resolve the account's package directory without loading site hooks or inheriting its environment.
  const probe = spawnSync('python3', ['-I', '-S', '-c', 'import site; print(site.getuserbase() or "")'], {
    env: { PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  });
  const userBase = probe.stdout?.trim();
  return probe.status === 0 && userBase && path.isAbsolute(userBase)
    ? { PYTHONUSERBASE: userBase, PYTHONDONTWRITEBYTECODE: '1' } : {};
}

async function main() {
  const args = process.argv.slice(2);
  const containerized = args.includes('--docker');
  const requested = args.filter(arg => arg !== '--docker');
  if (requested.some(test => !suites.includes(test))) throw Error('Pass workspace suite names or omit them to run all');
  const tests = requested.length ? requested : suites;
  if (fs.existsSync(path.join(serverRoot, '.env'))) {
    throw Error('Isolated tests refuse apps/server/.env. Run from a clean checkout without production settings.');
  }
  const scratch = path.join(root, '.local');
  fs.mkdirSync(scratch, { recursive: true });
  const directory = fs.mkdtempSync(path.join(scratch, 'workspace-db-'));
  const datadir = path.join(directory, 'data');
  const log = path.join(directory, 'mysql.log');
  const binary = process.env.MAMAGE_TEST_MYSQLD || 'mysqld';
  let daemon; let container; let conn; let exit; let socketDirectory; let passed = false;
  const execDocker = (args, options = {}) => execFileSync('docker', args, {
    encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'], ...options,
  }).trim();
  try {
    let port;
    let socketPath;
    const rootPassword = containerized ? crypto.randomBytes(24).toString('hex') : '';
    if (containerized) {
      const dockerfile = fs.readFileSync(path.join(root, 'deploy/docker/Dockerfile.mysql.compat'), 'utf8');
      const image = dockerfile.match(/^FROM (mysql:[^@\s]+@sha256:[a-f0-9]{64}) AS entrypoint$/m)?.[1];
      if (!image) throw Error('Expected the pinned MySQL image from Dockerfile.mysql.compat');
      container = execDocker(['run', '--detach', '--rm', '--publish', '127.0.0.1::3306',
        '--env', 'MYSQL_ROOT_HOST=%', '--env', 'MYSQL_ROOT_PASSWORD', image, '--mysqlx=OFF', '--skip-log-bin'],
      { env: { ...process.env, MYSQL_ROOT_PASSWORD: rootPassword } });
      port = Number(execDocker(['port', container, '3306/tcp']).match(/^127\.0\.0\.1:(\d+)$/)?.[1]);
      if (!port) throw Error('Expected an isolated loopback port for the MySQL container');
    } else {
      const init = spawnSync(binary, ['--no-defaults', '--initialize-insecure', `--datadir=${datadir}`, `--log-error=${log}`],
        { stdio: 'inherit', timeout: 120000 });
      if (init.error) throw init.error;
      if (init.status !== 0) throw Error(`Isolated MySQL initialization failed; inspect ${log}`);
      port = await unusedPort();
      // Unix sockets are limited to 103 bytes on macOS, even in deep worktrees.
      const tmp = os.tmpdir();
      const socketRoot = Buffer.byteLength(path.join(tmp, 'mamage-db-000000/mysql.sock')) <= 103 ? tmp : '/tmp';
      socketDirectory = fs.mkdtempSync(path.join(socketRoot, 'mamage-db-'));
      socketPath = path.join(socketDirectory, 'mysql.sock');
      daemon = spawn(binary, ['--no-defaults', `--datadir=${datadir}`, `--socket=${socketPath}`,
        `--pid-file=${directory}/mysql.pid`, `--log-error=${log}`, `--port=${port}`,
        '--bind-address=127.0.0.1', '--mysqlx=OFF', '--skip-log-bin'], { stdio: 'inherit' });
      exit = new Promise((resolve) => {
        daemon.once('exit', resolve);
        daemon.once('error', (error) => { console.error('Isolated MySQL failed:', error.code); resolve(); });
      });
    }
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try { conn = await mysql.createConnection({ host: '127.0.0.1', port, socketPath, user: 'root', password: rootPassword,
        connectTimeout: 1000, multipleStatements: true }); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 250)); }
      if (daemon && (!daemon.pid || daemon.exitCode !== null)) break;
    }
    if (!conn) throw Error(`Isolated MySQL was not ready; inspect ${log}`);
    const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, TZ: 'UTC', NODE_ENV: 'test', MAMAGE_CONTAINER: '0',
      MAMAGE_DISTRIBUTED_RUNTIME: '0',
      DB_HOST: '127.0.0.1', DB_PORT: String(port),
      JWT_SECRET: 'isolated-workspace-verification-only-not-production',
      COS_SECRET_ID: '', COS_SECRET_KEY: '', COS_BUCKET: '', COS_BASE_URL: '',
      REDIS_URL: '', AI_VISION_PROVIDER: 'off', VIDEO_TRANSCRIPT_ENABLED: '0',
      AI_REQUEUE_ON_BOOT: '0', VIDEO_RENDER_RECOVER_ON_BOOT: '0',
      VIDEO_WORK_DIR: path.join(directory, 'video-work'), UPLOAD_ABS_DIR: path.join(directory, 'uploads'),
      UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image',
      INTERNAL_UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image' };
    async function run(args, testEnv) {
      const child = spawn(process.execPath, args, { cwd: serverRoot, env: { ...env, ...testEnv }, stdio: 'inherit' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
      try {
        const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
        if (status !== 0) throw Error(`${args[0]} failed with status ${status}`);
      } finally { clearTimeout(timer); }
    }
    let workspaceEnv;
    if (tests.some(test => test !== activitySuite)) {
      const name = `mamage_${crypto.randomBytes(5).toString('hex')}_workspace_test`;
      const password = crypto.randomBytes(24).toString('hex');
      await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`);
      await conn.changeUser({ database: name });
      await conn.query(fs.readFileSync(path.join(serverRoot, 'db/mamage_schema_only.sql'), 'utf8'));
      await conn.query("CREATE USER 'mamage_test'@'%' IDENTIFIED BY ?", [password]);
      await conn.query(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO 'mamage_test'@'%'`);
      workspaceEnv = { DB_USER: 'mamage_test', DB_PASSWORD: password, DB_NAME: name };
      await run(['scripts/run_migrations.js'], workspaceEnv);
    }
    for (const test of tests) {
      if (test === activitySuite) {
        const runId = crypto.randomBytes(8).toString('hex');
        const prefix = `mamage_activity_test_${runId}_`;
        const user = `activity_${runId}`;
        const password = crypto.randomBytes(24).toString('hex');
        // Only the final percent is a wildcard. Every underscore is literal.
        const grant = prefix.replaceAll('_', '\\_') + '%';
        await conn.query("CREATE USER ?@'%' IDENTIFIED BY ?", [user, password]);
        await conn.query(`GRANT ALL PRIVILEGES ON \`${grant}\`.* TO ?@'%'`, [user]);
        const files = fs.readdirSync(path.join(serverRoot, 'scripts')).filter(file => /^test_activity_.*\.js$/.test(file)).sort();
        if (!files.length) throw Error('No activity asset tests found');
        // Any incidental use of the app pool still targets this isolated server and account.
        await run(['--test', ...files.map(file => `scripts/${file}`)], {
          ...activityPythonEnv(),
          MAMAGE_ACTIVITY_TEST_RUN: runId, DB_USER: user, DB_PASSWORD: password, DB_NAME: prefix + 'unused',
        });
      } else {
        await run([`scripts/${test}.js`, ...(test === 'test_face_feedback_mysql' ? ['--temporary-db'] : [])], workspaceEnv);
      }
    }
    console.log(`Isolated workspace/distributed integration: all ${tests.length} suites passed; no production database used.`);
    passed = true;
  } finally {
    if (conn) await conn.end().catch(() => {});
    if (container) {
      try {
        if (!passed) fs.writeFileSync(log, execDocker(['logs', container], { stdio: ['ignore', 'pipe', 'pipe'] }));
      } finally { execDocker(['stop', '--time', '5', container]); }
    }
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM');
      const timer = setTimeout(() => daemon.kill('SIGKILL'), 15000);
      await exit; clearTimeout(timer);
    }
    if (socketDirectory) fs.rmSync(socketDirectory, { recursive: true, force: true });
    if (passed) fs.rmSync(directory, { recursive: true, force: true });
    else console.error(`Failed verification logs retained locally: ${directory}`);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
