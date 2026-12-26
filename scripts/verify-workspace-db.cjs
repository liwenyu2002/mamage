const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const load = createRequire(path.join(root, 'apps/server/package.json'));
const serverRoot = path.join(root, 'apps/server');
const activitySuite = 'test_activity_assets';
const activityOfflineFiles = new Set(['test_activity_assets.js', 'test_activity_image_cancellation.js']);
const collegeWindowSuite = 'test_college_window_mysql';
const externalImportFixtures = new Set(['test_external_import_jobs_db', 'test_project_external_import_db']);
const mysqlFixtures = new Map([
  ['test_ai_news_migration_009_mysql', 'test_ai_news_migration_009_mysql.js'],
  ['test_photo_upload_receipts_010_mysql', 'test_photo_upload_receipts_010_mysql.js'],
  ['test_ai_news_migration_011_mysql', 'test_ai_news_migration_011_mysql.js'],
  ['test_project_photo_page', 'test_project_photo_page.js'],
  ['test_album_desktop_homepage_mysql', 'test_album_desktop_homepage_mysql.cjs'],
  ['test_workspace_join_mysql', 'test_workspace_join_mysql.cjs'],
  [collegeWindowSuite, 'test_college_window_mysql.cjs'],
  ['test_group_rescue', 'test_group_rescue.js'],
  ['test_iam_mysql', 'test_iam_mysql.js'],
  ['test_wechat_monitor_database', 'test_wechat_monitor_database.js'],
  ...[...externalImportFixtures].map(name => [name, name + '.js']),
]);
const mysqlFixturePrivileges = new Map([
  ['test_ai_news_migration_011_mysql', 'SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER'],
  ['test_wechat_monitor_database', 'SELECT, INSERT, UPDATE, DELETE, CREATE'],
  ['test_group_rescue', 'SELECT, INSERT, UPDATE, DELETE, CREATE, TRIGGER'],
  ['test_iam_mysql', 'SELECT, INSERT, UPDATE, DELETE, CREATE, REFERENCES'],
]);
const suites = ['test_migration_recovery_mysql', 'test_workspace_access', 'test_workspace_share', 'test_workspace_copy',
  'test_workspace_internal_share_route', 'test_workspace_video_assets', 'test_workspace_desktop', ...mysqlFixtures.keys(),
  'test_photo_album_transfer', 'test_upload_commit_recovery_mysql', 'test_ai_media_revision', 'test_face_profile_maintenance', 'test_face_feedback_mysql', 'test_search_telemetry_mysql', 'test_distributed_runtime', 'test_wechat_archive_mysql', 'test_library_service', activitySuite];

function localDocker(env = process.env, execute = execFileSync) {
  const { DOCKER_CONTEXT: context, DOCKER_HOST: host, ...localEnv } = env;
  for (const key of ['DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) delete localEnv[key];
  const inspect = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
  // Match Docker's precedence while resolving context metadata without using the daemon.
  const endpoint = context || !host ? execute('docker', [...inspect, ...(context ? ['--', context] : [])], {
    env: localEnv, encoding: 'utf8', timeout: 5000,
  }).trim() : host;
  const unixSocket = /^unix:\/\/\/(?!\/)[^\0\r\n]+$/;
  const localPipe = /^npipe:\/\/\/\/\.\/pipe\/[^/\\\0\r\n]+$/i;
  if (!unixSocket.test(endpoint) && !localPipe.test(endpoint)) {
    throw Error('Isolated tests require a local Docker Unix socket or Windows named pipe');
  }
  return (args, { mysqlRootPassword, ...options } = {}) => execute('docker', ['--host', endpoint, ...args], {
    encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'], ...options,
    env: mysqlRootPassword === undefined ? localEnv : { ...localEnv, MYSQL_ROOT_PASSWORD: mysqlRootPassword },
  }).trim();
}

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

function mysqlFixtureOptions(env = process.env) {
  const { MAMAGE_MYSQL_FIXTURE_ID: id, DB_HOST: host, DB_PORT, DB_USER: user, DB_PASSWORD: password, DB_NAME: database } = env;
  const port = Number(DB_PORT);
  if (env.NODE_ENV !== 'test' || !/^[0-9a-f]{16}$/.test(id) || host !== '127.0.0.1' || !/^\d+$/.test(DB_PORT) ||
      port < 1024 || port > 65535 || user !== 'fixture_' + id || database !== 'mamage_mysql_fixture_' + id ||
      !/^[0-9a-f]{48}$/.test(password)) {
    throw Error('Run this fixture via npm run test:workspace:isolated with a generated local MySQL database.');
  }
  return { host, port, user, password, database, charset: 'utf8mb4', multipleStatements: true, connectTimeout: 1000 };
}

async function main() {
  const args = process.argv.slice(2);
  const containerized = args.includes('--docker');
  const strictOpenCV = args.includes('--strict-opencv');
  const requested = args.filter(arg => arg !== '--docker' && arg !== '--strict-opencv');
  if (requested.some(test => !suites.includes(test))) throw Error('Pass workspace suite names or omit them to run all');
  const tests = requested.length ? [...new Set(requested)] : suites;
  if (fs.existsSync(path.join(serverRoot, '.env'))) {
    throw Error('Isolated tests refuse apps/server/.env. Run from a clean checkout without production settings.');
  }
  const pythonEnv = tests.includes(activitySuite) ? activityPythonEnv() : {};
  if (strictOpenCV) {
    if (!tests.includes(activitySuite)) throw Error('--strict-opencv requires the ' + activitySuite + ' suite');
    const probe = spawnSync(pythonEnv.IMAGE_SIMILARITY_PYTHON_PATH || 'python3', ['-c', 'import cv2, numpy'], {
      env: { PATH: process.env.PATH, ...pythonEnv, PYTHONDONTWRITEBYTECODE: '1' },
      stdio: 'ignore', timeout: 10000,
    });
    if (probe.status !== 0) throw Error('--strict-opencv requires Python with cv2 and numpy');
  }
  const execDocker = containerized ? localDocker() : null;
  const mysql = load('mysql2/promise');
  const scratch = path.join(root, '.local');
  fs.mkdirSync(scratch, { recursive: true });
  const directory = fs.mkdtempSync(path.join(scratch, 'workspace-db-'));
  const datadir = path.join(directory, 'data');
  const log = path.join(directory, 'mysql.log');
  let daemon; let container; let conn; let exit; let socketDirectory; let passed = false;
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, TZ: 'UTC', NODE_ENV: 'test', MAMAGE_CONTAINER: '0',
    MAMAGE_DISTRIBUTED_RUNTIME: '0',
    DB_HOST: '127.0.0.1', DB_PORT: '1',
    JWT_SECRET: 'isolated-workspace-verification-only-not-production',
    COS_SECRET_ID: '', COS_SECRET_KEY: '', COS_BUCKET: '', COS_BASE_URL: '',
    REDIS_URL: '', AI_VISION_PROVIDER: 'off', VIDEO_TRANSCRIPT_ENABLED: '0',
    AI_REQUEUE_ON_BOOT: '0', VIDEO_RENDER_RECOVER_ON_BOOT: '0',
    VIDEO_WORK_DIR: path.join(directory, 'video-work'), UPLOAD_ABS_DIR: path.join(directory, 'uploads'),
    UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image',
    INTERNAL_UPLOAD_BASE_URL: 'http://127.0.0.1:1/api/image' };
  async function run(args, testEnv = {}, requireNoSkips = false) {
    const child = spawn(process.execPath, args, {
      cwd: serverRoot, env: { ...env, ...testEnv }, stdio: requireNoSkips ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    });
    let tapSummary = '';
    if (requireNoSkips) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        process.stdout.write(chunk);
        tapSummary = (tapSummary + chunk).slice(-8192);
      });
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
    try {
      const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      if (status !== 0) throw Error(`${args.join(' ')} failed with status ${status}`);
      if (requireNoSkips && (!/^# pass [1-9]\d*$/m.test(tapSummary) || !/^# skipped 0$/m.test(tapSummary))) {
        throw Error('--strict-opencv requires the activity suite to finish with passing tests and no skips');
      }
    } finally { clearTimeout(timer); }
  }

  try {
    const binary = process.env.MAMAGE_TEST_MYSQLD || 'mysqld';
    let port;
    let socketPath;
    const rootPassword = containerized ? crypto.randomBytes(24).toString('hex') : '';
    if (containerized) {
      const dockerfile = fs.readFileSync(path.join(root, 'deploy/docker/Dockerfile.mysql.compat'), 'utf8');
      const image = dockerfile.match(/^FROM (mysql:[^@\s]+@sha256:[a-f0-9]{64}) AS entrypoint$/m)?.[1];
      if (!image) throw Error('Expected the pinned MySQL image from Dockerfile.mysql.compat');
      container = execDocker(['run', '--detach', '--rm', '--publish', '127.0.0.1::3306',
        '--env', 'MYSQL_ROOT_HOST=%', '--env', 'MYSQL_ROOT_PASSWORD', image, '--mysqlx=OFF', '--skip-log-bin'],
      { mysqlRootPassword: rootPassword });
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
    env.DB_PORT = String(port);
    let workspaceEnv;
    if (tests.some(test => test !== activitySuite && !mysqlFixtures.has(test))) {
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
        // The two fixture-only activity files run in scripts/ci.sh.
        const files = fs.readdirSync(path.join(serverRoot, 'scripts'))
          .filter(file => /^test_activity_.*\.js$/.test(file) && !activityOfflineFiles.has(file)).sort();
        if (!files.length) throw Error('No activity asset tests found');
        // Any incidental use of the app pool still targets this isolated server and account.
        await run(['--test', ...(strictOpenCV ? ['--test-reporter=tap'] : []), ...files.map(file => `scripts/${file}`)], {
          ...pythonEnv,
          MAMAGE_ACTIVITY_TEST_RUN: runId, DB_USER: user, DB_PASSWORD: password, DB_NAME: prefix + 'unused',
        }, strictOpenCV);
      } else if (mysqlFixtures.has(test)) {
        const id = crypto.randomBytes(8).toString('hex');
        const database = 'mamage_mysql_fixture_' + id;
        const user = 'fixture_' + id;
        const password = crypto.randomBytes(24).toString('hex');
        await conn.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [database]);
        await conn.query("CREATE USER ?@'%' IDENTIFIED BY ?", [user, password]);
        // The child owns the fixture tables but cannot access another schema.
        const migrated = externalImportFixtures.has(test);
        const triggers = test === collegeWindowSuite || migrated ? ', TRIGGER' : '';
        const privileges = mysqlFixturePrivileges.get(test) ??
          `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES${triggers}`;
        await conn.query(`GRANT ${privileges} ON ??.* TO ?@'%'`, [
          database.replaceAll('_', '\\_'), user,
        ]);
        const fixtureEnv = {
          MAMAGE_MYSQL_FIXTURE_ID: id, DB_NAME: database, DB_USER: user, DB_PASSWORD: password,
        };
        if (migrated) {
          await conn.changeUser({ database });
          await conn.query(fs.readFileSync(path.join(serverRoot, 'db/mamage_schema_only.sql'), 'utf8'));
          await run(['scripts/run_migrations.js'], fixtureEnv);
          const [org] = await conn.query("INSERT INTO organizations (name) VALUES ('External import fixture')");
          await conn.query(`INSERT INTO users (student_no, name, role, organization_id, view_organization_photos)
            VALUES ('external-test', 'External import fixture', 'admin', ?, 1)`, [org.insertId]);
          await conn.query("INSERT IGNORE INTO role_permissions (role, permission) VALUES ('admin','photos.view'), ('admin','projects.create'), ('admin','upload.photo')");
        }
        await run(['--test', `scripts/${mysqlFixtures.get(test)}`], fixtureEnv);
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

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { localDocker, mysqlFixtureOptions };
