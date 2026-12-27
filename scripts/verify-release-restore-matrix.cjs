#!/usr/bin/env node
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { mysqlImage } = require('./verify-workspace-db.cjs');
const { restoreContainer } = require('./verify-release-backup.cjs');
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');
const { newsPublications017 } = require('../apps/server/scripts/migration_schema_checks');

const activity014 = '20261226_014_activity_web_progress.sql';
const migration = filename => fs.readFileSync(path.join(__dirname,'../apps/server/scripts/migrations',filename),'utf8');
const fixtureSchema = `
CREATE TABLE projects (id INT PRIMARY KEY);
CREATE TABLE photos (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, uuid CHAR(36) NOT NULL,
  project_id INT, organization_id INT, unit_id INT, timeline_section_id INT, url VARCHAR(80),
  thumb_url VARCHAR(80), playback_url VARCHAR(80), type VARCHAR(10), title VARCHAR(40));
CREATE TABLE activity_web_polls (id INT PRIMARY KEY);
CREATE TABLE album_desktop_workspaces (id INT PRIMARY KEY);
CREATE TABLE face_search_grants (id INT PRIMARY KEY);
CREATE TABLE schema_migrations (filename VARCHAR(190) PRIMARY KEY);
CREATE TABLE video_projects (id BIGINT UNSIGNED PRIMARY KEY);
INSERT INTO projects VALUES (1);
INSERT INTO video_projects VALUES (1);
`;
const definer = "CREATE USER 'matrix_migrator'@'localhost';";
const grants = permissions => `GRANT ${permissions} ON drill.photos TO 'matrix_migrator'@'localhost';`;

function sourceScript() {
  const [alter, insert, update, ...extra] = migration(activity014).split(/(?=^CREATE TRIGGER )/m);
  assert.ok(insert?.startsWith('CREATE TRIGGER activity_web_media_insert ') &&
    update?.startsWith('CREATE TRIGGER activity_web_media_update ') && !extra.length,'Unexpected 014 trigger layout');
  return `
umask 077
mkdir /drill/data
opts=(--no-defaults --datadir=/drill/data --socket=/tmp/matrix.sock --pid-file=/tmp/matrix.pid
  --log-error=/tmp/matrix.log --skip-networking --mysqlx=OFF --secure-file-priv=NULL
  --innodb-buffer-pool-size=128M)
mysqld "\${opts[@]}" --initialize-insecure
mysqld "\${opts[@]}" --log-bin=/drill/binlog --server-id=1 --log-bin-trust-function-creators=OFF &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
cli=(mysql --no-defaults --protocol=socket --socket=/tmp/matrix.sock -uroot --batch --skip-column-names)
for i in {1..60}; do "\${cli[@]}" -e 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
[[ $("\${cli[@]}" -e 'SELECT @@log_bin, @@log_bin_trust_function_creators') == $'1\t0' ]]
"\${cli[@]}" -e 'CREATE DATABASE drill CHARACTER SET utf8mb4'
"\${cli[@]}" drill <<'MATRIX_SCHEMA'
${fixtureSchema}
${alter}
${definer}
${grants('TRIGGER, SELECT, UPDATE')}
MATRIX_SCHEMA
if "\${cli[@]}" --user=matrix_migrator drill 2>/tmp/binlog-authorization <<'MATRIX_TRIGGER'
${insert}
MATRIX_TRIGGER
then
  echo '014 trigger unexpectedly allowed with binlog trust disabled' >&2
  exit 1
fi
grep -q '^ERROR 1419 ' /tmp/binlog-authorization
"\${cli[@]}" -e 'SET GLOBAL log_bin_trust_function_creators = ON'
[[ $("\${cli[@]}" -e 'SELECT @@log_bin, @@log_bin_trust_function_creators') == $'1\t1' ]]
"\${cli[@]}" -e "CREATE USER 'matrix_without_trigger'@'localhost';
  GRANT SELECT, UPDATE ON drill.photos TO 'matrix_without_trigger'@'localhost';"
if "\${cli[@]}" --user=matrix_without_trigger drill 2>/tmp/binlog-authorization <<'MATRIX_TRIGGER'
${insert}
MATRIX_TRIGGER
then
  echo '014 trigger unexpectedly allowed without the table grant' >&2
  exit 1
fi
grep -q '^ERROR 1142 ' /tmp/binlog-authorization
"\${cli[@]}" --user=matrix_migrator drill <<'MATRIX_TRIGGER'
${insert}
${update}
MATRIX_TRIGGER
"\${cli[@]}" drill <<'MATRIX_COMPLETE'
${migration(videoPublications015)}
INSERT INTO video_publications VALUES (1,0,'wechat',1,'synthetic',CURRENT_TIMESTAMP(3));
${migration(newsPublications017)}
INSERT INTO news_publications (organization_id,unit_id,created_by,platform,title,body,url,content_hash,url_hash)
  VALUES (1,NULL,7,'wechat','title','copy','https://example.invalid/',UNHEX(SHA2('copy',256)),UNHEX(SHA2('https://example.invalid/',256))),
         (1,9,7,'wechat','title','copy','https://example.invalid/',UNHEX(SHA2('copy',256)),UNHEX(SHA2('https://example.invalid/',256)));
INSERT INTO schema_migrations VALUES ('${activity014}'), ('${videoPublications015}'), ('${newsPublications017}');
INSERT INTO photos (uuid,project_id,organization_id,url) VALUES (UUID(),1,1,'/matrix/photo.jpg');
MATRIX_COMPLETE
"\${cli[@]}" -e 'SET GLOBAL log_bin_trust_function_creators = OFF'
printf 'matrix-source\t%s\t1419\t1142\tverified\n' "$("\${cli[@]}" -e 'SELECT VERSION()')" >&2
mysqldump --no-defaults --protocol=socket --socket=/tmp/matrix.sock -uroot --single-transaction --quick \
  --no-tablespaces --set-gtid-purged=OFF --hex-blob --triggers drill | gzip -n
`;
}

function restoreScript(permissions) {
  const command = restoreContainer({}, {snapshotStdin:true}).command.at(-1);
  if (!permissions) return command;
  assert.ok(command.includes('    echo import\n') && command.includes('    echo checks\n'),
    'Cannot provision the isolated fixture definer');
  return command.replace('    echo import\n', `    "\${cli[@]}" -e "${definer}"
    echo import\n`).replace('    echo checks\n', `    "\${cli[@]}" -e "${grants(permissions)}"
    "\${cli[@]}" drill -e "SELECT 'news-017', unit_scope_id, personal_scope_id FROM news_publications
      WHERE organization_id=1 AND created_by=7 AND platform='wechat' AND title='title' AND body='copy'
        AND url='https://example.invalid/' AND content_hash=UNHEX(SHA2(body,256)) AND url_hash=UNHEX(SHA2(url,256))
        AND EXISTS (SELECT 1 FROM schema_migrations WHERE filename='${newsPublications017}') ORDER BY id"
    echo checks\n`);
}

function runMatrix(version, run) {
  mysqlImage(version);
  const source = run(sourceScript());
  assert.ifError(source.error);
  assert.equal(source.status,0,'Binlog-enabled migration fixture failed: ' + source.stderr.toString().trim());
  const prefix = version + '.';
  const origin = source.stderr.toString().split('\n').map(line => line.split('\t'))
    .find(parts => parts[0] === 'matrix-source' && parts[1]?.startsWith(prefix));
  assert.deepEqual(origin?.slice(2),['1419','1142','verified'],'Missing real binlog authorization evidence');
  const bytes = source.stdout;
  assert.ok(Buffer.isBuffer(bytes) && bytes[0] === 0x1f && bytes[1] === 0x8b,'Missing compressed dump');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const cases = [
    {name:'valid definer',permissions:'TRIGGER, SELECT, UPDATE'},
    {name:'missing definer',error:1449},
    {name:'definer without TRIGGER',permissions:'SELECT, UPDATE',error:1142},
  ];
  for (const {name,permissions,error} of cases) {
    const result = run(restoreScript(permissions),bytes);
    assert.ifError(result.error);
    const lines = result.stdout.toString().trim().split('\n');
    assert.deepEqual(lines.filter(line => line.startsWith('snapshot-sha256\t')),['snapshot-sha256\t' + digest],
      name + ' did not import the same compressed snapshot: ' + lines.join(' ') + ' ' + result.stderr?.toString().trim());
    if (error) {
      assert.equal(result.status,1,name + ' unexpectedly passed');
      assert.ok(lines.includes('activity-014-mysql-error ' + error),name + ' failed at a different check');
      assert.ok(!lines.some(line=>line.startsWith('restore-result\t')),name + ' issued a successful restore result');
    } else {
      assert.equal(result.status,0,'Restore with the intended definer failed: ' + lines.join(' '));
      assert.deepEqual(lines.at(-7)?.split('\t'),['restore-result',origin[1],'verified','verified'],
        'Expected the same MySQL version and verified 014/015');
      assert.deepEqual(lines.filter(line => line.startsWith('news-017\t')),['news-017\t0\t7','news-017\t9\t0'],
        'Expected both 017 scopes, binary hashes and migration receipt after restore');
      assert.deepEqual(lines.slice(-6),['9','1','1','0','0','3']);
    }
  }
  return {mysqlVersion:origin[1],databaseSHA256:digest,activity014:'verified',videoPublications015:'verified',newsPublications017:'verified',
    binlog:{untrustedError:1419,missingTriggerGrantError:1142,trusted:'verified'},definerFailures:[1449,1142]};
}

function dockerRunner(socket, image, config, spawn = spawnSync) {
  return (script,input) => {
    const name = 'mamage-restore-matrix-' + randomBytes(8).toString('hex');
    const call = (args, options) => spawn('docker',['--config',config,'--host','unix://' + socket,...args], {
      maxBuffer:1024*1024,timeout:120000,env:{PATH:process.env.PATH,HOME:config},...options,
    });
    try {
      return call(['run','--rm','--name',name,'--network','none','--pull=never','--read-only','--interactive',
        '--user','1000:1000','--cap-drop','ALL','--security-opt','no-new-privileges',
        '--tmpfs','/tmp:uid=1000,gid=1000,mode=0700,size=128m',
        '--tmpfs','/drill:uid=1000,gid=1000,mode=0700,size=768m',
        '--tmpfs','/var/lib/mysql:uid=1000,gid=1000,mode=0700,size=1m',
        '--entrypoint','bash',image,'-euo','pipefail','-c',script],{input});
    } finally {
      const result = call(['rm','--force','--volumes',name],{timeout:30000});
      assert.ok(!result.error && (result.status === 0 || /No such container/i.test(result.stderr?.toString())),
        'Could not clean up fixture container ' + name);
    }
  };
}

function main(args) {
  const {values} = parseArgs({args,options:{'mysql-version':{type:'string'},'docker-socket':{type:'string'},help:{type:'boolean'}}});
  if (values.help) {
    console.log('node scripts/verify-release-restore-matrix.cjs --mysql-version <8.4|9.6> [--docker-socket <local path>]');
    console.log('Requires the pinned image already loaded. Checks 014 binlog authorization and a same-snapshot 014/015/017 restore.');
    return;
  }
  const version = values['mysql-version'];
  const image = mysqlImage(version);
  const socket = values['docker-socket'] ?? '/var/run/docker.sock';
  assert.ok(path.isAbsolute(socket) && !socket.startsWith('//') && fs.statSync(socket).isSocket(),
    'Use an already running local Docker Unix socket');
  const config = fs.mkdtempSync(path.join(os.tmpdir(),'mamage-restore-matrix-'));
  try { console.log(JSON.stringify(runMatrix(version,dockerRunner(socket,image,config)))); }
  finally { fs.rmSync(config,{recursive:true,force:true}); }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { runMatrix, dockerRunner };
