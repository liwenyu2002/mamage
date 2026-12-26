const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { listMigrationFiles } = require('../apps/server/lib/migration_files');
const { containerdTargets, dockerConfig, verifyContainerdConfig } = require('./release-retention.cjs');

function merge(base, override) {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? merge(result[key] || {}, value) : value;
  }
  return result;
}
function assertReleaseMigrations(applied, directory) {
  const expected = listMigrationFiles(directory);
  assert.ok(expected.length, 'No migration files found in candidate release');
  const recorded = new Set(applied);
  const missing = expected.filter(file => !recorded.has(file));
  if (missing.length) throw Error('Apply and separately verify candidate database migrations before releasing: ' + missing.join(', '));
}

function importReleaseImage(run, logRun, component, tag) {
  const repository = 'mamage-' + component;
  const config = dockerConfig(run, repository + ':' + tag);
  // Stream to containerd rather than retaining a second multi-gigabyte image archive.
  logRun(component + '-import', 'bash', ['-o', 'pipefail', '-ec', `sudo docker save ${repository}:${tag} | sudo k3s ctr images import -`], 600000);
  const ref = `docker.io/library/${repository}:${tag}`;
  const targets = containerdTargets(run('k3s', 'ctr', 'images', 'list'));
  const target = targets.get(ref);
  verifyContainerdConfig(run, target, config);
  const { digest } = target;
  const alias = `docker.io/library/${repository}@${digest}`;
  if (targets.has(alias)) assert.deepEqual(targets.get(alias), target, 'Containerd digest alias has an unexpected target');
  else run('k3s', 'ctr', 'images', 'tag', ref, alias);
  return { repository, tag, digest, dockerConfigId: config.id, pullPolicy: 'Never' };
}

function releaseStageValues(stage, next, beforeValues, images) {
  const chartImage = ({ repository, tag, digest, pullPolicy }) => ({ repository, tag, digest, pullPolicy });
  return { ...next, images: { ...next.images, api: chartImage(images.api),
    web: stage === 'web' ? chartImage(images.web) : beforeValues.images.web } };
}

function verifyWebHandoff(kube, guard, artifactFiles) {
  const bundles = artifactFiles.split('\n').map(line =>
    /^([a-f0-9]{64})  \.\/(bundle\.[A-Za-z0-9_.-]+\.(?:js|css)(?:\.LICENSE\.txt)?)$/.exec(line)).filter(Boolean);
  assert.ok(bundles.some(([, , file]) => file.endsWith('.js')), 'Verified Web artifact has no hashed JavaScript bundles');
  kube('exec', 'pod/' + guard, '-c', 'web', '--', 'sh', '-ec', `
    set -o pipefail
    origin=http://127.0.0.1:8080
    while [ "$#" -gt 0 ]; do
      expected=$1
      file=$2
      shift 2
      stored=$(sha256sum "/var/cache/mamage-assets/$file" | cut -d ' ' -f1)
      served=$(wget -T 10 -qO- "$origin/$file" | sha256sum | cut -d ' ' -f1)
      if [ "$stored" != "$expected" ] || [ "$served" != "$expected" ]; then
        echo "Hashed asset differs on the old Web guard: $file" >&2
        exit 1
      fi
    done
    wget -T 10 -qO /dev/null "$origin/api/health/ready"
  `, '--', ...bundles.flatMap(([, digest, file]) => [digest, file]));
}

function endpointsReady(json, endpoints, exclusive) {
  const services = [...new Set(endpoints.map(([name]) => name))];
  const live = new Map(services.map(name => [name,
    json('get', 'endpointslice', '-l', 'kubernetes.io/service-name=' + name).items.flatMap(s => s.endpoints || [])
      .filter(e => e.conditions?.ready === true && !e.conditions.terminating)]));
  const exclusiveService = exclusive[0]?.[0];
  const exclusiveUids = new Set(exclusive.map(([,pod]) => pod.metadata.uid));
  return endpoints.every(([name, pod]) => live.get(name).some(e =>
    e.targetRef?.uid === pod.metadata.uid && e.addresses.includes(pod.status.podIP))) &&
    (!exclusiveService || live.get(exclusiveService).every(e => exclusiveUids.has(e.targetRef?.uid)));
}

function assertNoTransitionGuards(json, release) {
  const services = ['api', 'web'].map(component => release + '-mamage-' + component);
  const isGuard = name => services.some(service => name?.startsWith(service + '-release-'));
  const assertClear = names => {
    const guards = [...new Set(names.filter(isGuard))];
    assert.ok(!guards.length, 'Unresolved transition guards: ' + guards.join(', '));
  };
  // The instance label changes once a guard starts receiving traffic.
  assertClear(json('get', 'pods').items.map(pod => pod.metadata.name));
  const selector = 'kubernetes.io/service-name in (' + services.join(',') + ')';
  assertClear(json('get', 'endpointslice', '-l', selector).items.flatMap(slice =>
    (slice.endpoints || []).map(endpoint => endpoint.targetRef?.name)));
}

function buildReleaseApi(run, logRun, { apiBase, compatibility, sha, tag }) {
  const image = 'mamage-api:' + tag;
  const build = (log, dockerfile, target, args = []) => logRun(log, 'sudo', ['docker', 'build', ...args,
    '--label', 'org.opencontainers.image.revision=' + sha, '-f', 'deploy/docker/Dockerfile.api' + dockerfile, '-t', target, '.']);
  if (apiBase) {
    build('api-build', '.refresh', image, ['--pull=false', '--build-arg', 'API_IMAGE=' + apiBase]);
    return;
  }
  const base = image + '-base';
  build('api-build', '', base);
  if (compatibility) build('api-compatible-build', '.compat', image, ['--build-arg', 'API_IMAGE=' + base]);
  else run('sudo', ['docker', 'tag', base, image]);
}

async function switchRelease({ release, sha, images, guards, kube, json, createPod, waitEndpoints, checkWebHandoff, webAssetsClaim, upgrade }) {
  assertNoTransitionGuards(json, release);
  const components = ['api', 'web'];
  const name = component => release + '-mamage-' + component;
  const image = component => images[component].repository + '@' + images[component].digest;
  const ready = pod => !pod.metadata.deletionTimestamp && pod.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True');
  const managedPods = component => json('get', 'pods', '-l',
    'app.kubernetes.io/instance=' + release + ',app.kubernetes.io/component=' + component).items
    .filter(pod => pod.metadata.ownerReferences?.some(owner => owner.kind === 'ReplicaSet' && owner.controller) && ready(pod));
  const guardNames = {};
  for (const component of components) {
    const deployment = json('get', 'deployment', name(component));
    const spec = structuredClone(deployment.spec.template.spec);
    spec.nodeName = managedPods(component).find(pod => pod.spec.nodeName)?.spec.nodeName;
    assert.ok(spec.nodeName, 'No healthy baseline pod: ' + component);
    delete spec.affinity;
    const app = spec.containers.find(container => container.name === component);
    assert.ok(app, 'Missing app container: ' + component);
    if (component === 'web') {
      const retain = spec.initContainers?.find(c => c.name === 'retain-hashed-assets');
      const mount = app.volumeMounts?.find(m => m.mountPath === '/var/cache/mamage-assets' && m.readOnly && !m.subPath && !m.subPathExpr);
      assert.ok(mount && retain?.volumeMounts?.some(m => m.name === mount.name && m.mountPath === '/assets' &&
        !m.readOnly && !m.subPath && !m.subPathExpr), 'Web guard needs the shared hashed-assets volume');
      assert.equal(spec.volumes?.find(v => v.name === mount.name)?.persistentVolumeClaim?.claimName,
        webAssetsClaim, 'Web guard and release must use the same hashed-assets claim');
      // Reuse the chart's append-only init. The old Nginx and its original init keep their images and configuration.
      spec.initContainers.push({ ...retain, name: 'retain-candidate-assets', image: image('web'), imagePullPolicy: 'Never' });
    } else {
      for (const container of [app, ...(spec.initContainers || []).filter(c => c.image === app.image)]) {
        container.image = image(component);
        container.imagePullPolicy = 'Never';
      }
    }
    const guard = name(component) + '-release-' + sha.slice(0, 8);
    const labels = { ...deployment.spec.template.metadata.labels, 'app.kubernetes.io/instance': 'release-guard' };
    delete labels['pod-template-hash'];
    guardNames[component] = guard;
    guards.push(guard);
    createPod({ apiVersion: 'v1', kind: 'Pod', metadata: { name: guard, labels }, spec });
  }
  for (const guard of guards) kube('wait', '--for=condition=Ready', 'pod/' + guard, '--timeout=180s');
  for (const guard of guards) kube('label', 'pod', guard, 'app.kubernetes.io/instance=' + release, '--overwrite');

  const replacements = component => {
    kube('rollout', 'status', 'deployment/' + name(component), '--timeout=300s');
    const deployment = json('get', 'deployment', name(component));
    assert.ok(deployment.spec.template.spec.containers.some(c => c.name === component && c.image === image(component)),
      'Deployment does not target the candidate: ' + component);
    const pods = managedPods(component).filter(p => p.spec.containers.some(c => c.name === component && c.image === image(component)));
    assert.ok(pods.length, 'Replacement deployment is not ready: ' + component);
    return pods.map(pod => [name(component), pod]);
  };
  const guardEndpoints = () => components.map(component => {
    const pod = json('get', 'pod', guardNames[component]);
    assert.ok(ready(pod), 'Transition guard is not ready: ' + component);
    return [name(component), pod];
  });
  // The API chart render can also change the Web Deployment's Nginx checksum.
  await waitEndpoints(guardEndpoints());
  upgrade('api');
  const candidateApi = replacements('api');
  const liveGuards = guardEndpoints();
  await waitEndpoints([...liveGuards, candidateApi[0]], [liveGuards[0], ...candidateApi]);
  checkWebHandoff(guardNames.web);
  upgrade('web');
  await waitEndpoints(components.map(component => replacements(component)[0]));
  for (const component of components) {
    const guard = guardNames[component];
    kube('delete', 'pod', guard, '--wait=true', '--timeout=120s');
    guards.splice(guards.indexOf(guard), 1);
  }
}

async function main(sha = process.argv[2], options = JSON.parse(process.argv[3])) {
  if (!/^[a-f0-9]{40}$/.test(sha) || ![options.namespace, options.release].every(s => /^[a-z][a-z0-9-]{0,45}$/.test(s))) throw Error('Invalid release');
  assert.ok(Number.isSafeInteger(options.runId) && options.runId > 0 && /^[a-f0-9]{64}$/.test(options.webSHA256),
    'A verified CI build is required');
  const root = path.resolve(__dirname, '..'), home = os.homedir();
  const archive = path.join(home, 'mamage-deploy/releases', sha + '-' + Date.now());
  const lock = path.join(home, 'mamage-deploy/kubernetes-release.lock');
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  const lockFd = fs.openSync(lock, 'wx', 0o600);
  fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, sha, archive }));
  const save = (name, data) => fs.writeFileSync(path.join(archive, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2), { mode: 0o600 });
  const run = (file, args, opts = {}) => cp.execFileSync(file, args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2, ...opts });
  const kube = (...args) => run('sudo', ['k3s', 'kubectl', '-n', options.namespace, ...args]);
  const json = (...args) => JSON.parse(kube(...args, '-o', 'json'));
  const helm = (...args) => run('sudo', ['env', 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml', 'helm', ...args]);
  const apiName = options.release + '-mamage-api';
  const node = source => run('sudo', ['k3s', 'kubectl', '-n', options.namespace, 'exec', '-i', 'deployment/' + apiName, '--', 'node'], { input: source });
  const snapshot = () => JSON.parse(node(`const {pool}=require('./db');(async()=>{
    const [counts]=await pool.query('SELECT p.organization_id,p.unit_id,COUNT(DISTINCT p.id) albums,COUNT(ph.id) photos FROM projects p LEFT JOIN photos ph ON ph.project_id=p.id GROUP BY p.organization_id,p.unit_id ORDER BY p.organization_id,p.unit_id');
    const [folders]=await pool.query('SELECT organization_id,unit_key,revision,SHA2(CAST(state AS CHAR),256) sha FROM album_desktop_workspaces ORDER BY organization_id,unit_key');
    const [grants]=await pool.query('SELECT * FROM face_search_grants ORDER BY organization_id,user_id');
    console.log(JSON.stringify({counts,folders,grants}));await pool.end();
  })().catch(e=>{console.error(e.code||e.name);process.exitCode=1});`));
  const logRun = (name, file, args, timeout = 1800000) => {
    const fd = fs.openSync(path.join(archive, name + '.log'), 'w', 0o600);
    try { run(file, args, { stdio: ['ignore', fd, fd], timeout }); }
    finally { fs.closeSync(fd); }
  };
  const guards = [];
  const waitEndpoints = async (endpoints, exclusive = []) => {
    for (const [, pod] of endpoints) {
      assert.ok(pod.metadata.uid && pod.status.podIP, 'Cannot identify endpoint for ' + pod.metadata.name);
    }
    for (let attempt = 0; attempt < 90; attempt++) {
      if (endpointsReady(json, endpoints, exclusive)) return;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Error('Ready endpoints missing for ' + endpoints.map(([,pod]) => pod.metadata.name).join(', '));
  };
  try {
    assertNoTransitionGuards(json, options.release);
    const disk = fs.statfsSync(archive);
    if (Number(disk.bavail) * Number(disk.bsize) < 12 * 1024 ** 3) throw Error('Need 12 GiB available for a safe release');
    const beforeValues = JSON.parse(helm('get', 'values', options.release, '-n', options.namespace, '--all', '-o', 'json'));
    save('values-before.private.json', beforeValues);
    const secret = json('get', 'secret', beforeValues.existingSecret);
    save('runtime-secret-before.private.json', secret);
    const db = Buffer.from(secret.data.DB_NAME, 'base64').toString();
    if (!/^[a-zA-Z0-9_]+$/.test(db)) throw Error('Invalid database name');
    const applied = JSON.parse(node(`const {pool}=require('./db');(async()=>{
      const [rows]=await pool.query('SELECT filename FROM schema_migrations');
      console.log(JSON.stringify(rows.map(row=>row.filename)));await pool.end();
    })().catch(e=>{console.error(e.code);process.exitCode=1})`));
    assertReleaseMigrations(applied);
    const tag = 'release-' + sha.slice(0, 12);
    const localBase = (reference, component) => {
      const id = run('sudo', ['docker', 'image', 'inspect', reference, '--format', '{{.Id}}']).trim();
      assert.match(id, /^sha256:[a-f0-9]{64}$/);
      if (reference.startsWith('sha256:')) assert.equal(id, reference);
      const alias = `mamage-${component}:verified-base-${id.slice(7, 19)}`;
      run('sudo', ['docker', 'tag', id, alias]);
      return alias;
    };
    const apiBase = options.base ? localBase(options.base, 'api') : null;
    const webBase = options.webBase ? localBase(options.webBase, 'web') : null;
    console.log('Building API and checking the actual native runtime');
    buildReleaseApi(run, logRun, { apiBase, compatibility: options.compatibility, sha, tag });
    for (const script of ['verify_container_runtime.js', 'test_compatible_image_runtime.js']) {
      logRun('api-native-' + script, 'sudo', ['docker', 'run', '--rm', '--network=none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL',
        '-e', 'EXPECT_LEGACY_CPU=' + (options.compatibility ? '1' : '0'), 'mamage-api:' + tag, 'node', 'scripts/' + script]);
    }
    // The complete API and browser suites ran in CI. Check native binaries here on the actual CPU.
    logRun('api-migrations', 'sudo', ['docker', 'run', '--rm', '--network=none', 'mamage-api:' + tag, 'node', 'scripts/test_migration_files.js']);
    console.log('Packaging the browser-tested web artifact from CI run ' + options.runId);
    logRun('web-build', 'sudo', ['docker', 'build', '--pull=false',
      ...(webBase ? ['--build-arg', 'NGINX_IMAGE=' + webBase] : []), '--label', 'org.opencontainers.image.revision=' + sha,
      '-f', 'deploy/docker/Dockerfile.web.release', '-t', 'mamage-web:' + tag, '.']);
    logRun('web-check', 'sudo', ['docker', 'run', '--rm', '--network=none', '--read-only', '--tmpfs', '/tmp', '--add-host', 'mamage-api:127.0.0.1', 'mamage-web:' + tag, 'nginx', '-t']);
    // Compare the complete served tree, including extra files inherited from a base.
    const listFiles = ['find', '.', '-type', 'f', '-exec', 'sha256sum', '{}', '+'];
    const manifest = output => output.trim().split('\n').sort().join('\n');
    const artifactFiles = manifest(run(listFiles[0], listFiles.slice(1), {cwd:path.join(root,'release-web')}));
    const imageFiles = manifest(run('sudo', ['docker', 'run', '--rm', '--network=none', '--read-only',
      '-w', '/usr/share/nginx/html', '--entrypoint', listFiles[0], 'mamage-web:' + tag, ...listFiles.slice(1)]));
    assert.equal(imageFiles, artifactFiles, 'Web image file list or content differs from CI');
    const images = {};
    for (const component of ['api', 'web']) {
      console.log('Importing verified ' + component + ' image');
      images[component] = importReleaseImage((...args) => run('sudo', args), logRun, component, tag);
    }
    save('images.json', images);
    const override = options.values ? JSON.parse(fs.readFileSync(path.join(root, 'release-values.private.json'), 'utf8')) : {};
    const next = merge(beforeValues, override);
    next.config = { ...next.config, MAMAGE_RELEASE_SHA: sha };
    const before = snapshot(); save('protected-before.json', before);
    const databasePod = json('get', 'pods').items.find(p => p.spec.containers.some(c => /mamage-mysql/.test(c.image)) && p.status.phase === 'Running');
    if (!databasePod) throw Error('Database pod not found');
    console.log('Backing up the live database before switch');
    const dumpFd = fs.openSync(path.join(archive, 'database-before.sql.gz'), 'w', 0o600);
    try {
      run('sudo', ['k3s', 'kubectl', '-n', options.namespace, 'exec', databasePod.metadata.name, '--',
        'bash', '-o', 'pipefail', '-ec', `export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; mysqldump -uroot --single-transaction --quick --no-tablespaces --set-gtid-purged=OFF --hex-blob ${db} | gzip -1`], { stdio: ['ignore', dumpFd, 'inherit'], timeout: 300000 });
    } finally { fs.closeSync(dumpFd); }
    run('gzip', ['-t', path.join(archive, 'database-before.sql.gz')]);
    await switchRelease({
      release: options.release, sha, images, guards, kube, json, waitEndpoints,
      webAssetsClaim: next.persistence.webAssets.existingClaim || options.release + '-mamage-webassets',
      checkWebHandoff: guard => verifyWebHandoff(kube, guard, artifactFiles),
      createPod: pod => run('sudo', ['k3s', 'kubectl', '-n', options.namespace, 'create', '-f', '-'], { input: JSON.stringify(pod) }),
      upgrade: stage => {
        console.log('Releasing ' + stage + ' with both transition guards online');
        const values = releaseStageValues(stage, next, beforeValues, images);
        save('values-' + stage + '.private.json', values);
        logRun(stage + '-helm', 'sudo', ['env', 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml', 'helm', 'upgrade', options.release,
          path.join(root, 'deploy/helm/mamage'), '-n', options.namespace, '-f', path.join(archive, 'values-' + stage + '.private.json'), '--wait', '--timeout=300s'], 360000);
      }
    });
    assert.deepEqual(snapshot(), before, 'Protected data changed during release; inspect, never restore the production database automatically');
    assert.equal(json('get', 'pod', databasePod.metadata.name).metadata.uid, databasePod.metadata.uid, 'Database pod unexpectedly changed');
    run('curl', ['--fail', '--silent', '--max-time', '15', next.publicURL + '/api/health/ready']);
    const liveIndex = run('curl', ['--fail', '--silent', '--max-time', '15', next.publicURL + '/']);
    assert.equal(liveIndex,fs.readFileSync(path.join(root,'release-web/index.html'),'utf8'),'Web build differs from the tested artifact');
    const receipt = { sha, images, archive, at: new Date().toISOString(), dataVerified: true,
      ciRun:options.runId, webSHA256:options.webSHA256 };
    save('receipt.json', receipt);
    const pointer = path.join(home,'mamage-deploy/current-kubernetes-release.json');
    const pending = pointer+'.'+process.pid;
    fs.writeFileSync(pending, JSON.stringify(receipt,null,2), {mode:0o600,flag:'wx'});
    fs.renameSync(pending,pointer);
    console.log(JSON.stringify({ deployed: sha, dataVerified: true, archive }));
    // Keep the exclusive lock through retirement. A maintenance error does not invalidate a live release.
    if (options.host==='ubuntu@10.1.131.37' && options.namespace==='mamage' && options.release==='school') {
      try {
        const report = require('./release-retention.cjs').maintain(options,true);
        save('retention.json',report);
        console.log('Retired '+report.snapshots+' snapshot(s), '+(report.removedTags || 0)+' old image tag(s)');
      } catch (error) {
        console.warn('Release healthy; retention stopped. Inspect inventory with npm run release:plan.');
        save('retention-warning.json',{error:error.name,reason:error.message.split('\n')[0].slice(0,140)});
      }
    }
  } catch (error) {
    save('attention.json', { error: error.message, guards, action: 'Keep healthy guards online. Do not restore the database or roll back across permission migrations.' });
    throw Error('Release stopped; inspect private logs in ' + archive + ': ' + error.message);
  } finally { fs.closeSync(lockFd); fs.unlinkSync(lock); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {
  main, merge, assertReleaseMigrations, importReleaseImage, switchRelease, releaseStageValues, verifyWebHandoff, endpointsReady, buildReleaseApi
};
