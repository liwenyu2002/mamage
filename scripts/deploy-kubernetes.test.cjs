const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createPodImageVerifier } = require('./deploy-kubernetes-image.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { quote, targetOptions, releasePreflight, releaseSpacePreflight, trafficLabel, verifiedApiLabel } = require('./deploy-kubernetes.cjs');
const {
  main, merge, assertReleaseMigrations, importReleaseImage, switchRelease, releaseStageValues, verifyWebHandoff, endpointsReady,
  buildReleaseApi, guardedHelmFlags, assertCandidateCapacity, cleanStagedSource, candidateTag,
  workerRequirements, incompatibleWorkerMigrations, assertCompatibleApiWorkers,
  assertDatabaseTarget, assertGuardDatabaseTarget, verifyDatabaseReplicas, assertReleaseSourceCompatibility,
  assertProtectedSnapshot
} = require('./deploy-kubernetes-remote.cjs');
const { assertLegacyHandoff } = require('./deploy-remote.cjs');
const { news009, upload010, news011, archive012, photoIndex013 } = require('./maintenance-release-preflight.cjs');
const activityWebProgress014 = '20261226_014_activity_web_progress.sql';
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');
test('deployment uses the school cluster, validates targets and only accepts immutable native bases', () => {
  assert.equal(targetOptions({}).host, 'ubuntu@10.1.131.37');
  for (const env of [{ MAMAGE_DEPLOY_HOST: 'host;exit' }, { MAMAGE_NAMESPACE: '../db' }, { MAMAGE_COMPAT_BASE_IMAGE: 'api:latest' }]) {
    assert.throws(() => targetOptions(env));
  }
  assert.equal(targetOptions({ MAMAGE_COMPAT_BASE_IMAGE: 'sha256:' + 'a'.repeat(64) }).base, 'sha256:' + 'a'.repeat(64));
});

test('SSH aliases keep the school profile and custom deployments must explicitly choose another release', () => {
  const { assertSchoolBases } = require('./deploy-kubernetes.cjs');
  const defaults = targetOptions({});
  const alias = targetOptions({MAMAGE_DEPLOY_HOST:'school-jump-alias'});
  assert.deepEqual(alias, {...defaults,host:'school-jump-alias'});
  assert.equal(alias.profile,'school');
  assert.throws(() => targetOptions({MAMAGE_DEPLOY_PROFILE:'custom'}), /requires MAMAGE_DEPLOY_HOST/);
  assert.throws(() => targetOptions({MAMAGE_DEPLOY_PROFILE:'custom', MAMAGE_DEPLOY_HOST:alias.host}), /reserved for the school profile/);
  assert.throws(() => targetOptions({MAMAGE_DEPLOY_HOST:alias.host, MAMAGE_NAMESPACE:'staging'}), /use custom/);
  assert.throws(() => targetOptions({MAMAGE_DEPLOY_PROFILE:'unknown'}), /must be school or custom/);
  assert.throws(() => assertSchoolBases(targetOptions({ MAMAGE_DEPLOY_HOST:alias.host, MAMAGE_COMPAT_BUILD:'0' })),
    /require a pinned compatible API base/);
  const custom = targetOptions({MAMAGE_DEPLOY_PROFILE:'custom', MAMAGE_DEPLOY_HOST:'staging',
    MAMAGE_NAMESPACE:'staging', MAMAGE_COMPAT_BUILD:'0'});
  assert.deepEqual(custom, {profile:'custom',host:'staging',namespace:'staging',release:'school',base:'',webBase:'',compatibility:false});
});

test('School API preflight checks the selected config ID, both recipes and the complete lockfile', t => {
  const { verifySchoolApiBase } = require('./deploy-api-base.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mamage-school-base-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const receipt = path.join(dir,'api-base.identity');
  const id = 'sha256:' + 'a'.repeat(64);
  const otherId = 'sha256:' + 'b'.repeat(64);
  const revision = 'c'.repeat(40);
  const registry = 'example.invalid/namespace/api@' + otherId;
  fs.writeFileSync(receipt, `${id} linux/amd64 ${revision}\n`);
  const candidate = file => fs.readFileSync(path.join(__dirname,'..',file));
  const recipes = Object.fromEntries(['Dockerfile.api','Dockerfile.api.compat'].map(name =>
    [name,createHash('sha256').update(candidate('deploy/docker/' + name)).digest('hex')]));
  const lockBytes = candidate('apps/server/package-lock.json');
  const evidence = {compatible:true,recipes,lockSHA256:createHash('sha256').update(lockBytes).digest('hex')};
  const calls = [];
  const verify = ({reference = id, identity = [id,'linux','amd64',revision], data = evidence,
    receiptPath = receipt, readCandidate = candidate} = {}) =>
    verifySchoolApiBase({reference, receipt:receiptPath, readCandidate, run:(...args) => {
      calls.push(args);
      if (args[1] === 'image') {
        assert.deepEqual(args.slice(0,4),['docker','image','inspect','--format']);
        assert.equal(args.at(-1),reference);
        return identity.map(value => JSON.stringify(value)).join('\n');
      }
      assert.deepEqual(args.slice(0,13), ['docker','run','--rm','--pull=never','--network=none','--read-only',
        '--user','1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges','--entrypoint','node',id]);
      return JSON.stringify(data);
    }});
  assert.equal(verify(), id);
  assert.equal(verify({reference:registry,receiptPath:''}), id);
  assert.throws(() => verify({identity:[otherId,'linux','amd64',revision]}), /config ID mismatch/);
  assert.throws(() => verify({identity:[id,'linux','arm64',revision]}), /linux\/amd64/);
  assert.throws(() => verify({identity:[id,'linux','amd64','d'.repeat(40)]}), /receipt does not match/);
  assert.throws(() => verify({data:{...evidence,compatible:false}}), /compatible runtime profile/);
  assert.throws(() => verify({data:{...evidence,recipes:{}}}), /no verifiable Dockerfile.api recipe/);
  assert.throws(() => verify({data:{...evidence,recipes:{...recipes,'Dockerfile.api':'d'.repeat(64)}}}), /Dockerfile.api changed/);
  const changedLock = JSON.parse(lockBytes);
  changedLock.packages[''].dependencies['new-pure-js-fixture'] = '1.0.0';
  changedLock.packages['node_modules/new-pure-js-fixture'] = {version:'1.0.0'};
  const { checkLock } = require('../deploy/docker/check-api-base.cjs');
  assert.doesNotThrow(() => checkLock(JSON.parse(lockBytes),changedLock));
  const readCandidate = file => file === 'apps/server/package-lock.json'
    ? Buffer.from(JSON.stringify(changedLock,null,2) + '\n') : candidate(file);
  assert.throws(() => verify({readCandidate}), /lockfile differs from the candidate/);
  assert.throws(() => verify({ data:{...evidence,lockSHA256:undefined} }), /lockfile differs from the candidate/);
  assert.ok(calls.every(args => args[1] === 'image' || args.includes('--pull=never')));
});

test('shell quoting preserves literal arguments without expansion and release values merge without mutation', () => {
  const value = "a'$(echo untrusted); b";
  assert.equal(execFileSync('sh', ['-c', `printf %s ${quote(value)}`], { encoding: 'utf8' }), value);
  const before = { images: { api: { digest: 'old' }, web: { digest: 'keep' } }, config: { MODEL: 'keep' } };
  const next = merge(before, { images: { api: { digest: 'new' } }, backup: { enabled: true } });
  assert.equal(next.images.web.digest, 'keep'); assert.equal(before.images.api.digest, 'old');
  assert.equal(next.config.MODEL, 'keep'); assert.equal(next.backup.enabled, true);
});
test('release captures effective Helm defaults, not just explicitly overridden values', () => {
  const source = fs.readFileSync(require.resolve('./deploy-kubernetes-remote.cjs'), 'utf8');
  assert.match(source, /helm\('get', 'values', options.release, '-n', options.namespace, '--all', '-o', 'json'\)/);
});

test('snapshot diagnostics count changes by collection without exposing protected values', () => {
  const hash = 'a'.repeat(64);
  const before = {
    counts: [
      {organization_id: 583102, unit_id: null, albums: 2, photos: 9},
      {organization_id: 583102, unit_id: 583201, albums: 2, photos: 11}
    ],
    folders: [
      {organization_id: 583102, unit_key: 'private-folder-key', revision: 1, sha: hash},
      {organization_id: 583102, unit_key: 'private-missing-folder', revision: 1, sha: hash}
    ],
    grants: [{organization_id: 583102, user_id: 583301, granted_by: 583401, college_wide: 0}]
  };
  assert.doesNotThrow(() => assertProtectedSnapshot(before, structuredClone(before)));

  const after = structuredClone(before);
  after.counts[0].photos = 10;
  after.counts[1].photos = 10; // Equal totals across groups must still show both directions.
  after.counts[1].albums = 1;
  after.folders[0].sha = 'b'.repeat(64);
  after.folders.splice(1, 1, {organization_id: 583102, unit_key: 'private-added-folder', revision: 1, sha: hash});
  after.grants[0].college_wide = 1;
  assert.throws(() => assertProtectedSnapshot(before, after), error => {
    assert.match(error.message, /albums \(groups increased=0, decreased=1\)/);
    assert.match(error.message, /photos \(groups increased=1, decreased=1\)/);
    assert.match(error.message, /album folders \(added=1, missing=1, updated=1\)/);
    assert.match(error.message, /face-search grants \(added=0, missing=0, updated=1\)/);
    assert.match(error.message, /cannot confirm or rule out data loss.*traffic-recovery\.json/);
    for (const output of [error.message, error.stack, JSON.stringify(error)]) {
      assert.doesNotMatch(output, /583[0-9]{3}|private-(?:folder|missing|added)|a{64}|b{64}/);
    }
    return true;
  });

  const reordered = {...before, folders: before.folders.toReversed()};
  assert.throws(() => assertProtectedSnapshot(before, reordered), /album folders rows differ with no measured row delta/);
});

test('preflight checks the candidate migration list against the live database ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-release-schema-'));
  try {
    const write = name => fs.writeFileSync(path.join(dir, name), '');
    assert.throws(() => assertReleaseMigrations([], dir), /No migration files/);
    write('old.sql');
    write('.hidden.sql');
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql'], dir));
    write('new.SQL');
    assert.throws(() => assertReleaseMigrations(['old.sql'], dir), /new\.SQL/);
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql', 'new.SQL', 'later.sql'], dir));
    for (const protectedMigration of [news009, upload010, news011, archive012, activityWebProgress014]) {
      assert.throws(() => assertReleaseMigrations(['old.sql','new.SQL',protectedMigration], dir), /cannot roll back across protected migrations/);
    }
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql','new.SQL',photoIndex013], dir));
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql','new.SQL',videoPublications015], dir));
    write(videoPublications015);
    assert.throws(() => assertReleaseMigrations(['old.sql','new.SQL'], dir), /015_video_publications/);
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql','new.SQL',videoPublications015], dir));
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

function workerFixture(t, migrations = [news009, news011]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'mamage-worker-compat-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const directory = path.join(root,'scripts/migrations');
  const write = (file,content) => {
    file = path.join(root,file);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,content);
  };
  for (const name of migrations) write('scripts/migrations/'+name,'SELECT 1;');
  const writeWorker = (compatible, extra = '') => {
    write('lib/ai_job_worker.js', compatible
      ? "async function run(job) { if (job.dispatch_started_at) throw Error('MODEL_OUTCOME_UNKNOWN'); await startNewsDispatch(job.organization_id); }" + extra
      : 'async function run(job) { await startJob(job.organization_id); }');
    write('lib/queries/ai_news.js',
      "const scope = 'organization_id, client_request_id, request_hash'; " +
      "const dispatch = 'dispatch_started_at IS NULL'; const receipts = 'INSERT INTO ai_news_job_receipts';");
  };
  const writeOverlap = ({ upload = true, archive = true } = {}) => {
    write('routes/upload.js', upload
      ? 'await uploadDao.claimPhotoUpload(); await uploadDao.finishPhotoUpload();' : '');
    write('lib/queries/upload.js', 'INSERT INTO photo_upload_receipts');
    write('lib/activity_article_archive.js', 'FROM activity_article_archive_images');
    write('lib/activity_article_images.js', 'await insertArchivedImages(');
    write('lib/queries/activity_assets.js', 'INSERT INTO activity_article_archive_images');
    write('lib/queries/activity_related_albums.js', archive ? 'INSERT INTO activity_article_archive_images' : '');
  };
  return {root,directory,write,writeWorker,writeOverlap};
}

function runningApiFixture() {
  const image = 'mamage-api@sha256:'+'a'.repeat(64);
  const spec = {containers:[{name:'api',image,securityContext:{readOnlyRootFilesystem:true}}]};
  const deployment = {spec:{replicas:2,template:{spec}}};
  const pods = ['api-a','api-b'].map(name=>({metadata:{name,uid:name},spec:structuredClone(spec),status:{
    containerStatuses:[{name:'api',ready:true,imageID:image,containerID:'containerd://'+name,state:{running:{}}}]
  }}));
  return {deployment,pods};
}

test('applied 011 still blocks an old worker even when its image contains the exact SQL', t=>{
  const {root,directory,writeWorker,write} = workerFixture(t);
  const requirements = workerRequirements(directory);
  assert.doesNotThrow(()=>assertReleaseMigrations([news009,news011],directory));
  writeWorker(false);
  assert.deepEqual(incompatibleWorkerMigrations(root,requirements),[news011]);
  writeWorker(true,'\n// a newer compatible revision');
  assert.deepEqual(incompatibleWorkerMigrations(root,requirements),[]);
  write('scripts/migrations/'+news011,'SELECT 2;');
  assert.deepEqual(incompatibleWorkerMigrations(root,requirements),[news011]);
});

test('only a settled compatible API baseline can roll forward after maintenance', t=>{
  const newer = workerFixture(t), legacy = workerFixture(t);
  newer.writeWorker(true);
  legacy.writeWorker(false);
  const requirements = workerRequirements(newer.directory);
  const {deployment,pods} = runningApiFixture();
  let lastPodRoot = legacy.root;
  const probes = [];
  const check = () => assertCompatibleApiWorkers({deployment,requirements,release:'school',
    json: (...args) => {
      assert.deepEqual(args,['get','pods','-l','app.kubernetes.io/instance=school,app.kubernetes.io/component=api']);
      return {items:pods};
    },
    kube: (...args) => {
      assert.deepEqual(args.slice(2,7),['-c','api','--','node','-e']);
      probes.push(args[1]);
      const root = args[1] === 'pod/api-a' ? newer.root : lastPodRoot;
      return execFileSync(process.execPath,['-e',args[7].replace("('/app',", '(' + JSON.stringify(root) + ',')],{encoding:'utf8'});
    }
  });
  assert.throws(check,/Ordinary release requires compatible API replicas.*Incompatible API code in api-b/);
  lastPodRoot = newer.root;
  probes.length = 0;
  check();
  assert.deepEqual(probes,['pod/api-a','pod/api-b']);
  pods[1].spec.containers[0].image = 'mamage-api@sha256:'+'b'.repeat(64);
  assert.throws(check,/mixed API replica: api-b/);
  deployment.spec.template.spec.containers[0].image = 'mamage-api:mutable';
  assert.throws(check,/digest-pinned image/);
});

test('010 and 012 require compatible write paths even with identical SQL and an applied ledger', t => {
  const current = workerFixture(t, [upload010, archive012]);
  const older = workerFixture(t, [upload010, archive012]);
  current.writeOverlap();
  const requirements = workerRequirements(current.directory);
  assert.doesNotThrow(() => assertReleaseMigrations([upload010, archive012], current.directory));
  older.writeOverlap({ upload:false });
  assert.deepEqual(incompatibleWorkerMigrations(older.root, requirements), [upload010]);
  older.writeOverlap({ archive:false });
  assert.deepEqual(incompatibleWorkerMigrations(older.root, requirements), [archive012]);
  assert.throws(() => assertReleaseSourceCompatibility(current.root, older.root), new RegExp(archive012));
  assert.throws(() => assertReleaseSourceCompatibility(older.root, current.root), new RegExp(archive012));
  older.writeOverlap();
  current.write('scripts/migrations/' + photoIndex013, 'SELECT 1;');
  assert.doesNotThrow(() => assertReleaseSourceCompatibility(older.root, current.root));
});

test('014 requires both releases to understand visual checkpoints and media revisions', t => {
  const before = workerFixture(t, [photoIndex013]);
  const current = workerFixture(t, [photoIndex013, activityWebProgress014]);
  const next = workerFixture(t, [photoIndex013, activityWebProgress014]);
  const compatible = ({write}, extra = '') => {
    write('lib/activity_web_worker.js', 'if (job.localDue) await dao.markVisualProgress(db, job, now);' + extra);
    write('lib/queries/activity_web.js', 'p.activity_media_version>? UPDATE activity_web_polls SET last_visual_at=?,last_visual_photo=?');
    write('lib/queries/activity_web_album.js', 'SELECT p.activity_media_version AS photoVersion');
  };
  compatible(current);
  compatible(next, '\n// Different release with the same worker contract');
  const requirements = workerRequirements(current.directory);
  assert.deepEqual(requirements.map(({migration}) => migration), [activityWebProgress014]);
  assert.throws(() => assertReleaseMigrations([photoIndex013], current.directory), /separately verify candidate database migrations.*014/);
  assert.doesNotThrow(() => assertReleaseMigrations([photoIndex013, activityWebProgress014], current.directory));
  assert.throws(() => assertReleaseSourceCompatibility(before.root, current.root), /separate handoff.*014/);
  assert.throws(() => assertReleaseSourceCompatibility(current.root, before.root), /separate handoff.*014/);
  assert.doesNotThrow(() => assertReleaseSourceCompatibility(current.root, next.root));
  assert.doesNotThrow(() => assertReleaseSourceCompatibility(next.root, current.root));
  next.write('lib/activity_web_worker.js', 'if (job.localDue) await dao.scheduleAgain(db, job);');
  assert.deepEqual(incompatibleWorkerMigrations(next.root, requirements), [activityWebProgress014]);
  const process = {name:'mamage-server',pm2_env:{pm_cwd:current.root}};
  assert.throws(() => assertLegacyHandoff([process], next.root), /separate handoff.*014/);
  compatible(next);
  next.write('scripts/migrations/' + activityWebProgress014, 'SELECT 2;');
  assert.throws(() => assertReleaseSourceCompatibility(current.root, next.root), /separate handoff.*014/);
});

test('legacy deployment and rollback check every PM2 API process against the target release', t => {
  const old = workerFixture(t, []);
  const next = workerFixture(t, [upload010, archive012, photoIndex013]);
  next.writeOverlap();
  const process = fixture => ({name:'mamage-server',pm2_env:{pm_cwd:fixture.root}});
  assert.throws(() => assertLegacyHandoff([process(old)], next.root), /separate handoff/);
  assert.throws(() => assertLegacyHandoff([process(next)], old.root), /separate handoff/);
  assert.throws(() => assertLegacyHandoff([process(next),process(old)], next.root), /separate handoff/);
  assert.doesNotThrow(() => assertLegacyHandoff([process(next),process(next)], next.root));
});

test('database target uses Secret precedence and permits a rotated Secret for the same endpoint', () => {
  const encoded = value => Buffer.from(value).toString('base64');
  const baseline = {host:'db.fixture', port:3306, database:'workspace'};
  const data = {DB_HOST:encoded('db.fixture'), DB_NAME:encoded('workspace')};
  assert.doesNotThrow(() => assertDatabaseTarget({existingSecret:'rotated', config:{DB_HOST:'ignored'}}, {data}, baseline));
  assert.throws(() => assertDatabaseTarget({config:{}}, {data:{...data, DB_NAME:encoded('other')}}, baseline), /cannot change the database/);
  assert.throws(() => assertDatabaseTarget({config:{DB_PORT:'3307'}}, {data}, baseline), /cannot change the database/);
});

test('a changed Secret or ConfigMap cannot silently redirect a fresh API guard', () => {
  const baseline = {host:'db.fixture', port:3306, database:'workspace'};
  const {deployment} = runningApiFixture();
  deployment.spec.template.spec.containers[0].envFrom = [
    {configMapRef:{name:'config'}}, {secretRef:{name:'runtime'}}
  ];
  const state = {
    config:{data:{DB_HOST:'db.fixture', DB_NAME:'old-config'}},
    runtime:{data:{DB_NAME:Buffer.from('workspace').toString('base64')}}
  };
  const json = (_get, _resource, name) => state[name];
  assert.doesNotThrow(() => assertGuardDatabaseTarget(json, deployment, baseline));
  state.config.data.DB_HOST = 'other.fixture';
  assert.throws(() => assertGuardDatabaseTarget(json, deployment, baseline), /guard would use a different database/);
});

test('database verification rejects mismatched servers and ledgers across API replicas', () => {
  const pods = ['api-a','api-b'].map(name => ({metadata:{name,uid:name}}));
  const env = {DB_HOST:'db.fixture',DB_NAME:'workspace'};
  const serverUuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const state = {schemaName:'workspace', env, serverUuid, applied:[news009,news011]};
  const responses = {'pod/api-a':state, 'pod/api-b':{...state, applied:[news011,news009]}};
  const kube = (...args) => {
    if (args[0] === 'get') return JSON.stringify(pods.find(pod => pod.metadata.name === args[2]));
    assert.deepEqual(args.slice(2,7), ['-c','api','--','node','-e']);
    assert.match(args[7], /SELECT DATABASE\(\) AS schemaName, @@server_uuid/);
    return 'db fixture diagnostic\n' + JSON.stringify(responses[args[1]]);
  };
  const baseline = verifyDatabaseReplicas(kube, pods);
  assert.equal(baseline.serverUuid, serverUuid);
  responses['pod/api-b'] = {...state, serverUuid:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'};
  assert.throws(() => verifyDatabaseReplicas(kube, pods, baseline), /disagree on database identity/);
  responses['pod/api-b'] = {...state, applied:[news009]};
  assert.throws(() => verifyDatabaseReplicas(kube, pods, baseline), /migration ledger/);
});

test('publish requires a successful main push for the exact revision and both mirror tips', () => {
  const { verifiedRun, checkTips } = require('./deploy-kubernetes.cjs');
  const sha = 'a'.repeat(40);
  const run = { databaseId:123, headSha:sha, headBranch:'main', event:'push', status:'completed', conclusion:'success' };
  assert.equal(verifiedRun([run],sha),123);
  for (const mismatch of [{status:'in_progress'}, {event:'pull_request'}, {headBranch:'dev'}, {headSha:'b'.repeat(40)}]) {
    assert.equal(verifiedRun([{...run,...mismatch}],sha),null);
  }
  assert.throws(()=>verifiedRun([{...run,conclusion:'failure'},run],sha), /failed/);
  assert.throws(()=>checkTips(sha,[sha,'b'.repeat(40)]),/mirror/);
  assert.throws(()=>checkTips(sha,[sha]),/mirror/);
  assert.doesNotThrow(()=>checkTips(sha,[sha,sha]));
});

test('release images only serve candidate sources and verify every static file before import', () => {
  const web = fs.readFileSync(path.resolve(__dirname,'../deploy/docker/Dockerfile.web.release'),'utf8');
  const api = fs.readFileSync(path.resolve(__dirname,'../deploy/docker/Dockerfile.api.refresh'),'utf8');
  const script = fs.readFileSync(require.resolve('./deploy-kubernetes-remote.cjs'),'utf8');
  assert.match(web, /RUN rm -rf \/usr\/share\/nginx\/html\b[^]*USER 101[^]*COPY release-web\//);
  assert.match(api, /find \/app -mindepth 1 -maxdepth 1 ! -name node_modules [^]*COPY --chown=node:node apps\/server\//);
  assert.match(script, /assert\.equal\(imageFiles, artifactFiles[^]*images\[component\] = importReleaseImage\(/);
});

function stagedSourceFixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-source-stage-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const sha = 'a'.repeat(40), stageId = sha + '-1700000000000-' + 'b'.repeat(16);
  const parent = path.join(home, 'mamage-releases', stageId);
  const root = path.join(parent, 'source');
  const archive = path.join(home, 'mamage-deploy/releases', sha+'-1700000000001');
  const pointer = path.join(home, 'mamage-deploy/current-kubernetes-release.json');
  const receipt = {sha, stageId, archive, dataVerified:true};
  const evidence = [path.join(parent, '.source-stage'), path.join(parent, 'release-values.private.json'),
    path.join(archive, 'database-before.sql.gz'), path.join(archive, 'api-build.log'),
    path.join(home, 'mamage-releases', sha+'-1600000000000', 'old-source.js')];
  const write = (file, value = 'fixture') => {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, value);
  };
  evidence.forEach(file=>write(file));
  write(evidence[0], stageId);
  write(path.join(root, 'release-web/index.html'));
  write(path.join(root, 'apps/server/app.js'));
  write(path.join(archive, 'receipt.json'), JSON.stringify(receipt));
  write(pointer, JSON.stringify(receipt));
  return {options:{root, home, sha, stageId, archive, guards:[], retentionHealthy:true}, evidence, receipt, pointer, write};
}

test('successful release removes only its disposable source and Web tree', t => {
  const {options, evidence, pointer} = stagedSourceFixture(t);
  assert.equal(cleanStagedSource(options), true);
  assert.ok(!fs.existsSync(options.root));
  assert.equal(cleanStagedSource(options), false);
  for (const file of [...evidence, pointer, path.join(options.archive, 'receipt.json')]) assert.ok(fs.existsSync(file));
});

test('unfinished, legacy and mismatched releases preserve the staged tree', t => {
  const {options, receipt, pointer, write} = stagedSourceFixture(t);
  for (const changes of [{stageId:undefined}, {guards:['unresolved-guard']}, {retentionHealthy:false}]) {
    assert.equal(cleanStagedSource({...options, ...changes}), false);
  }
  write(pointer, JSON.stringify({...receipt, stageId:'another-stage'}));
  assert.throws(()=>cleanStagedSource(options), /matching published release pointer/);
  write(pointer, JSON.stringify(receipt));
  const attention = path.join(options.archive, 'attention.json');
  write(attention);
  assert.throws(()=>cleanStagedSource(options), /requires investigation/);
  fs.unlinkSync(attention);
  fs.unlinkSync(path.join(options.archive, 'receipt.json'));
  assert.throws(()=>cleanStagedSource(options), {code:'ENOENT'});
  assert.ok(fs.existsSync(path.join(options.root, 'release-web/index.html')));
});

test('source cleanup refuses a mismatched stage, marker or symlinked source directory', t => {
  const {options, evidence, write} = stagedSourceFixture(t);
  assert.throws(()=>cleanStagedSource({...options, root:path.dirname(options.root)}), /stage path/);
  write(evidence[0], 'another-stage');
  assert.throws(()=>cleanStagedSource(options), /marker does not match/);
  write(evidence[0], options.stageId);
  const unrelated = path.join(options.home, 'unrelated');
  fs.renameSync(options.root, unrelated);
  fs.symlinkSync(unrelated, options.root);
  assert.throws(()=>cleanStagedSource(options), /Unsafe source stage directory/);
  assert.ok(fs.existsSync(path.join(unrelated, 'release-web/index.html')));
});

test('school window restores the exact Linux ACL and refuses concurrent edits', t => {
  if (process.platform !== 'linux' || require('node:child_process').spawnSync('setfacl', ['--version']).status !== 0)
    return t.skip('Requires Linux POSIX ACL tools');
  execFileSync('bash', [path.join(__dirname, 'test-school-release-window.sh')]);
});

test('release paths are checked before transfer without provisioning or changing permissions', t => {
  const { releaseDirectories } = require('./release-attempts.cjs');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-roots-'));
  t.after(() => fs.rmSync(home, {recursive:true,force:true}));
  releaseDirectories(home);
  assert.deepEqual(fs.readdirSync(home), []);
  const roots = [home, path.join(home,'mamage-deploy'), path.join(home,'mamage-deploy/releases'), path.join(home,'mamage-releases')];
  releaseDirectories(home, true);
  for (const dir of roots) {
    fs.chmodSync(dir, 0o770);
    assert.throws(() => releaseDirectories(home), e => e.message.includes(dir) && e.message.includes('0770'));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o770);
    fs.chmodSync(dir, 0o750);
  }
  releaseDirectories(home);
  fs.rmdirSync(roots[3]);
  fs.symlinkSync(roots[1], roots[3]);
  assert.throws(() => releaseDirectories(home), /Unsafe release/);
  assert.equal(require('../package.json').scripts['release:plan-failed'], 'node scripts/release-admin.cjs plan-failed');
});

test('release source keeps the pinned server and build inputs without resending the Web tree or design prototypes', t => {
  const { releaseSourceArchive } = require('./deploy-kubernetes.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-source-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
  git('init', '-q');
  const keep = ['.dockerignore', 'apps/server/app.js', 'apps/server/scripts/migrations/upgrade.sql',
    'scripts/deploy-kubernetes-remote.cjs', 'deploy/helm/mamage/Chart.yaml', 'deploy/docker/Dockerfile.web.release',
    'docs/integrations/library/openapi.yaml', 'apps/webhooks/index.js'];
  for (const name of [...keep, 'apps/web/src/App.jsx', 'apps/web/package.json', 'docs/prototypes/design.png',
    'docs/audits/history.md', 'docs/research/notes.md', 'scripts/release.test.cjs', 'scripts/development/setup.test.cjs']) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive:true});
    fs.writeFileSync(path.join(root, name), 'committed');
  }
  git('add', '-f', '.');
  const tree = git('write-tree');
  fs.writeFileSync(path.join(root, 'apps/server/app.js'), 'uncommitted');
  const input = releaseSourceArchive(root, tree);
  const tar = (...args) => execFileSync('tar', args, {input, encoding:'utf8'});
  assert.deepEqual(tar('-tf', '-').trim().split('\n').filter(name => !name.endsWith('/')).sort(), keep.sort());
  assert.equal(tar('-xOf', '-', 'apps/server/app.js'), 'committed');
});

test('upload failures record verified remnants before any build and check peak space before transfer', async t => {
  const { uploadReleaseStage } = require('./deploy-kubernetes.cjs');
  const { uploadBudget } = require('./release-build-budget.cjs');
  const { failedBuildPlan, claimUploadStage } = require('./release-attempts.cjs');
  const { gunzipSync } = require('node:zlib');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-upload-stage-'));
  t.after(() => fs.rmSync(home, {recursive:true,force:true}));
  const root = path.join(home, 'mamage-deploy');
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, {recursive:true});
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(bin,'stat'), '#!/bin/sh\nprintf "4096\\n"\n', {mode:0o700});
  fs.writeFileSync(path.join(bin,'df'), '#!/bin/sh\nprintf "Avail\\n%s\\n" "$STAGE_FREE"\n', {mode:0o700});
  const fixture = path.join(home,'fixture');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(fixture,'index.html'), 'test homepage');
  fs.chmodSync(path.join(fixture,'index.html'), 0o644);
  const archive = execFileSync('tar', ['-C',fixture,'-cf','-','index.html']);
  const compressed = execFileSync('tar', ['-C',fixture,'-czf','-','index.html']);
  const web = {bytes:compressed, hash:createHash('sha256').update(compressed).digest('hex')};
  const values = Buffer.from('{}');
  const budget = await uploadBudget(archive, compressed, values);
  assert.equal(budget.payload, archive.length + compressed.length + gunzipSync(compressed).length + values.length);
  const peak = budget.payload + 8192 * budget.entries + 64 * 1024 ** 2;
  const sha = 'a'.repeat(40);
  const inventory = () => failedBuildPlan(root,home,() => assert.fail('Upload-only reports need no Docker or K3s inventory'));

  for (const [index, scenario] of ['budget', 'source', 'web', 'ready', 'changed'].entries()) {
    const stageId = sha + '-' + (1700000000000 + index) + '-' + 'b'.repeat(16);
    const stage = path.join(home,'mamage-releases',stageId);
    const source = path.join(stage,'source');
    const registered = path.join(root,'releases',stageId.slice(0,54));
    let calls = 0;
    let substituted = false;
    const ssh = (command, input) => {
      calls++;
      if (calls > 1) assert.equal(JSON.parse(fs.readFileSync(path.join(registered,'source-stage.json'))).path,source);
      if (scenario === 'source' && calls === 2) input = Buffer.from('interrupted source');
      if (scenario === 'changed' && calls === 2) {
        // Valid compressed stream and tar, wrong source. Refuse it before extraction.
        const zlib = require('node:zlib');
        const other = zlib.brotliDecompressSync(input);
        assert.ok(other.equals(archive));
        other[512] ^= 1;
        input = zlib.brotliCompressSync(other);
        substituted = true;
      }
      if (scenario === 'web' && calls === 3) input = compressed.subarray(0, 10);
      execFileSync('bash', ['-c',command], {input, stdio:['pipe','pipe','pipe'], env:{
        HOME:home, PATH:bin + path.delimiter + process.env.PATH, STAGE_FREE:String(scenario === 'budget' ? peak - 1 : peak),
      }});
    };
    const upload = () => uploadReleaseStage(ssh,{stageId,archive,web,values,budget});
    if (scenario === 'ready') {
      upload();
      assert.equal(fs.statSync(source).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(source,'index.html')).mode & 0o777, 0o644);
      assert.equal(fs.statSync(path.join(stage,'release-values.private.json')).mode & 0o777, 0o600);
      assert.equal(claimUploadStage(home,stageId,source),registered);
      assert.throws(() => claimUploadStage(home,stageId,source), {code:'EEXIST'});
      assert.equal(inventory().manualReview.find(row => row.archive === registered).reason,'release stopped before build');
    } else {
      assert.throws(upload,/release:plan-failed/);
      assert.equal(calls,{budget:1,source:2,web:3,changed:2}[scenario]);
      if (scenario === 'changed') {
        assert.ok(substituted);
        assert.deepEqual(fs.readdirSync(source),[]);
      }
      const report = inventory();
      assert.deepEqual(report.potential,[]);
      assert.deepEqual(report.manualReview.find(row => row.archive === registered),
        {archive:registered,reason:'upload incomplete or in progress',source});
      if (scenario === 'web') {
        assert.equal(fs.statSync(path.join(source,'web.tar.gz')).size,10);
        fs.renameSync(source,path.join(stage,'moved'));
        fs.symlinkSync(fixture,source);
        assert.equal(inventory().manualReview.find(row => row.archive === registered).source,undefined);
      }
    }
  }
});

test('API refresh permits JS updates but rejects browser, Sharp and lifecycle dependency changes', () => {
  const { checkLock } = require('../deploy/docker/check-api-base.cjs');
  const base = require('../apps/server/package-lock.json');
  const candidate = structuredClone(base);
  candidate.packages['node_modules/express'].version = '999.0.0';
  assert.doesNotThrow(() => checkLock(base, candidate));
  for (const name of ['playwright', 'playwright-core', 'sharp', '@img/sharp-linux-x64',
    '@img/sharp-libvips-linux-x64', 'onnxruntime-node']) {
    const key = 'node_modules/' + name;
    const changed = structuredClone(candidate);
    changed.packages[key].version = '999.0.0';
    assert.throws(() => checkLock(base, changed), error => error.message.includes(key));
  }
  candidate.packages['node_modules/playwright-core'].integrity = 'changed';
  assert.throws(() => checkLock(base, candidate), /Native dependency lock changed: node_modules\/playwright-core/);
});

test('API recipe edits require the matching full base, including for legacy compatible images', t => {
  const { checkRecipes } = require('../deploy/docker/check-api-base.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-api-recipes-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const candidate = path.resolve(__dirname, '../deploy/docker');
  fs.copyFileSync(path.join(candidate, 'Dockerfile.api'), path.join(dir, 'Dockerfile.api'));
  fs.copyFileSync(path.join(candidate, 'Dockerfile.api.compat'), path.join(dir, 'Dockerfile.api.compat'));
  assert.doesNotThrow(() => checkRecipes(candidate, dir, true));
  fs.appendFileSync(path.join(dir, 'Dockerfile.api.compat'), 'ARG VIPS_VERSION=99.0.0\n');
  assert.throws(() => checkRecipes(dir, candidate, true), /Dockerfile\.api\.compat changed/);
  assert.throws(() => checkRecipes(dir, candidate, false), /Dockerfile\.api\.compat changed/);
  const standardBase = path.join(dir, 'standard');
  fs.mkdirSync(standardBase);
  fs.copyFileSync(path.join(candidate, 'Dockerfile.api'), path.join(standardBase, 'Dockerfile.api'));
  assert.doesNotThrow(() => checkRecipes(dir, standardBase, false));
  fs.appendFileSync(path.join(dir, 'Dockerfile.api'), 'RUN apt-get install ffmpeg=99\n');
  assert.throws(() => checkRecipes(dir, candidate, false), /Dockerfile\.api changed/);
  assert.throws(() => checkRecipes(dir, path.join(dir, 'legacy'), false), /Dockerfile\.api changed/);
  assert.doesNotThrow(() => checkRecipes(dir, dir, true));
  const refresh = fs.readFileSync(path.join(candidate, 'Dockerfile.api.refresh'), 'utf8');
  assert.match(refresh, /check-api-base\.cjs before[^]*npm install --omit=dev --ignore-scripts[^]*check-api-base\.cjs after/);
});

test('API refresh checks installed versions, loaded Sharp and every Chromium executable under the inherited browser store', t => {
  const { runtimeVersions } = require('../deploy/docker/check-api-base.cjs');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-api-runtime-'));
  t.after(() => fs.rmSync(app, {recursive:true, force:true}));
  const write = (file, content, options) => {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, content, options);
  };
  const versions = {sharp:'0.35.5', playwright:'1.58.2', 'playwright-core':'1.58.2'};
  const packages = {};
  for (const [name, version] of Object.entries(versions)) {
    const key = 'node_modules/' + name;
    packages[key] = {version};
    write(path.join(app, key, 'package.json'), JSON.stringify({version}));
  }
  write(path.join(app, 'package-lock.json'), JSON.stringify({packages}));
  write(path.join(app, 'node_modules/sharp/index.js'), 'exports.versions = { sharp:"0.35.5", vips:"8.18.7" };');
  const browserRoot = path.join(app, 'playwright');
  const executables = Object.fromEntries(['chromium', 'chromium-headless-shell', 'ffmpeg'].map(name =>
    [name, path.join(browserRoot, name + '-123', name)]));
  write(path.join(app, 'node_modules/playwright-core/lib/server/registry/index.js'), `
    const executables = ${JSON.stringify(executables)};
    exports.registry = { findExecutable: name => ({ executablePath: () => executables[name] }) };`);
  for (const file of Object.values(executables)) write(file, 'fixture', {mode:0o700});
  assert.deepEqual(runtimeVersions(app, browserRoot), {sharp:{sharp:'0.35.5', vips:'8.18.7'}, browsers:executables});
  fs.chmodSync(executables.ffmpeg, 0o600);
  assert.throws(() => runtimeVersions(app, browserRoot), /Playwright ffmpeg is missing or non-executable/);
  fs.chmodSync(executables.ffmpeg, 0o700);
  fs.unlinkSync(executables['chromium-headless-shell']);
  write(path.join(browserRoot, 'chromium-headless-shell-122', 'chromium-headless-shell'), 'old', {mode:0o700});
  assert.throws(() => runtimeVersions(app, browserRoot), /Playwright chromium-headless-shell is missing/);
  packages['node_modules/sharp'].version = '999.0.0';
  write(path.join(app, 'package-lock.json'), JSON.stringify({packages}));
  assert.throws(() => runtimeVersions(app, browserRoot), /Installed sharp does not match/);
});

function rolloutFixture(replicaCounts = {api:1,web:1}, {apiMax, nodes = ['fixture-node']} = {}) {
  const images = { api: {repository:'mamage-api', digest:'sha256:'+'1'.repeat(64)}, web: {repository:'mamage-web', digest:'sha256:'+'2'.repeat(64)} };
  const instance = 'app.kubernetes.io/instance', component = 'app.kubernetes.io/component';
  const labels = c => ({[instance]:'school', [component]:c});
  const specs = Object.fromEntries(['api', 'web'].map(c => [c, {
    affinity:{nodeAffinity:{requiredDuringSchedulingIgnoredDuringExecution:{nodeSelectorTerms:[
      {matchExpressions:[{key:'storage',operator:'In',values:['local']}]}]}}},
    containers:[{name:c,image:'mamage-'+c+':old'}]
  }]));
  specs.api.containers[0].envFrom = [{secretRef:{name:'old-api-config'}}];
  specs.web.containers[0].volumeMounts = [
    {name:'config',mountPath:'/etc/nginx/conf.d/default.conf',subPath:'nginx.conf',readOnly:true},
    {name:'assets',mountPath:'/var/cache/mamage-assets',readOnly:true}
  ];
  specs.web.volumes = [
    {name:'config',configMap:{name:'old-web-config'}},
    {name:'assets',persistentVolumeClaim:{claimName:'web-assets'}}
  ];
  specs.web.initContainers = [{name:'retain-hashed-assets',image:'mamage-web:old',volumeMounts:[{name:'assets',mountPath:'/assets'}]}];
  const pods = new Map(), services = new Map(), deployments = new Map(), replicaSets = new Map(), events = [];
  const controls = {};
  const revision = 'deployment.kubernetes.io/revision';
  const endpoint = pod => ({targetRef:{name:pod.metadata.name,uid:pod.metadata.uid},
    addresses:[pod.status.podIP],conditions:{ready:true,serving:true,terminating:false}});
  const matchingPods = selector => [...pods.values()].filter(pod =>
    Object.entries(selector).every(([key,value]) => pod.metadata.labels[key] === value));
  const routed = c => matchingPods(services.get('school-mamage-'+c).spec.selector)
    .filter(pod => pod.status?.conditions[0].status === 'True');
  let ip = 0;
  const markReady = pod => {
    pod.spec.nodeName ||= pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution
      .nodeSelectorTerms[0].matchFields[0].values[0];
    const statuses = containers => (containers || []).map(({name,image}) => ({
      name, imageID: image.includes('@') ? image : 'containerd://sha256:' + '3'.repeat(64),
      containerID:'containerd://' + pod.metadata.uid + '/' + name
    }));
    pod.status = {podIP:'192.0.2.'+(++ip),conditions:[{type:'Ready',status:'True'}],
      containerStatuses:statuses(pod.spec.containers), initContainerStatuses:statuses(pod.spec.initContainers)};
  };
  const setDeployment = (c, generation) => {
    const name = 'school-mamage-'+c, rs = name+'-'+generation;
    const replicas = c === 'api' && generation === '2' && controls.idleCandidate ? 1 : replicaCounts[c];
    deployments.set(name, {metadata:{uid:name,annotations:{[revision]:generation}},
      spec:{replicas,template:{metadata:{labels:labels(c)},spec:structuredClone(specs[c])}}});
    replicaSets.set(name, {metadata:{uid:rs,annotations:{[revision]:generation},
      ownerReferences:[{kind:'Deployment',controller:true,uid:name}]}});
    for (let i = 0; i < replicas; i++) {
      const podName = i === 0 ? rs : rs+'-'+i;
      const pod = {metadata:{name:podName,uid:podName,labels:labels(c),
        ownerReferences:[{kind:'ReplicaSet',controller:true,uid:rs}]},
        spec:{...structuredClone(specs[c]),nodeName:nodes[i % nodes.length]}};
      markReady(pod);
      if (controls.wrongRunningImage === c && generation === '2') {
        pod.status.containerStatuses[0].imageID = 'containerd://sha256:'+'f'.repeat(64);
      }
      if (controls.unreadyApi && c === 'api') pod.status.conditions[0].status = 'False';
      pods.set(podName, pod);
    }
  };
  for (const c of ['api','web']) {
    services.set('school-mamage-'+c,{spec:{selector:labels(c)}});
    setDeployment(c,'1');
  }
  const stale = new Map(), evidence = {};
  const baselineGuardNames = c => Array.from({length:c === 'api' ? Math.max(replicaCounts.api, apiMax || 1) : replicaCounts.web},
    (_, i) => (c === 'api' ? apiGuard : webGuard) + (i ? '-'+(i+1) : ''));
  const candidateNames = c => Array.from({length:replicaCounts[c]}, (_, i) => 'school-mamage-'+c+'-2'+(i ? '-'+i : ''));
  const readyGuardNames = c => routed(c).map(p=>p.metadata.name).sort();
  const removeDeployment = c => {
    for (const pod of pods.values()) {
      if (pod.metadata.ownerReferences?.some(owner => owner.uid === 'school-mamage-'+c+'-1')) pods.delete(pod.metadata.name);
    }
  };
  const options = {
    release:'school', sha:'a'.repeat(40), images, guards:[], webAssetsClaim:'web-assets',
    save(file, selectors) {
      if (file === 'service-selectors-before.json') assert.deepEqual(selectors, {api:labels('api'),web:labels('web')});
      evidence[file] = selectors;
    },
    json(_get, kind, value, selector) {
      if (kind === 'pod') return pods.get(value);
      if (kind === 'service') return services.get(value);
      if (kind === 'deployment') {
        const deployment = structuredClone(deployments.get(value));
        if (controls.scaleUp && value.endsWith('-api')) deployment.spec.replicas++;
        return deployment;
      }
      if (kind === 'hpa') return {items:apiMax ? [{spec:{maxReplicas:apiMax,scaleTargetRef:{kind:'Deployment',name:'school-mamage-api'}}}] : []};
      if (kind === 'node') return {status:{conditions:[{type:'DiskPressure',status:controls.diskPressure ? 'True' : 'False'}]}};
      if (kind === 'replicasets') return {items:[replicaSets.get('school-mamage-'+selector.split('=').at(-1))]};
      if (kind === 'endpointslice') {
        if (selector.includes(' in ')) return {items:[]};
        const c = selector.split('-').at(-1);
        const endpoints = routed(c).filter(pod => !(controls.noCandidateEndpoint && c === 'api' && pod.metadata.name === 'school-mamage-api-2')).map(endpoint);
        const previous = stale.get(c);
        if (!previous) return {items:[{endpoints}]};
        return {items:[{endpoints},{endpoints:[previous]}]};
      }
      assert.equal(kind, 'pods');
      const filter = selector ? Object.fromEntries(selector.split(',').map(pair => pair.split('='))) : {};
      return {items:matchingPods(filter)};
    },
    writePod(pod, dryRun) {
      assert.equal(pod.spec.nodeName, undefined);
      assert.equal(pod.spec.restartPolicy, 'Never');
      const {name} = pod.metadata;
      const c = pod.metadata.labels[component];
      const index = baselineGuardNames(c).indexOf(name);
      assert.ok(index >= 0);
      assert.deepEqual(pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms, [
        {matchExpressions:[{key:'storage',operator:'In',values:['local']}],
          matchFields:[{key:'metadata.name',operator:'In',values:[nodes[index % replicaCounts[c] % nodes.length]]}]}
      ]);
      if (dryRun) {
        events.push('dry-run:'+pod.metadata.name);
        if (controls.rejectDryRun && pod.metadata.name === webGuard) throw Error('Guard rejected by admission');
        return;
      }
      pod.metadata.uid = pod.metadata.name;
      pods.set(pod.metadata.name, pod);
      events.push('create:'+pod.metadata.name);
    },
    kube(action, ...args) {
      if (action === 'wait') {
        if (controls.unschedulable) throw Error('FailedScheduling: insufficient memory');
        for (const resource of args.slice(1,-1)) markReady(pods.get(resource.slice(4)));
        if (controls.scaleAfterReady) controls.scaleUp = true;
      }
      if (action === 'label') {
        const selected = args.slice(1,-2).map(name=>pods.get(name));
        const c = selected[0].metadata.labels[component];
        const target = args.at(-2).split('=')[1];
        for (const pod of selected) pod.metadata.labels[instance] = target;
        if (target === 'release-guard') {
          events.push('detach:'+c);
          if (controls.staleApi && c === 'api') stale.set(c, endpoint(selected[0]));
        } else stale.delete(c);
        assert.ok(routed(c).length, 'Guard label change dropped every endpoint for '+c);
      }
      if (action === 'patch' && args[0] === 'pod') {
        const name = args[1];
        const pod = pods.get(name);
        const [identity,runningImage,...changes] = JSON.parse(args.at(-1));
        controls.beforePodPatch?.(name, changes);
        assert.equal(identity.path, '/metadata/uid');
        assert.equal(pods.get(name).metadata.uid, identity.value, 'UID precondition failed');
        assert.equal(runningImage.path, '/status/containerStatuses/0/imageID');
        assert.equal(pods.get(name).status.containerStatuses[0].imageID, runningImage.value, 'Image ID precondition failed');
        for (const change of changes) {
          const label = change.path.split('/').at(-1).replaceAll('~1','/').replaceAll('~0','~');
          pod.metadata.labels[label] = change.value;
          if (label === instance && change.value === 'release-guard') {
            if (name === apiGuard) events.push('detach:api');
            if (controls.staleApi) stale.set('api', endpoint(pod));
          }
          if (label === instance && change.value === 'school') stale.delete('api');
        }
        assert.ok(routed('api').length, 'API pod patch dropped every endpoint');
        return;
      }
      if (action === 'patch') {
        const [{value:from},{value:to}] = JSON.parse(args.at(-1));
        const c = args[1].split('-').at(-1), spec = services.get(args[1]).spec;
        assert.deepEqual(spec.selector, from);
        spec.selector = to;
        assert.ok(routed(c).length, 'Selector change dropped every endpoint for '+c);
        if (to[trafficLabel]) assert.deepEqual(readyGuardNames(c), baselineGuardNames(c).sort());
        if (!to[trafficLabel] && (c === 'web' || to[verifiedApiLabel])) {
          assert.ok(routed(c).some(pod => pod.metadata.name === (c === 'api' ? apiGuard : webGuard)), 'Open while the guard is still serving');
        }
        events.push((to[trafficLabel] ? 'pin:' : to[verifiedApiLabel] || c === 'web' ? 'open:' : 'restore:')+c);
      }
      if (action === 'delete') {
        const pod = pods.get(args[1]), c = pod.metadata.labels[component];
        assert.ok(!routed(c).some(selected => selected.metadata.uid === pod.metadata.uid));
        if (controls.cleanupFailure && c === 'web') throw Error('Fixture cleanup failed');
        pods.delete(args[1]);
        events.push('delete:'+args[1]);
      }
    },
    async waitFor(condition, failure) {
      if (!condition() && !condition()) throw Error(failure);
    },
    checkWebHandoff(guard) {
      assert.ok(baselineGuardNames('web').includes(guard));
      assert.deepEqual(routed('api').map(p => p.spec.containers[0].envFrom[0].secretRef.name), Array(replicaCounts.api).fill('new-api-config'));
      assert.deepEqual(readyGuardNames('web'), baselineGuardNames('web').sort());
      if (controls.failHandoff) throw Error('Web handoff failed');
      events.push('web-handoff');
    },
    upgrade(stage) {
      events.push('helm:'+stage);
      assert.deepEqual(readyGuardNames(stage), baselineGuardNames(stage).sort());
      const {spec} = pods.get(webGuard);
      assert.equal(spec.containers[0].image, 'mamage-web:old');
      assert.equal(spec.volumes[0].configMap.name, 'old-web-config');
      assert.equal(spec.containers[0].volumeMounts[0].subPath, 'nginx.conf');
      assert.deepEqual(spec.initContainers.map(c => [c.name, c.image, c.volumeMounts[0].name]), [
        ['retain-hashed-assets','mamage-web:old','assets'],
        ['retain-candidate-assets','mamage-web@' + images.web.digest,'assets']
      ]);
      if (stage === controls.failUpgrade) throw Error('Helm failed');
      specs[stage].containers[0].image = images[stage].repository + '@' + images[stage].digest;
      if (stage === 'api') {
        assert.deepEqual(routed('api').map(p => p.spec.containers[0].envFrom[0].secretRef.name), Array(baselineGuardNames('api').length).fill('old-api-config'));
        specs.api.containers[0].envFrom = [{secretRef:{name:'new-api-config'}}];
      }
      if (!controls.oldApi || stage !== 'api') removeDeployment(stage);
      setDeployment(stage,'2');
      // The first chart render may replace managed Web while it is pinned to its guard.
      if (stage === 'api') {
        removeDeployment('web');
        setDeployment('web','1');
        assert.deepEqual(readyGuardNames('web'),baselineGuardNames('web').sort());
      }
      assert.deepEqual(readyGuardNames(stage), baselineGuardNames(stage).sort());
    },
    verify() {
      events.push('verify');
      assert.ok(pods.has(apiGuard) && pods.has(webGuard));
      for (const c of ['api','web']) assert.deepEqual(routed(c).map(p=>p.metadata.name), candidateNames(c));
      if (controls.deadApiGuard) pods.get(apiGuard).status.conditions[0].status = 'False';
      if (controls.failVerify) throw Error('Final verification failed');
    },
  };
  return {options, controls, events, routed, evidence, pods, deployments};
}

const apiGuard = 'school-mamage-api-release-aaaaaaaa';
const webGuard = 'school-mamage-web-release-aaaaaaaa';
test('release preflight blocks a previous guard already labeled for traffic before any build or switch', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-preflight-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os, 'homedir', () => home);
  const oldGuard = {
    metadata:{name:'school-mamage-web-release-bbbbbbbb',labels:{'app.kubernetes.io/instance':'school'}},
    status:{conditions:[{type:'Ready',status:'True'}]}
  };
  const execute = t.mock.method(require('node:child_process'), 'execFileSync', (file, args) => {
    assert.equal(file, 'sudo');
    assert.deepEqual(args, ['k3s','kubectl','-n','fixture','get','pods','-o','json']);
    return JSON.stringify({items:[oldGuard]});
  });
  await assert.rejects(main('a'.repeat(40), {profile:'custom',namespace:'fixture',release:'school',runId:1,webSHA256:'0'.repeat(64)}),
    /Unresolved transition guards: school-mamage-web-release-bbbbbbbb/);
  assert.equal(execute.mock.callCount(), 1);
});

test('remote main blocks a pre-014 worker before ledger, Docker, Helm or guard changes', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-worker-gate-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os, 'homedir', () => home);
  const {deployment,pods} = runningApiFixture();
  const calls = [];
  t.mock.method(require('node:child_process'), 'execFileSync', (file,args) => {
    assert.equal(file,'sudo');
    assert.deepEqual(args.slice(0,4),['k3s','kubectl','-n','fixture']);
    const [command,resource,argument] = args.slice(4);
    calls.push([command,resource]);
    if (command === 'exec') {
      assert.equal(resource,'pod/api-a');
      assert.ok(args.at(-1).includes(activityWebProgress014));
      return JSON.stringify([activityWebProgress014]);
    }
    assert.equal(command,'get');
    if (resource === 'pods') return JSON.stringify({items:argument === '-l' ? pods : []});
    if (resource === 'endpointslice') return JSON.stringify({items:[]});
    if (resource === 'service') return JSON.stringify({spec:{selector:{}}});
    assert.equal(resource,'deployment');
    return JSON.stringify(deployment);
  });
  await assert.rejects(main('a'.repeat(40), {profile:'custom',namespace:'fixture',release:'school',runId:1,webSHA256:'0'.repeat(64)}),
    /Ordinary release requires compatible API replicas.*Incompatible API code in api-a/);
  assert.equal(calls.filter(([command])=>command==='exec').length,1);
});

test('remote main rejects a redirected candidate database before building or starting guards', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-db-gate-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os, 'homedir', () => home);
  const {deployment,pods} = runningApiFixture();
  deployment.spec.template.spec.containers[0].envFrom = [{secretRef:{name:'baseline'}}];
  const baselineData = {DB_HOST:Buffer.from('db.fixture').toString('base64'), DB_NAME:Buffer.from('workspace').toString('base64')};
  const applied = fs.readdirSync(path.resolve(__dirname, '../apps/server/scripts/migrations')).filter(file => file.endsWith('.sql'));
  const calls = [];
  t.mock.method(require('node:child_process'), 'execFileSync', (file,args) => {
    assert.equal(file,'sudo');
    if (args.includes('helm')) {
      assert.ok(args.includes('get') || args.includes('--help'));
      return JSON.stringify({existingSecret:'candidate', api:{replicaCount:1}, web:{replicaCount:1}});
    }
    assert.deepEqual(args.slice(0,4),['k3s','kubectl','-n','fixture']);
    const [command,resource,argument] = args.slice(4);
    calls.push([command,resource,argument]);
    if (command === 'exec') {
      const probe = args.at(-1);
      if (!probe.includes('SELECT DATABASE()')) return '[]';
      return JSON.stringify({ env:{DB_HOST:'db.fixture',DB_NAME:'workspace'}, schemaName:'workspace',
        serverUuid:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', applied });
    }
    assert.equal(command,'get');
    if (resource === 'pods') return JSON.stringify({items:argument === '-l' ? pods : []});
    if (['endpointslice','hpa'].includes(resource)) return JSON.stringify({items:[]});
    if (resource === 'service') return JSON.stringify({spec:{selector:{}}});
    if (resource === 'pod') return JSON.stringify(pods.find(pod => pod.metadata.name === argument));
    if (resource === 'secret') return JSON.stringify({data:argument === 'baseline' ? baselineData :
      {...baselineData, DB_HOST:Buffer.from('other.fixture').toString('base64')}});
    assert.equal(resource,'deployment');
    return JSON.stringify(deployment);
  });
  await assert.rejects(main('a'.repeat(40), {profile:'custom',namespace:'fixture',release:'school',runId:1,webSHA256:'0'.repeat(64)}),
    /cannot change the database endpoint or schema/);
  assert.deepEqual(calls.filter(([,resource])=>resource==='secret').map(([, , name])=>name), ['baseline','candidate']);
});

test('worker compatibility is rechecked before any guard admission or traffic change', async () => {
  const {options, events} = rolloutFixture();
  let checked = false;
  options.verifyBaselineApi = deployment => {
    assert.equal(deployment.spec.template.spec.containers[0].name,'api');
    checked = true;
    throw Error('API baseline changed since build');
  };
  await assert.rejects(switchRelease(options), /API baseline changed since build/);
  assert.ok(checked);
  assert.deepEqual(events,[]);
  assert.deepEqual(options.guards,[]);
});

test('database identity is verified before either API guards or candidate replicas take traffic', async () => {
  for (const failGuard of [true, false]) {
    const {options, routed} = rolloutFixture();
    let checks = 0;
    options.verifyApiDatabase = pods => {
      checks++;
      if (checks === 1) assert.ok(pods.every(pod => pod.metadata.name.includes('-release-')));
      else assert.ok(pods.every(pod => !pod.metadata.name.includes('-release-')));
      if ((checks === 1) === failGuard) throw Error('Database identity mismatch');
    };
    await assert.rejects(switchRelease(options), /Database identity mismatch/);
    assert.equal(checks, failGuard ? 1 : 2);
    assert.equal(routed('api').some(pod => pod.metadata.name === apiGuard), !failGuard);
  }
});

test('an API Pod that changes UID during its database probe is rejected', () => {
  const pod = {metadata:{name:'same-name',uid:'original'}};
  const kube = action => JSON.stringify(action === 'get'
    ? {metadata:{...pod.metadata,uid:'replacement'}}
    : {schemaName:'fixture',serverUuid:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',env:{DB_NAME:'fixture'},applied:[]});
  assert.throws(() => verifyDatabaseReplicas(kube, [pod]), /changed identity during database verification/);
});

test('pre-switch recheck blocks even a lingering guard endpoint when the pod list is clear', async () => {
  const {options, events} = rolloutFixture();
  options.json = (_get, kind, flag, selector) => {
    if (kind === 'pods') return {items:[]};
    assert.deepEqual([kind, flag, selector], ['endpointslice', '-l',
      'kubernetes.io/service-name in (school-mamage-api,school-mamage-web)']);
    return {items:[{endpoints:[{targetRef:{name:'school-mamage-api-release-bbbbbbbb'},conditions:{ready:true}}]}]};
  };
  await assert.rejects(switchRelease(options), /Unresolved transition guards: school-mamage-api-release-bbbbbbbb/);
  assert.deepEqual(events, []);
  assert.deepEqual(options.guards, []);
});

test('standalone preflight rejects a serving guard, a lingering EndpointSlice, and a pinned Service', () => {
  const target = {namespace:'fixture',release:'school'};
  const pod = {metadata:{name:apiGuard,labels:{'app.kubernetes.io/instance':'school'}}};
  const endpoint = {targetRef:{name:apiGuard,uid:'guard'},addresses:['192.0.2.1'],conditions:{ready:true}};
  const run = obstruction => releasePreflight(target, assert.fail, command => {
    if (command.includes('get deployment')) return 'no-node';
    assert.match(command, /^sudo -n 'k3s' 'kubectl' '-n' 'fixture' 'get'/);
    if (command.includes("'pods'")) return JSON.stringify({items:obstruction === 'pod' ? [pod] : []});
    if (command.includes("'endpointslice'")) {
      assert.match(command,/kubernetes.io\/service-name in \(school-mamage-api,school-mamage-web\)/);
      return JSON.stringify({items:obstruction === 'endpoint' ? [{endpoints:[endpoint]}] : []});
    }
    if (command.includes("'deployment'")) return JSON.stringify({spec:{replicas:obstruction === 'replicas' ? 2 : 1}});
    if (command.includes("'hpa'")) return JSON.stringify({items:[]});
    assert.match(command, /'service' 'school-mamage-(api|web)'/);
    return JSON.stringify({spec:{selector:obstruction === 'selector' ? {[trafficLabel]:'fixture-sha'} : {}}});
  });
  assert.throws(() => run('pod'), /Unresolved transition guards/);
  assert.throws(() => run('endpoint'), /Unresolved transition guards/);
  assert.throws(() => releasePreflight({namespace:'fixture',release:'school'}, () => {}, command =>
    command.includes('get deployment') ? 'no-node' :
      command.includes("'service'") ? JSON.stringify({spec:{selector:{[verifiedApiLabel]:'old'}}}) : JSON.stringify({items:[]})),
  /Unresolved transition Service selector/);
  assert.throws(() => run('selector'), /Unresolved transition Service selector/);
  assert.deepEqual(run('replicas'), {api:{replicas:2,guards:2},web:{replicas:2,guards:2}});
  assert.deepEqual(run(), {api:{replicas:1,guards:1},web:{replicas:1,guards:1}});
});

function preflightFixture(t) {
  const { GiB } = require('./release-capacity.cjs');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'mamage-space-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const archive = path.join(home,'mamage-deploy','releases');
  const stage = path.join(home,'mamage-releases');
  fs.mkdirSync(archive,{recursive:true});
  fs.mkdirSync(stage);
  const target = targetOptions({MAMAGE_DEPLOY_HOST:'offline-fixture'});
  const docker = "/fixture/docker's data";
  const snapshots = '/fixture/containerd/io.containerd.snapshotter.v1.overlayfs';
  const content = '/fixture/containerd/io.containerd.content.v1.content';
  const probe = path.join(home,'sudo');
  // Execute the actual shell commands with only the host-specific tools stubbed.
  fs.writeFileSync(probe, `#!${process.execPath}
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [sudoFlag, bin, ...args] = process.argv.slice(2);
    assert.equal(sudoFlag, '-n');
    const fixture = JSON.parse(process.env.RELEASE_SPACE_FIXTURE);
    if (bin === 'k3s' && args[0] === 'kubectl') {
      if (args[3] === 'get') {
        assert.equal(args[2], fixture.cli ? 'fixture' : 'mamage');
        if (fixture.failPods && args[4] === 'pods') { console.error('pod-environment'); process.exit(1); }
        const hpa = {spec:{scaleTargetRef:{kind:'Deployment',name:'school-mamage-api'},maxReplicas:4}};
        const pod = {metadata:{name:fixture.guard?'school-mamage-api-release-old':'serving'},env:'pod-environment'};
        const items = args[4] === 'hpa' ? [hpa] : args[4] === 'pods' ? [pod] : [];
        console.log(JSON.stringify({items,spec:{replicas:1,selector:{app:'fixture'}}}));
      } else {
        const namespace = fixture.cli ? 'fixture' : 'mamage';
        assert.deepEqual(args, ['kubectl','-n',namespace,'exec','-i','deployment/school-mamage-api','-c','api','--','node']);
        assert.ok(fs.readFileSync(0,'utf8').includes('information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'));
        console.log(JSON.stringify(fixture.db));
      }
    } else if (bin === 'k3s') {
      assert.deepEqual(args, ['crictl','imagefsinfo']);
      console.log(JSON.stringify({status:{imageFilesystems:[{fsId:{mountpoint:fixture.snapshots}}]}}));
    } else if (bin === 'docker' && args[0] === 'info') {
      assert.deepEqual(args, ['info','--format','{{.DockerRootDir}}']);
      console.log(fixture.docker);
    } else if (bin === 'docker' && args[0] === 'image') {
      assert.equal(args[1], 'inspect');
      const ref = args[2] === '--format' ? args[4] : args[2];
      assert.ok(Object.hasOwn(fixture.bases, ref));
      if (args[3].startsWith('{{json')) {
        for (const value of [ref,'linux','amd64','a'.repeat(40)]) console.log(JSON.stringify(value));
      } else console.log(args.includes('{{.Id}}') ? fixture.wrongId ? 'sha256:'+'f'.repeat(64) : ref : fixture.bases[ref]);
    } else if (bin === 'docker' && args[0] === 'run') {
      const hash = fixture.hash;
      console.log(JSON.stringify({compatible:true,lockSHA256:hash,recipes:{'Dockerfile.api':hash,'Dockerfile.api.compat':hash}}));
    } else {
      const end = args.indexOf('--') + 1;
      const disks = args.slice(end).map(file => {
        assert.ok(Object.hasOwn(fixture.disks,file), file);
        return fixture.disks[file];
      });
      if (bin === 'df') {
        assert.deepEqual(args.slice(0,end), ['-B1','--output=avail','--']);
        console.log('Avail\\n' + disks.map(([,free]) => '  ' + free).join('\\n'));
      } else {
        assert.equal(bin,'stat');
        assert.deepEqual(args.slice(0,end), args[0] === '-f' ? ['-f','-c','%S','--'] : ['-Lc','%d','--']);
        console.log(disks.map(([device]) => args[0] === '-f' ? 4096 : device).join('\\n'));
      }
    }
  `,{mode:0o700});
  const shared = free => Object.fromEntries([docker,snapshots,content,archive,stage].map(dir => [dir,['1',free]]));
  const execute = (command, data) => {
    const result = require('node:child_process').spawnSync('sh',['-ec',command],{encoding:'utf8',
      env:{HOME:home,PATH:home+path.delimiter+process.env.PATH,RELEASE_SPACE_FIXTURE:JSON.stringify({
        docker,snapshots,db:0,bases:{[target.base]:4*GiB,[target.webBase]:GiB/2},...data})}});
    if (result.status !== 0) throw Error(result.stderr || 'Probe failed');
    return result.stdout;
  };
  return {GiB,home,archive,stage,target,docker,snapshots,content,shared,execute};
}

test('school preflight over a jump uses four SSH requests and checks fresh evidence on every run', t => {
  const {GiB,home,stage,target,shared,execute} = preflightFixture(t);
  const {createReleaseSSH} = require('./release-ssh.cjs');
  const {verifySchoolApiBase} = require('./deploy-api-base.cjs');
  const node = path.join(home,'.local/bin/node');
  const data = {disks:shared(20*GiB),hash:createHash('sha256').update('fixture').digest('hex')};
  const input = {sourceBytes:1024,webBytes:1024,compressedWebBytes:512,upload:{payload:2560,entries:5}};
  let calls = 0;
  const session = createReleaseSSH(target.host, (file,args) => {
    assert.equal(file,'ssh');
    if (args.includes('-G')) return ''; // Local client capability probe.
    assert.ok(args.some(arg => arg.endsWith(' -W %h:%p jump.example')));
    calls++;
    const command = args.at(-1);
    assert.doesNotMatch(command,/private-input/);
    const output = execute(command,data);
    if (fs.existsSync(node)) assert.doesNotMatch(output,/pod-environment/);
    return output;
  }, 'jump.example');
  t.after(session.close);
  const guards = () => releasePreflight(target,session.ssh,session.read);
  const space = (base = target.base) => releaseSpacePreflight({...target,base},session.read,input);
  const check = () => {
    calls = 0;
    const capacity = guards();
    const base = verifySchoolApiBase({reference:target.base,readCandidate:()=>'fixture',
      run:(...args)=>session.read('sudo -n ' + args.map(quote).join(' '))});
    return {capacity,space:space(base)};
  };
  const legacy = check();
  assert.equal(calls,23);
  assert.deepEqual(legacy.capacity,{api:{replicas:1,guards:4},web:{replicas:1,guards:1}});
  fs.mkdirSync(path.dirname(node),{recursive:true});
  fs.symlinkSync(process.execPath,node);
  target.extra = input.extra = input.upload.extra = 'private-input';
  assert.deepEqual(check(),legacy);
  assert.equal(calls,4);

  const blocked = (probe, pattern) => {
    calls = 0;
    assert.throws(probe,pattern);
    assert.equal(calls,1,'no retry through the legacy path');
  };
  data.guard = true;
  blocked(guards,/Unresolved transition guards/);
  data.guard = false;
  data.failPods = true;
  blocked(guards,/^Error: Preflight command failed: k3s kubectl\s*$/);
  data.failPods = false;
  data.db = 4*GiB;
  blocked(space,/release archive.*need/);
  data.db = 0;
  data.wrongId = true;
  blocked(space,/strictly equal/);
  fs.chmodSync(stage,0o770);
  blocked(guards,/Unsafe release staging directory/);
  fs.chmodSync(stage,0o700);
  const lock = path.join(home,'mamage-deploy/kubernetes-release.lock');
  fs.writeFileSync(lock,'');
  blocked(guards,/Release lock present/);
  fs.unlinkSync(lock);
  fs.unlinkSync(node);
  fs.writeFileSync(node,'#!/bin/sh\nexit 42\n',{mode:0o700});
  blocked(guards,/Probe failed/);
  blocked(space,/Probe failed/);
  fs.writeFileSync(node,'#!/bin/sh\necho no-node\n');
  blocked(space,/JSON/);
  fs.chmodSync(node,0o600);
  blocked(space,/Probe failed/);
});

test('pre-upload space probes combine actual device identities and check split archives independently', t => {
  const {GiB,home,archive,stage,target,docker,snapshots,content,shared,execute} = preflightFixture(t);
  const run = (disks, { db = 0, webBytes = 1024, reads = [] } = {}) => releaseSpacePreflight(target, command => {
    reads.push(command);
    return execute(command,{db,disks});
  }, {sourceBytes:1024,webBytes,compressedWebBytes:512,upload:{payload:1536+webBytes,entries:5}});
  assert.throws(() => run(shared(12*GiB)), /Docker refresh build.*K3s image content.*unpacked layers.*release archive.*staged source and Web/);
  const reads = [];
  const common = run(shared(17*GiB), {reads});
  assert.equal(reads.length, 13);
  for (const probe of ["'stat' '-Lc' '%d'", "'df' '-B1' '--output=avail'"]) {
    assert.ok(reads.includes("sudo -n " + probe + " '--' " + [docker,content,snapshots,archive].map(quote).join(' ')));
  }
  assert.equal(common.devices.length,1);
  assert.ok(common.devices[0].need > 16.5*GiB && common.devices[0].need < 17*GiB);

  const split = {[docker]:['1',7*GiB],[snapshots]:['2',6*GiB],[content]:['2',11*GiB],[archive]:['3',2*GiB],[stage]:['4',128*1024**2]};
  assert.throws(() => run(split), /K3s image content.*unpacked layers/);
  split[snapshots][1] = 10*GiB + 8192;
  const separate = run(split);
  assert.equal(separate.devices.length,3);
  assert.equal(separate.devices.find(d => d.device === '3').need,2*GiB);
  assert.throws(() => run({...split,[content]:['2\n2',11*GiB]}), /Unexpected stat row count/);
  assert.throws(() => run({...split,[archive]:['3','']}), /Unexpected df row count/);
  assert.throws(() => run(split,{db:GiB}), /release archive.*need 3221225472 bytes, have 2147483648/);
  assert.throws(() => run(split,{webBytes:96*1024**2}), /Source and Web staging/);
  fs.rmdirSync(stage);
  assert.equal(run({...split,[home]:['4',128*1024**2]}).staging.device, '4');

  const executable = (name, script) => fs.writeFileSync(path.join(home,name), '#!/bin/sh\n' + script, {mode:0o700});
  fs.writeFileSync(path.join(home,'fixture.txt'),'fixture');
  executable('git', `case "$1" in
    branch) echo main ;;
    status|rev-list) ;;
    remote) echo git@github.com:liwenyu2002/mamage.git ;;
    rev-parse) echo ${'a'.repeat(40)} ;;
    archive) tar -cf - -C "$HOME" fixture.txt ;;
    *) echo "unexpected git operation: $1" >&2; exit 99 ;;
  esac`);
  executable('ssh', 'test "$5" = offline-fixture || exit 99\nexec sh -ec "$6"');
  executable('gh', 'echo "unexpected gh operation" >&2; exit 99');
  const env = {...process.env,HOME:home,PATH:home+path.delimiter+process.env.PATH,
    MAMAGE_DEPLOY_PROFILE:'custom',MAMAGE_DEPLOY_HOST:'offline-fixture',MAMAGE_NAMESPACE:'fixture',MAMAGE_RELEASE:'school',
    MAMAGE_COMPAT_BUILD:'0',MAMAGE_COMPAT_BASE_IMAGE:'',MAMAGE_WEB_BASE_IMAGE:'',MAMAGE_HELM_VALUES:'',
    RELEASE_SPACE_FIXTURE:JSON.stringify({db:0,docker,snapshots,cli:true,disks:{...shared(12*GiB),[home]:['1',12*GiB]}})};
  for (const flags of [[],['--preflight']]) {
    const result = require('node:child_process').spawnSync(process.execPath,[path.join(__dirname,'deploy.cjs'),...flags],{env,encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Docker cold build.*K3s image content.*release archive/);
    assert.doesNotMatch(result.stderr,/unexpected (git|gh) operation/);
  }
  assert.ok(!fs.existsSync(stage));
  assert.deepEqual(fs.readdirSync(archive),[]);
});

test('Helm 4 selects client-side merging to preserve the temporary selector key and Helm 3 keeps its default', () => {
  assert.deepEqual(guardedHelmFlags('      --server-side string   must be "true", "false" or "auto"'), ['--server-side=false']);
  assert.deepEqual(guardedHelmFlags('      --force   force resource updates'), []);
});

test('full, full-compatible, and refresh API builds all stamp the current OCI revision', () => {
  const sha = 'a'.repeat(40), tag = candidateTag(sha), image = 'mamage-api:' + tag;
  for (const [options, expected, cleanup] of [
    [{}, [['api-build','',image]], false],
    [{compatibility:true}, [['api-build','',image+'-base'],['api-compatible-build','.compat',image]], true],
    [{apiBase:'mamage-api:verified-base'}, [['api-build','.refresh',image]], false]
  ]) {
    const builds = [], tags = [];
    buildReleaseApi((file,args) => tags.push([file,...args]), (log,file,args) => {
      assert.equal(file, 'sudo');
      assert.deepEqual(args.slice(0,2), ['docker','build']);
      assert.equal(args[args.indexOf('--label')+1], 'org.opencontainers.image.revision='+sha);
      builds.push([log,args[args.indexOf('-f')+1],args[args.indexOf('-t')+1]]);
    }, {sha,tag,...options});
    assert.deepEqual(builds, expected.map(([log,suffix,target]) => [log,'deploy/docker/Dockerfile.api'+suffix,target]));
    assert.deepEqual(tags, cleanup ? [['sudo','docker','image','rm','--no-prune',image+'-base']] : []);
  }
});

test('offline API build refuses to fall back and forces strict offline refresh', () => {
  const sha = 'a'.repeat(40), tag = candidateTag(sha);
  const run = () => assert.fail('Unexpected image mutation');
  const builds = [];
  const build = options => buildReleaseApi(run, (log, file, args) => builds.push(args), {sha,tag,offline:true,...options});
  assert.throws(() => build({ compatibility:true }), /requires a verified local base/);
  assert.deepEqual(builds,[]);
  build({ apiBase:'mamage-api:verified-base' });
  assert.deepEqual(builds[0].slice(2,8), ['--pull=false','--network=none','--build-arg','API_REFRESH_OFFLINE=1',
    '--build-arg','API_IMAGE=mamage-api:verified-base']);
  assert.equal(builds[0][builds[0].indexOf('-f')+1], 'deploy/docker/Dockerfile.api.refresh');
});

test('School remote entry refuses unchecked or mutable base references before starting deployment', async () => {
  const options = {...targetOptions({MAMAGE_DEPLOY_HOST:'school-jump-alias'}), runId:1, webSHA256:'a'.repeat(64)};
  const sha = 'b'.repeat(40);
  await assert.rejects(main(sha,{...options,base:''}), /require a pinned compatible API base/);
  await assert.rejects(main(sha,{...options,webBase:'nginx:latest'}), /require a pinned compatible API base/);
  await assert.rejects(main(sha,{...options,base:'example.invalid/api@'+options.base}), /must be the preflight Docker config ID/);
  await assert.rejects(main(sha,{...options,profile:'custom'}), /reserved for the school profile/);
  await assert.rejects(main(sha,{...options,profile:undefined}), /must be school or custom/);
});

test('same-commit retries use different image and intermediate tags even in the same millisecond', t => {
  t.mock.method(Date, 'now', () => 1700000000000);
  const sha = 'a'.repeat(40);
  const first = candidateTag(sha);
  const second = candidateTag(sha);
  assert.match(first, /^release-aaaaaaaaaaaa-1700000000000-[a-f0-9]{16}$/);
  assert.notEqual(first, second);
  assert.notEqual(first + '-base', second + '-base');
});

test('an archive timestamp collision preserves the prior evidence and releases the lock', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-release-collision-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os, 'homedir', () => home);
  t.mock.method(Date, 'now', () => 1700000000000);
  const sha = 'a'.repeat(40);
  const archive = path.join(home,'mamage-deploy','releases',sha+'-1700000000000');
  fs.mkdirSync(archive,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(archive,'receipt.json'),'prior-receipt');
  const execute = t.mock.method(require('node:child_process'), 'execFileSync', () => assert.fail('No external commands expected'));
  await assert.rejects(main(sha,{profile:'custom',namespace:'fixture',release:'school',runId:1,webSHA256:'0'.repeat(64)}), {code:'EEXIST'});
  assert.equal(execute.mock.callCount(),0);
  assert.deepEqual(fs.readdirSync(archive),['receipt.json']);
  assert.equal(fs.readFileSync(path.join(archive,'receipt.json'),'utf8'),'prior-receipt');
  assert.ok(!fs.existsSync(path.join(home,'mamage-deploy','kubernetes-release.lock')));
});

test('K3s import and archive checks add peak bytes when paths share a device', () => {
  const { GiB, imageStorage, checkImageImport } = require('./release-capacity.cjs');
  const root = '/k3s-custom/containerd';
  const snapshots = root + '/io.containerd.snapshotter.v1.overlayfs';
  const content = root + '/io.containerd.content.v1.content';
  const archive = '/release-archive';
  const devices = {[snapshots]:'1',[content]:'1',[archive]:'1'};
  const free = {[snapshots]:9*GiB,[content]:9*GiB,[archive]:9*GiB};
  const run = (...args) => {
    const directory = args.at(-1);
    if (args[0] === 'df') return 'Avail\n' + free[directory];
    if (args[0] === 'stat') return devices[directory];
    if (args[0] === 'docker') return String(2 * GiB);
    assert.deepEqual(args, ['k3s','crictl','imagefsinfo']);
    return JSON.stringify({imageFilesystems:[{fsId:{mountpoint:snapshots}}]});
  };
  const storage = imageStorage(run);
  assert.deepEqual(storage, {snapshots:[snapshots],content:[content]});
  assert.throws(() => checkImageImport(run, storage, archive, 'candidate', 2 * GiB), /K3s image content.*unpacked layers.*release archive/);
  devices[content] = '2';
  checkImageImport(run, storage, archive, 'candidate', 2 * GiB);
  free[content] = 4 * GiB;
  assert.throws(() => checkImageImport(run, storage, archive, 'candidate', 2 * GiB), /K3s image content/);
});

test('Web volume preflight measures the mounted claim and reserves overlapping guard copies', t => {
  const { checkWebAssets } = require('./release-capacity.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-assets-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  for (const name of ['bundle.kept.js','bundle.new.js','index.html']) {
    fs.writeFileSync(path.join(dir,name), Buffer.alloc(1024 ** 2));
  }
  let free = 17 * 1024;
  const kube = (...args) => {
    assert.deepEqual(args.slice(0,5), ['exec','deployment/school-mamage-web','-c','web','--']);
    assert.equal(args.at(-1), '/var/cache/mamage-assets');
    if (args[5] === 'ls') return 'bundle.kept.js\n';
    assert.equal(args[5], 'df');
    return 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/pvc 20000 1000 ' + free + ' 5% /var/cache/mamage-assets';
  };
  checkWebAssets(kube, 'school-mamage-web', dir, 1);
  assert.throws(() => checkWebAssets(kube, 'school-mamage-web', dir, 2), /Web assets PVC/);
  free = 18 * 1024;
  checkWebAssets(kube, 'school-mamage-web', dir, 2);
});

test('candidate endpoints join before the guards detach, and both guards survive final verification', async () => {
  const {options, events, routed} = rolloutFixture();
  await switchRelease(options);
  assert.deepEqual(events, [
    'dry-run:'+apiGuard, 'dry-run:'+webGuard,
    'create:'+apiGuard, 'create:'+webGuard, 'pin:api', 'pin:web',
    'helm:api', 'open:api', 'detach:api', 'web-handoff',
    'helm:web', 'open:web', 'detach:web', 'verify', 'restore:api', 'delete:'+apiGuard, 'delete:'+webGuard
  ]);
  assert.deepEqual(options.guards, []);
  assert.deepEqual(routed('api').map(p => p.metadata.name), ['school-mamage-api-2']);
  assert.deepEqual(routed('web').map(p => p.metadata.name), ['school-mamage-web-2']);
});

test('admission or scheduling failures leave the original Services serving and clean up created guards', async () => {
  for (const [failure, message] of [['rejectDryRun',/Guard rejected/],['unschedulable',/FailedScheduling/]]) {
    const {options, controls, events, routed} = rolloutFixture();
    controls[failure] = true;
    await assert.rejects(switchRelease(options), message);
    assert.ok(!events.some(event => /^(helm|pin):/.test(event)));
    if (failure === 'rejectDryRun') assert.ok(!events.some(event => event.startsWith('create:')));
    assert.deepEqual(options.guards, []);
    assert.deepEqual(routed('api').map(p=>p.metadata.name), ['school-mamage-api-1']);
    assert.deepEqual(routed('web').map(p=>p.metadata.name), ['school-mamage-web-1']);
  }
});

test('preflight checks healthy baseline capacity, disk pressure and the candidate shared storage contract', async () => {
  const {options, controls, events} = rolloutFixture();
  controls.diskPressure = true;
  await assert.rejects(switchRelease(options), /disk pressure/);
  assert.deepEqual(events, []);
  const singleton = {api:{replicaCount:1,autoscaling:false},web:{replicaCount:1}};
  assert.doesNotThrow(() => assertCandidateCapacity(singleton));
  const multi = {api:{replicaCount:2,autoscaling:true,minReplicas:2,maxReplicas:3},web:{replicaCount:2}};
  assert.throws(() => assertCandidateCapacity(multi), /ReadWriteMany claim: data/);
  const data = {accessMode:'ReadWriteMany'};
  assert.throws(() => assertCandidateCapacity({...multi,persistence:{data}}), /ReadWriteMany claim: webAssets/);
  assert.doesNotThrow(() => assertCandidateCapacity({...multi,persistence:{data,webAssets:data}}));

  const insufficient = rolloutFixture();
  insufficient.controls.scaleUp = true;
  await assert.rejects(switchRelease(insufficient.options), /Insufficient healthy baseline pods/);
  assert.deepEqual(insufficient.events, []);
  const changed = rolloutFixture();
  changed.controls.scaleAfterReady = true;
  await assert.rejects(switchRelease(changed.options), /Guard capacity changed before handoff/);
  assert.ok(!changed.events.some(event=>/^(pin|helm):/.test(event)));
  assert.deepEqual(changed.options.guards, []);
});

test('two replicas per component retain two serving guards, and every new endpoint joins before detaching', async () => {
  const {options, events, routed, evidence} = rolloutFixture({api:2,web:2}, {nodes:['node-a','node-b']});
  await switchRelease(options);
  assert.deepEqual(evidence['guard-capacity.json'], {api:{replicas:2,guards:2},web:{replicas:2,guards:2}});
  assert.deepEqual(events.filter(event=>event.startsWith('dry-run:')), [apiGuard,apiGuard+'-2',webGuard,webGuard+'-2'].map(guard=>'dry-run:'+guard));
  assert.equal(events.filter(event=>event==='web-handoff').length,2);
  assert.equal(routed('api').length,2);
  assert.equal(routed('web').length,2);
});

test('active HPA reserves its configured ceiling and a late failure rolls back to all guards', async () => {
  const {options, controls, routed, evidence} = rolloutFixture({api:2,web:2}, {apiMax:3});
  options.apiAutoscaling = {minReplicas:1,maxReplicas:3};
  controls.failVerify = true;
  await assert.rejects(switchRelease(options), /Final verification failed/);
  assert.deepEqual(evidence['guard-capacity.json'], {api:{replicas:2,guards:3},web:{replicas:2,guards:2}});
  assert.deepEqual(routed('api').map(pod=>pod.metadata.name), [apiGuard,apiGuard+'-2',apiGuard+'-3']);
  assert.deepEqual(routed('web').map(pod=>pod.metadata.name), [webGuard,webGuard+'-2']);
});

test('an upload-only snapshot change still restores both guards and skips release completion', async () => {
  const {options, routed, evidence} = rolloutFixture();
  const before = {
    counts: [{organization_id: 1, unit_id: null, albums: 2, photos: 10}],
    folders: [],
    grants: []
  };
  const after = structuredClone(before);
  after.counts[0].photos++;
  options.verify = () => assertProtectedSnapshot(before, after);
  options.complete = () => assert.fail('Unexpected release completion');
  await assert.rejects(switchRelease(options), error => {
    assert.match(error.message, /photos \(groups increased=1, decreased=0\).*Concurrent writes/);
    assert.doesNotMatch(error.message, /albums \(|album folders \(|face-search grants \(/);
    return true;
  });
  assert.deepEqual(routed('api').map(pod => pod.metadata.name), [apiGuard]);
  assert.deepEqual(routed('web').map(pod => pod.metadata.name), [webGuard]);
  assert.deepEqual(evidence['traffic-recovery.json'], [
    {component: 'web', serving: [webGuard]}, {component: 'api', serving: [apiGuard]}
  ]);
});

test('HPA scale-up and a same-name replacement stay off the API Service until their UIDs are verified', async () => {
  const {options, routed, pods, deployments, events} = rolloutFixture({api:2,web:1}, {apiMax:3});
  options.apiAutoscaling = {minReplicas:1,maxReplicas:3};
  const admitted = new Set();
  options.verifyApiDatabase = batch => {
    for (const pod of batch) {
      assert.ok(!routed('api').some(serving => serving.metadata.uid === pod.metadata.uid));
      admitted.add(pod.metadata.uid);
    }
  };
  const beforeVerify = options.verify;
  options.verify = () => {
    beforeVerify();
    const previous = pods.get('school-mamage-api-2-1');
    const replacement = (name, uid, ip) => {
      const pod = structuredClone(previous);
      Object.assign(pod.metadata, {name,uid});
      delete pod.metadata.labels[verifiedApiLabel];
      pod.status.podIP = ip;
      pods.set(name,pod);
    };
    replacement(previous.metadata.name, 'replacement-uid', '192.0.2.201');
    replacement('school-mamage-api-2-2', 'hpa-uid', '192.0.2.202');
    deployments.get('school-mamage-api').spec.replicas = 3;
    assert.deepEqual(routed('api').map(pod => pod.metadata.uid), ['school-mamage-api-2']);
  };
  await switchRelease(options);
  assert.ok(admitted.has('replacement-uid') && admitted.has('hpa-uid'));
  assert.equal(routed('api').length,3);
  assert.ok(events.indexOf('restore:api') > events.indexOf('verify'));
});

test('the API admission patch cannot label a replacement that races a verified candidate', async () => {
  const {options, controls, pods, routed} = rolloutFixture();
  controls.beforePodPatch = name => {
    if (name !== 'school-mamage-api-2') return;
    const replacement = structuredClone(pods.get(name));
    replacement.metadata.uid = 'unverified-uid';
    pods.set(name,replacement);
  };
  await assert.rejects(switchRelease(options), /UID precondition failed/);
  assert.equal(pods.get('school-mamage-api-2').metadata.labels[verifiedApiLabel], undefined);
  assert.deepEqual(routed('api').map(pod => pod.metadata.name), [apiGuard]);
});

test('rollback rechecks a same-name replacement guard before exposing it', async () => {
  const {options, controls, pods, routed, evidence} = rolloutFixture();
  const previousVerify = options.verify;
  options.verify = () => {
    previousVerify();
    const replacement = structuredClone(pods.get(apiGuard));
    replacement.metadata.uid = 'replacement-guard-uid';
    delete replacement.metadata.labels[verifiedApiLabel];
    pods.set(apiGuard,replacement);
    throw Error('Final verification failed');
  };
  options.verifyApiDatabase = batch => {
    if (batch.some(pod => pod.metadata.uid === 'replacement-guard-uid')) throw Error('Replacement guard database mismatch');
  };
  await assert.rejects(switchRelease(options), /Final verification failed/);
  assert.equal(pods.get(apiGuard).metadata.labels[verifiedApiLabel], undefined);
  assert.deepEqual(routed('api').map(pod => pod.metadata.name), ['school-mamage-api-2']);
  assert.match(evidence['traffic-recovery.json'][1].error, /Replacement guard database mismatch/);
});

test('an autoscaled candidate that shrinks while isolated cannot cut serving capacity', async () => {
  const {options, controls, routed, events} = rolloutFixture({api:2,web:1}, {apiMax:3});
  options.apiAutoscaling = {minReplicas:1,maxReplicas:3};
  controls.idleCandidate = true;
  await assert.rejects(switchRelease(options), /Candidate pods are not all ready/);
  assert.ok(!events.includes('open:api'));
  assert.equal(routed('api').length,3);
});

test('rollout, handoff and final verification failures restore both Services to their original guards', async () => {
  for (const [fail, value, message] of [
    ['failUpgrade','api',/Helm failed/], ['unreadyApi',true,/Candidate pods are not all ready/],
    ['oldApi',true,/old pods are still present/], ['noCandidateEndpoint',true,/Candidate endpoint missing/],
    ['staleApi',true,/Candidate endpoint did not become exclusive/], ['failHandoff',true,/Web handoff failed/],
    ['failUpgrade','web',/Helm failed/], ['failVerify',true,/Final verification failed/]
  ]) {
    const {options, controls, events, routed, evidence} = rolloutFixture();
    controls[fail] = value;
    await assert.rejects(switchRelease(options), message);
    assert.ok(!events.some(e => e.startsWith('delete:')));
    assert.deepEqual(options.guards, [apiGuard, webGuard]);
    assert.deepEqual(routed('api').map(p=>p.metadata.name), [apiGuard]);
    assert.deepEqual(routed('web').map(p=>p.metadata.name), [webGuard]);
    assert.deepEqual(evidence['traffic-recovery.json'], [{component:'web',serving:[webGuard]},{component:'api',serving:[apiGuard]}]);
    if (fail === 'noCandidateEndpoint') assert.ok(!events.includes('detach:api'));
  }
});

test('cleanup failure leaves the validated candidate serving and records the remaining detached guard', async () => {
  const {options, controls, routed, evidence} = rolloutFixture();
  controls.cleanupFailure = true;
  await switchRelease(options);
  assert.deepEqual(options.guards,[webGuard]);
  assert.deepEqual(routed('web').map(p=>p.metadata.name), ['school-mamage-web-2']);
  assert.deepEqual(evidence['guard-cleanup-warning.json'], [{guard:webGuard,error:'Fixture cleanup failed'}]);
});

test('a failed guard cannot displace a ready candidate during recovery', async () => {
  const {options, controls, routed, evidence} = rolloutFixture();
  controls.failVerify = true;
  controls.deadApiGuard = true;
  await assert.rejects(switchRelease(options), /Final verification failed/);
  assert.deepEqual(routed('api').map(p=>p.metadata.name), ['school-mamage-api-2']);
  assert.deepEqual(routed('web').map(p=>p.metadata.name), [webGuard]);
  assert.match(evidence['traffic-recovery.json'][1].error, /Transition guard is not ready/);
});

test('the first upgrade is blocked if the candidate Web release would use a different asset claim', async () => {
  const {options, events} = rolloutFixture();
  options.webAssetsClaim = 'other-claim';
  await assert.rejects(switchRelease(options), /must use the same hashed-assets claim/);
  assert.ok(!events.some(event => event.startsWith('helm:')));
});

test('an old ready API endpoint in a separate slice blocks the Web handoff', () => {
  const api = 'school-mamage-api';
  const pod = {metadata:{uid:'candidate'},status:{podIP:'192.0.2.1'}};
  const candidate = {targetRef:{uid:'candidate'},addresses:['192.0.2.1'],conditions:{ready:true}};
  const old = {targetRef:{uid:'old'},addresses:['192.0.2.2'],conditions:{ready:true}};
  const json = (...args) => {
    assert.equal(args.at(-1),'kubernetes.io/service-name='+api);
    return {items:[{endpoints:[candidate]},{endpoints:[old]}]};
  };
  assert.equal(endpointsReady(json, [[api,pod]], [[api,pod]]), false);
  old.conditions = {ready:false,terminating:true,serving:true};
  assert.equal(endpointsReady(json, [[api,pod]], [[api,pod]]), false);
  old.conditions = {ready:false,terminating:true};
  assert.equal(endpointsReady(json, [[api,pod]], [[api,pod]]), true);
});

test('Web handoff checks every candidate bundle through the old guard and on its shared volume, then checks the API proxy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-web-handoff-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const shared = path.join(dir,'shared'), served = path.join(dir,'served');
  fs.mkdirSync(shared);
  fs.mkdirSync(served);
  fs.writeFileSync(path.join(dir,'wget'), `#!/bin/sh
    for arg do url=$arg; done
    case "$url" in
      http://127.0.0.1:8080/api/health/ready) test -f "$HANDOFF_SERVED/ready" ;;
      http://127.0.0.1:8080/bundle.*) cat "$HANDOFF_SERVED/$(basename "$url")" ;;
      *) exit 2 ;;
    esac
  `, {mode:0o700});
  const assets = ['bundle.app.a123.js','bundle.lazy.b456.js','bundle.c789.css'];
  const manifest = assets.map(file => {
    fs.writeFileSync(path.join(shared,file),file);
    fs.writeFileSync(path.join(served,file),file);
    return createHash('sha256').update(file).digest('hex')+'  ./'+file;
  }).join('\n');
  const ready = path.join(served,'ready');
  fs.writeFileSync(ready,'ok');
  const kube = (...args) => {
    assert.deepEqual(args.slice(0,7), ['exec','pod/'+webGuard,'-c','web','--','sh','-ec']);
    const script = args[7].replace('/var/cache/mamage-assets',shared);
    // The nginx image uses ash with pipefail, while Ubuntu's /bin/sh is dash.
    return execFileSync('bash',['-ec',script,...args.slice(8)], {
      env:{...process.env,PATH:dir+':'+process.env.PATH,HANDOFF_SERVED:served}, stdio:'pipe'
    });
  };
  const verify = () => verifyWebHandoff(kube, webGuard, manifest);
  assert.doesNotThrow(verify);
  fs.writeFileSync(path.join(served,assets[1]),'old guard returned HTML');
  assert.throws(verify, /Hashed asset differs on the old Web guard: bundle\.lazy/);
  fs.writeFileSync(path.join(served,assets[1]),assets[1]);
  fs.unlinkSync(path.join(shared,assets[2]));
  assert.throws(verify, /bundle\.c789\.css/);
  fs.writeFileSync(path.join(shared,assets[2]),assets[2]);
  fs.unlinkSync(ready);
  assert.throws(verify, /Command failed/);
});

test('stage values keep the live Web image in the API render and only pass chart image fields to Helm', () => {
  const {properties} = require('../deploy/helm/mamage/values.schema.json').definitions.image;
  const before = {images:{web:{digest:'baseline'}}};
  const next = {images:{web:{digest:'override'}}, web:{replicaCount:2}};
  const build = component => ({repository:'mamage-'+component,tag:'release',digest:'candidate',pullPolicy:'Never',dockerConfigId:'config'});
  const images = {api:build('api'),web:build('web')};
  const api = releaseStageValues('api', next, before, images);
  const web = releaseStageValues('web', next, before, images);
  assert.equal(api.images.web.digest, 'baseline');
  assert.equal(web.images.web.digest, 'candidate');
  assert.equal(api.web.replicaCount, 2);
  for (const image of [api.images.api, web.images.api, web.images.web]) {
    assert.deepEqual(Object.keys(image).sort(), Object.keys(properties).sort());
  }
});

test('import follows the platform manifest and records its Docker config separately from the containerd target', () => {
  const digestOf = content => 'sha256:' + createHash('sha256').update(content).digest('hex');
  const configId = digestOf('docker config');
  const manifestType = 'application/vnd.oci.image.manifest.v1+json';
  const layer = digestOf('docker layer');
  const manifest = JSON.stringify({config:{digest:configId},layers:[{digest:layer}]});
  const index = JSON.stringify({manifests:[
    {mediaType:manifestType,digest:digestOf(manifest),platform:{os:'linux',architecture:'amd64'}},
    {mediaType:manifestType,digest:digestOf('other manifest'),platform:{os:'unknown',architecture:'unknown'}}
  ]}) + '\n';
  const digest = digestOf(index), tag = 'release-'+'a'.repeat(12), ref = 'docker.io/library/mamage-web:'+tag;
  const blobs = new Map([[digest,index],[digestOf(manifest),manifest]]);
  const aliases = [];
  let dockerId = configId;
  const run = (...args) => {
    if (args[0] === 'docker') return JSON.stringify({Id:dockerId,Os:'linux',Architecture:'amd64'});
    if (args[2] === 'content') {
      if (args[3] === 'ls') {
        assert.equal(args[4], '--quiet');
        return [configId,layer].join('\n');
      }
      assert.equal(args[3], 'get');
      assert.ok(blobs.has(args[4]));
      return blobs.get(args[4]);
    }
    if (args[3] === 'list') return `REF TYPE DIGEST\n${ref} application/vnd.oci.image.index.v1+json ${digest}\n`;
    assert.equal(args[3], 'tag');
    aliases.push(args.slice(4));
  };
  const log = (name, command) => assert.deepEqual([name, command], ['web-import', 'bash']);
  assert.deepEqual(importReleaseImage(run, log, 'web', tag),
    {repository:'mamage-web',tag,digest,dockerConfigId:configId,pullPolicy:'Never'});
  assert.deepEqual(aliases, [[ref, 'docker.io/library/mamage-web@'+digest]]);
  dockerId = digest;
  assert.throws(() => importReleaseImage(run, log, 'web', tag), /does not reference the Docker config ID/);
  assert.equal(aliases.length, 1);
});

test('runtime image proof accepts the index, platform manifest and config ID across common CRI formats', () => {
  const content = new Map();
  const put = value => {
    const bytes = JSON.stringify(value);
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    content.set(digest, bytes);
    return digest;
  };
  const manifestType = 'application/vnd.oci.image.manifest.v1+json';
  const amdConfig = 'sha256:' + 'a'.repeat(64), armConfig = 'sha256:' + 'b'.repeat(64);
  const amd = put({config:{digest:amdConfig},layers:[]});
  const arm = put({config:{digest:armConfig},layers:[]});
  const digest = put({manifests:[
    {mediaType:manifestType,digest:amd,platform:{os:'linux',architecture:'amd64'}},
    {mediaType:manifestType,digest:arm,platform:{os:'linux',architecture:'arm64',variant:'v8'}},
  ]});
  const requested = 'mamage-api@' + digest;
  const verifier = createPodImageVerifier(id => content.get(id), nodeName => ({
    status:{nodeInfo:{operatingSystem:'linux',architecture:nodeName}}
  }));
  const probe = (imageID, nodeName = 'arm64', reference = requested) =>
    verifier({metadata:{name:'fixture'},spec:{nodeName},status:{containerStatuses:[{name:'api',imageID}]}}, 'api', reference);
  for (const acceptable of [
    digest, 'docker-pullable://docker.io/library/mamage-api@'+digest,
    'cri-o://sha256:'+'b'.repeat(64), 'containerd://'+armConfig, 'docker://'+armConfig, armConfig.slice(7),
    'localhost:5000/mamage/api@'+arm, 'cri-o://registry.example.invalid/mamage/api@'+arm
  ]) assert.doesNotThrow(() => probe(acceptable));
  assert.doesNotThrow(() => probe(amdConfig,'amd64'));
  assert.doesNotThrow(() => probe(armConfig,'arm64','mamage-api@'+arm));
  assert.throws(() => probe(amd), /Unexpected running image/);
  assert.throws(() => probe(amdConfig), /Unexpected running image/);
  assert.throws(() => probe('mamage-api:latest'), /invalid imageID/);
  const dubious = createPodImageVerifier(() => '{}', () => assert.fail('Unexpected node lookup'));
  assert.throws(() => dubious({metadata:{name:'fixture'},spec:{},status:{containerStatuses:[{name:'api',imageID:armConfig}]}},
    'api', requested), /content digest mismatch/);
});

test('baseline and candidate gates reject a correct requested digest paired with the wrong runtime image', async () => {
  const {deployment,pods} = runningApiFixture();
  pods[0].status.containerStatuses[0].imageID = 'containerd://sha256:' + 'f'.repeat(64);
  assert.throws(() => assertCompatibleApiWorkers({deployment,requirements:[{migration:news011}],release:'school',
    json:() => ({items:pods}), kube:() => assert.fail('Unexpected probe of the wrong running image')}),
  /Unexpected running image for api Pod api-a/);

  for (const component of ['api','web']) {
    const {options,controls,routed,events} = rolloutFixture();
    controls.wrongRunningImage = component;
    await assert.rejects(switchRelease(options), new RegExp('Unexpected running image for ' + component));
    assert.ok(!events.includes('open:' + component));
    assert.deepEqual(routed(component).map(pod => pod.metadata.name), [component === 'api' ? apiGuard : webGuard]);
  }
});

test('guard admission rejects a tag that runs different content on the baseline node', async () => {
  const {options,events,pods,routed} = rolloutFixture();
  const kube = options.kube;
  options.kube = (action,...args) => {
    kube(action,...args);
    if (action === 'wait') pods.get(apiGuard).status.containerStatuses[0].imageID = 'cri-o://sha256:'+'f'.repeat(64);
  };
  await assert.rejects(switchRelease(options), /tagged guard differs from its node baseline/);
  assert.ok(!events.includes('pin:api'));
  assert.deepEqual(routed('api').map(pod => pod.metadata.name), ['school-mamage-api-1']);
});


test('API admission rejects a runtime image change on the same Pod before applying its label', async () => {
  const {options,controls,pods,routed} = rolloutFixture();
  controls.beforePodPatch = name => {
    if (name === 'school-mamage-api-2') {
      pods.get(name).status.containerStatuses[0].imageID = 'containerd://sha256:'+'f'.repeat(64);
    }
  };
  await assert.rejects(switchRelease(options), /Image ID precondition failed/);
  assert.deepEqual(routed('api').map(pod => pod.metadata.name), [apiGuard]);
});
