const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { listMigrationFiles, MIGRATIONS_DIR } = require('../apps/server/lib/migration_files');
const { guardSensitiveMigrations, news009, upload010, news011, archive012 } = require('./maintenance-release-preflight.cjs');
const { containerdTargets, dockerConfig, verifyContainerdConfig } = require('./release-retention.cjs');
const { imageStorage, checkImageImport, checkWebAssets, storageBudget, assertStorageBudget } = require('./release-capacity.cjs');
const { planBuildBudget, assertBuildBudget } = require('./release-build-budget.cjs');
const { resolveBuildBase, snapshotReservation } = require('./deploy-kubernetes-capacity.cjs');
const { buildOutput, recordImportStart, failedAttempts, claimUploadStage, releaseDirectories } = require('./release-attempts.cjs');
const { assertNoTransitionGuards, releaseCapacity, trafficLabel, verifiedApiLabel, releaseName,
  isSchoolTarget, assertSchoolBases } = require('./deploy-kubernetes.cjs');

const activityWebProgress014 = '20261226_014_activity_web_progress.sql';
const { videoPublications015, videoPublicationsState } = require('../apps/server/scripts/video-publications-schema.cjs');

function protectedReleaseMigrations(names) {
  const writeContracts = new Set(guardSensitiveMigrations(names));
  // 014 changes the activity-web worker's durable visual checkpoint and media versions.
  return names.filter(name => writeContracts.has(name) || name === activityWebProgress014);
}

const { createPodImageVerifier } = require('./deploy-kubernetes-image.cjs');
const verifyExactPodImage = createPodImageVerifier();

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
  const removed = protectedReleaseMigrations(applied).filter(file => !expected.includes(file));
  if (removed.length) throw Error('Ordinary release cannot roll back across protected migrations: ' + removed.join(', '));
  const missing = expected.filter(file => !recorded.has(file));
  if (missing.length) throw Error('Apply and separately verify candidate database migrations before releasing: ' + missing.join(', '));
}

function snapshotRowsByKey(rows, fields) {
  return new Map(rows.map(row => [JSON.stringify(fields.map(field => row[field])), row]));
}

function assertProtectedSnapshot(before, after) {
  if (isDeepStrictEqual(before, after)) return;

  const changes = [];
  if (Array.isArray(before?.counts) && Array.isArray(after?.counts) && !isDeepStrictEqual(before.counts, after.counts)) {
    const fields = ['organization_id', 'unit_id'];
    const previous = snapshotRowsByKey(before.counts, fields);
    const current = snapshotRowsByKey(after.counts, fields);
    const groups = new Set([...previous.keys(), ...current.keys()]);
    for (const metric of ['albums', 'photos']) {
      let increased = 0, decreased = 0;
      for (const group of groups) {
        const oldCount = Number(previous.get(group)?.[metric] ?? 0);
        const newCount = Number(current.get(group)?.[metric] ?? 0);
        if (newCount > oldCount) increased++;
        if (newCount < oldCount) decreased++;
      }
      if (increased || decreased) changes.push(`${metric} (groups increased=${increased}, decreased=${decreased})`);
    }
    if (!changes.length) changes.push('album and photo count rows differ with no measured count delta');
  }

  for (const [collection, label, key] of [
    ['folders', 'album folders', 'unit_key'],
    ['grants', 'face-search grants', 'user_id']
  ]) {
    const oldRows = before?.[collection], newRows = after?.[collection];
    if (!Array.isArray(oldRows) || !Array.isArray(newRows) || isDeepStrictEqual(oldRows, newRows)) continue;
    const previous = snapshotRowsByKey(oldRows, ['organization_id', key]);
    const current = snapshotRowsByKey(newRows, ['organization_id', key]);
    let added = 0, missing = 0, updated = 0;
    for (const [id, row] of current) {
      if (!previous.has(id)) added++;
      else if (!isDeepStrictEqual(previous.get(id), row)) updated++;
    }
    for (const id of previous.keys()) {
      if (!current.has(id)) missing++;
    }
    changes.push(added || missing || updated ? `${label} (added=${added}, missing=${missing}, updated=${updated})`
      : `${label} rows differ with no measured row delta`);
  }

  const summary = changes.join('; ') || 'snapshot structure differs';
  throw Error('Protected data snapshots differ during release: ' + summary + '. ' +
    'Concurrent writes can cause these differences. The snapshots alone cannot confirm or rule out data loss. ' +
    'Check traffic-recovery.json, then correlate the affected collections with authorized write and worker logs ' +
    'for the rollout window and review the private baseline if needed. Never restore the production database automatically.');
}

const newsWorker = 'lib/ai_job_worker.js';
const newsQueries = 'lib/queries/ai_news.js';
const workerContracts = {
  [news009]: {
    [newsWorker]: ['job.organization_id'],
    [newsQueries]: ['organization_id, client_request_id, request_hash'],
  },
  [upload010]: {
    'routes/upload.js': ['await uploadDao.claimPhotoUpload(', 'await uploadDao.finishPhotoUpload('],
    'lib/queries/upload.js': ['INSERT INTO photo_upload_receipts'],
  },
  [news011]: {
    [newsWorker]: ['MODEL_OUTCOME_UNKNOWN', 'job.dispatch_started_at', 'await startNewsDispatch('],
    [newsQueries]: ['dispatch_started_at IS NULL', 'INSERT INTO ai_news_job_receipts'],
  },
  [archive012]: {
    'lib/activity_article_archive.js': ['FROM activity_article_archive_images'],
    'lib/activity_article_images.js': ['await insertArchivedImages('],
    'lib/queries/activity_assets.js': ['INSERT INTO activity_article_archive_images'],
    'lib/queries/activity_related_albums.js': ['INSERT INTO activity_article_archive_images'],
  },
  [activityWebProgress014]: {
    'lib/activity_web_worker.js': ['job.localDue', 'await dao.markVisualProgress('],
    'lib/queries/activity_web.js': ['p.activity_media_version>', 'UPDATE activity_web_polls SET last_visual_at=?,last_visual_photo=?'],
    'lib/queries/activity_web_album.js': ['p.activity_media_version AS photoVersion'],
  },
};

function workerRequirements(directory = MIGRATIONS_DIR) {
  return protectedReleaseMigrations(listMigrationFiles(directory)).map(migration => {
    const markers = workerContracts[migration];
    assert.ok(markers, 'No online API compatibility check defined for ' + migration);
    const digest = createHash('sha256').update(fs.readFileSync(path.join(directory, migration))).digest('hex');
    return {migration,digest,markers};
  });
}

// Executed with Node in the running API container. Read packaged files only.
function incompatibleWorkerMigrations(directory, requirements) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  return requirements.filter(({migration,digest,markers}) => {
    try {
      const sql = fs.readFileSync(path.join(directory,'scripts/migrations',migration));
      return createHash('sha256').update(sql).digest('hex') !== digest ||
        Object.entries(markers).some(([file, tokens]) => {
          const source = fs.readFileSync(path.join(directory,file), 'utf8');
          return tokens.some(token => !source.includes(token));
        });
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  }).map(({migration}) => migration);
}

function assertReleaseSourceCompatibility(baseline, candidate) {
  const migrations = dir => path.join(dir, 'scripts/migrations');
  const requirements = [baseline, candidate].flatMap(dir => workerRequirements(migrations(dir)));
  for (const dir of [baseline, candidate]) {
    const incompatible = new Set(incompatibleWorkerMigrations(dir, requirements));
    if (incompatible.size) throw Error('Incompatible API write contracts require a separate handoff: ' + [...incompatible].join(', '));
  }
}

function assertCompatibleApiWorkers({ json, kube, release, deployment, requirements, verifyPodImage = verifyExactPodImage }) {
  if (!requirements.length) return;
  const migrations = requirements.map(({migration}) => migration).join(', ');
  const fail = detail => { throw Error(`Ordinary release requires compatible API replicas for ${migrations}. Use the documented maintenance or write handoff when crossing an incompatible version. ${detail}`); };
  const packagedApi = spec => {
    const api = spec.containers.find(c => c.name === 'api');
    if (!api?.securityContext?.readOnlyRootFilesystem || api.volumeMounts?.some(({mountPath}) =>
      mountPath === '/' || mountPath === '/app' || mountPath.startsWith('/app/'))) return null;
    return api;
  };
  const image = packagedApi(deployment.spec.template.spec)?.image;
  if (!/@sha256:[a-f0-9]{64}$/.test(image || '')) fail('Serving API template must use a digest-pinned image with packaged code');
  const labels = 'app.kubernetes.io/instance=' + release + ',app.kubernetes.io/component=api';
  const pods = json('get', 'pods', '-l', labels).items;
  if (!pods.length || pods.length !== deployment.spec.replicas) fail('Cannot verify every serving API replica');
  const source = `console.log(JSON.stringify((${incompatibleWorkerMigrations.toString()})('/app', ${JSON.stringify(requirements)})))`;
  for (const pod of pods) {
    const status = pod.status?.containerStatuses?.find(c => c.name === 'api');
    const name = pod.metadata.name;
    if (pod.metadata.deletionTimestamp || packagedApi(pod.spec)?.image !== image || !status?.containerID || !status.imageID ||
        !status.ready || !status.state?.running) fail('Unverified or mixed API replica: ' + name);
    verifyPodImage(pod, 'api', image);
    let incompatible;
    try { incompatible = JSON.parse(kube('exec','pod/' + name,'-c','api','--','node','-e',source)); }
    catch { fail('Could not verify worker code in ' + name); }
    if (!Array.isArray(incompatible) || incompatible.length) fail('Incompatible API code in ' + name);
  }
}

function databaseTarget(env) {
  const host = env.DB_HOST || '127.0.0.1';
  const rawPort = env.DB_PORT || '3306';
  const port = Number(rawPort);
  const database = env.DB_NAME || 'mamage';
  assert.ok(typeof host === 'string' && host.trim() === host && !/\s/.test(host) &&
    /^\d+$/.test(rawPort) && Number.isInteger(port) && port > 0 && port <= 65535 &&
    /^[a-zA-Z0-9_]+$/.test(database), 'Invalid database target');
  return { host, port, database };
}

const databaseKeys = ['DB_HOST', 'DB_PORT', 'DB_NAME'];

function assertDatabaseTarget(values, secret, baseline) {
  const env = { ...values.config };
  for (const key of databaseKeys) {
    if (Object.hasOwn(secret.data || {}, key)) env[key] = Buffer.from(secret.data[key], 'base64').toString('utf8');
  }
  assert.ok(isDeepStrictEqual(databaseTarget(env), baseline),
    'Ordinary release cannot change the database endpoint or schema. Use a separate maintenance cutover.');
}

function assertGuardDatabaseTarget(json, deployment, baseline) {
  const api = deployment.spec.template.spec.containers.find(container => container.name === 'api');
  assert.ok(api, 'Missing API container in the guard template');
  const env = {};
  for (const source of api.envFrom || []) {
    const keys = databaseKeys.filter(key => key.startsWith(source.prefix || ''));
    if (!keys.length) continue;
    const ref = source.secretRef || source.configMapRef;
    const data = json('get', source.secretRef ? 'secret' : 'configmap', ref.name).data || {};
    for (const key of keys) {
      const sourceKey = key.slice(source.prefix?.length || 0);
      if (Object.hasOwn(data, sourceKey)) {
        env[key] = source.secretRef ? Buffer.from(data[sourceKey], 'base64').toString('utf8') : data[sourceKey];
      }
    }
  }
  for (const { name, value, valueFrom } of api.env || []) {
    if (!databaseKeys.includes(name)) continue;
    assert.ok(!valueFrom, 'Could not verify a dynamic database target in the guard template');
    env[name] = value;
  }
  assert.ok(isDeepStrictEqual(databaseTarget(env), baseline), 'Restarting the API guard would use a different database target');
}

const databaseStateQuery = `
  const {pool} = require('./db');
  (async () => {
    const [[identity]] = await pool.query('SELECT DATABASE() AS schemaName, @@server_uuid AS serverUuid');
    const [rows] = await pool.query('SELECT filename FROM schema_migrations');
    if (rows.some(row => row.filename === ${JSON.stringify(videoPublications015)})) {
      const [[{state}]] = await pool.query(${JSON.stringify(videoPublicationsState)});
      if (state !== 'verified') throw Object.assign(Error('Incompatible video publications schema'), {code: 'VIDEO_PUBLICATIONS_SCHEMA_UNVERIFIED'});
    }
    console.log(JSON.stringify({ ...identity, env: {
      DB_HOST: process.env.DB_HOST, DB_PORT: process.env.DB_PORT, DB_NAME: process.env.DB_NAME
    }, applied: rows.map(row => row.filename) }));
  })().catch(error => { console.error(error.code); process.exitCode = 1; }).finally(() => pool.end());
`;

function apiPodIdentity(pod) {
  assert.ok(pod?.metadata.uid, 'API Pod identity is missing');
  const status = pod.status?.containerStatuses?.find(status => status.name === 'api');
  return [pod.metadata.uid, status?.containerID, status?.imageID];
}

function readDatabaseState(kube, pod) {
  const name = pod.metadata.name;
  const identity = apiPodIdentity(pod);
  const output = kube('exec', 'pod/' + name, '-c', 'api', '--', 'node', '-e', databaseStateQuery);
  const live = JSON.parse(kube('get', 'pod', name, '-o', 'json'));
  assert.ok(isDeepStrictEqual(apiPodIdentity(live), identity), 'API Pod changed identity during database verification: ' + name);
  const row = JSON.parse(output.trim().split('\n').at(-1));
  const target = databaseTarget(row.env);
  assert.ok(row.schemaName === target.database && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.serverUuid),
    'API database identity could not be verified');
  assert.ok(Array.isArray(row.applied), 'API migration ledger could not be verified');
  return { target, serverUuid: row.serverUuid, applied: [...row.applied].sort() };
}

function verifyDatabaseReplicas(kube, pods, baseline) {
  assert.ok(pods.length, 'No API replicas available for the database check');
  let expected = baseline;
  for (const pod of pods) {
    const state = readDatabaseState(kube, pod);
    if (!expected) expected = state;
    assert.ok(isDeepStrictEqual(state, expected), 'API replicas disagree on database identity or migration ledger');
  }
  return expected;
}

const candidateTag = sha => `release-${sha.slice(0,12)}-${Date.now()}-${randomBytes(8).toString('hex')}`;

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

function assertCandidateCapacity(values) {
  for (const [component, claim] of [['api', 'data'], ['web', 'webAssets']]) {
    const { replicaCount, autoscaling, strategy } = values[component];
    assert.ok(Number.isSafeInteger(replicaCount) && replicaCount > 0, 'Invalid candidate replica count: ' + component);
    if (replicaCount > 1 || autoscaling || strategy === 'RollingUpdate') {
      assert.equal(values.persistence?.[claim]?.accessMode, 'ReadWriteMany', 'Candidate requires a shared ReadWriteMany claim: ' + claim);
    }
  }
  if (values.api.autoscaling) {
    const {minReplicas, maxReplicas} = values.api;
    assert.ok(Number.isSafeInteger(minReplicas) && minReplicas > 0 && Number.isSafeInteger(maxReplicas) && maxReplicas >= minReplicas,
      'Invalid candidate API HPA replica bounds');
  }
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

const serviceEndpoints = (json, name) =>
  json('get', 'endpointslice', '-l', 'kubernetes.io/service-name=' + name).items.flatMap(slice => slice.endpoints || []);

function endpointsReady(json, endpoints, exclusive) {
  const services = [...new Set(endpoints.map(([name]) => name))];
  const live = new Map(services.map(name => [name, serviceEndpoints(json, name)]));
  const exclusiveService = exclusive[0]?.[0];
  const exclusiveUids = new Set(exclusive.map(([,pod]) => pod.metadata.uid));
  return endpoints.every(([name, pod]) => live.get(name).some(e =>
    e.conditions?.ready === true && !e.conditions.terminating &&
    e.targetRef?.uid === pod.metadata.uid && e.addresses.includes(pod.status.podIP))) &&
    (!exclusiveService || live.get(exclusiveService).every(e =>
      (e.conditions?.ready === false && e.conditions.serving !== true) || exclusiveUids.has(e.targetRef?.uid)));
}

function scheduleGuardOnNode(spec, nodeName) {
  const terms = spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms || [{}];
  for (const term of terms) {
    term.matchFields = [...(term.matchFields || []), {key:'metadata.name', operator:'In', values:[nodeName]}];
  }
  spec.affinity ??= {};
  spec.affinity.nodeAffinity ??= {};
  spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution = {nodeSelectorTerms:terms};
  delete spec.nodeName;
}

function buildReleaseApi(run, logRun, { apiBase, compatibility, offline = false, sha, tag, onBuilt = () => {} }) {
  const image = 'mamage-api:' + tag;
  const build = (log, dockerfile, target, args = []) => {
    logRun(log, 'sudo', ['docker', 'build', ...args,
      '--label', 'org.opencontainers.image.revision=' + sha, '-f', 'deploy/docker/Dockerfile.api' + dockerfile, '-t', target, '.']);
    onBuilt(target === image ? 'api' : 'api-base');
  };
  assert.ok(!offline || apiBase, 'Offline API build requires a verified local base');
  if (apiBase) {
    build('api-build', '.refresh', image, ['--pull=false',
      ...(offline ? ['--network=none', '--build-arg', 'API_REFRESH_OFFLINE=1'] : []),
      '--build-arg', 'API_IMAGE=' + apiBase]);
    return;
  }
  if (!compatibility) {
    build('api-build', '', image);
    return;
  }
  const base = image + '-base';
  build('api-build', '', base);
  build('api-compatible-build', '.compat', image, ['--build-arg', 'API_IMAGE=' + base]);
  // Only this attempt owns the temporary tag. Keep all candidate and baseline tags.
  run('sudo', ['docker', 'image', 'rm', '--no-prune', base]);
}

// Keep the temporary selector key outside Helm's recorded manifest. Server-side
// apply treats Service selectors as atomic and could drop it or raise a conflict.
const guardedHelmFlags = help => /^\s+--server-side\s/m.test(help) ? ['--server-side=false'] : [];

async function switchRelease({ release, sha, images, guards, kube, json, writePod, waitFor, checkWebHandoff, webAssetsClaim,
  apiAutoscaling, verifyBaselineApi, verifyApiDatabase, verifyPodImage = verifyExactPodImage, upgrade, verify, complete, save }) {
  assertNoTransitionGuards(json, release);
  const components = ['api', 'web'];
  const name = component => releaseName(release) + '-' + component;
  const image = component => images[component].repository + '@' + images[component].digest;
  const ready = pod => !pod.metadata.deletionTimestamp && pod.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True');
  const service = component => json('get', 'service', name(component));
  const selectors = Object.fromEntries(components.map(c => {
    const spec = service(c).spec;
    assert.ok(!spec.publishNotReadyAddresses && spec.selector?.['app.kubernetes.io/instance'] === release &&
      spec.selector['app.kubernetes.io/component'] === c, 'Unexpected Service selector: ' + name(c));
    return [c,spec.selector];
  }));
  save('service-selectors-before.json', selectors);
  const selectorQuery = component => Object.entries(selectors[component]).map(([key,value]) => key + '=' + value).join(',');
  const selectedPods = component => json('get', 'pods', '-l', selectorQuery(component)).items;
  const guardNames = {};
  const guardPods = [];
  const guardBaselines = new Map();
  const checkedNodes = new Set();
  releaseCapacity(json, release);
  for (const component of components) kube('rollout', 'status', 'deployment/' + name(component), '--timeout=300s');
  const capacity = releaseCapacity(json, release);
  for (const component of components) {
    const deployment = json('get', 'deployment', name(component));
    if (component === 'api') verifyBaselineApi?.(deployment);
    const spec = structuredClone(deployment.spec.template.spec);
    const app = spec.containers.find(container => container.name === component);
    assert.ok(app, 'Missing app container: ' + component);
    const baselines = selectedPods(component).filter(pod => ready(pod) && pod.spec.nodeName &&
      pod.metadata.ownerReferences?.some(owner => owner.kind === 'ReplicaSet' && owner.controller) &&
      pod.spec.containers.some(container => container.name === component && container.image === app.image));
    const {replicas, guards: count} = capacity[component];
    assert.ok(baselines.length >= replicas, 'Insufficient healthy baseline pods: ' + component);
    // Exiting guards must never restart into the candidate ConfigMap under an old image.
    spec.restartPolicy = 'Never';
    if (component === 'web') {
      const retain = spec.initContainers?.find(c => c.name === 'retain-hashed-assets');
      const mount = app.volumeMounts?.find(m => m.mountPath === '/var/cache/mamage-assets' && m.readOnly && !m.subPath && !m.subPathExpr);
      assert.ok(mount && retain?.volumeMounts?.some(m => m.name === mount.name && m.mountPath === '/assets' &&
        !m.readOnly && !m.subPath && !m.subPathExpr), 'Web guard needs the shared hashed-assets volume');
      assert.equal(spec.volumes?.find(v => v.name === mount.name)?.persistentVolumeClaim?.claimName,
        webAssetsClaim, 'Web guard and release must use the same hashed-assets claim');
      // Reuse the chart's append-only init. The old Nginx and its original init keep their images and configuration.
      spec.initContainers.push({ ...retain, name: 'retain-candidate-assets', image: image('web'), imagePullPolicy: 'Never' });
    }
    const labels = { ...deployment.spec.template.metadata.labels, ...selectors[component],
      'app.kubernetes.io/instance': 'release-guard', [trafficLabel]:sha };
    delete labels['pod-template-hash'];
    guardNames[component] = [];
    for (let index = 0; index < count; index++) {
      const baseline = baselines[index % baselines.length];
      const nodeName = baseline.spec.nodeName;
      if (!checkedNodes.has(nodeName)) {
        const node = json('get', 'node', nodeName);
        assert.ok(node.status.conditions?.some(c => c.type === 'DiskPressure' && c.status === 'False'),
          'Guard node has disk pressure or unknown disk condition: ' + nodeName);
        checkedNodes.add(nodeName);
      }
      const guard = name(component) + '-release-' + sha.slice(0, 8) + (index ? '-' + (index + 1) : '');
      const podSpec = structuredClone(spec);
      scheduleGuardOnNode(podSpec, nodeName);
      guardNames[component].push(guard);
      guardBaselines.set(guard, baseline);
      guardPods.push({ apiVersion: 'v1', kind: 'Pod', metadata: { name: guard, labels: {...labels} }, spec: podSpec });
    }
  }
  save('guard-capacity.json', capacity);
  const pinned = component => ({...selectors[component], [trafficLabel]:sha});
  // Replacement pods never inherit the admission label. Keep the selector
  // restricted through verification, then restore normal HPA selection.
  const verification = randomBytes(12).toString('hex');
  const verifiedSelector = {...selectors.api, [verifiedApiLabel]:verification};
  const verifiedPods = new Map();
  const isVerified = pod => isDeepStrictEqual(verifiedPods.get(pod.metadata.uid), apiPodIdentity(pod));
  const verifyPods = pods => {
    const pending = pods.filter(pod => !isVerified(pod));
    if (!pending.length) return;
    const identities = pending.map(apiPodIdentity);
    verifyApiDatabase?.(pending);
    for (const identity of identities) verifiedPods.set(identity[0], identity);
  };
  const setApiLabels = (pod, labels) => {
    const index = pod.status.containerStatuses.findIndex(status => status.name === 'api');
    assert.ok(index >= 0, 'Missing status for API Pod ' + pod.metadata.name);
    const statusPath = '/status/containerStatuses/' + index;
    kube('patch', 'pod', pod.metadata.name, '--type=json', '-p', JSON.stringify([
      {op:'test', path:'/metadata/uid', value:pod.metadata.uid},
      {op:'test', path:statusPath + '/imageID', value:pod.status.containerStatuses[index].imageID},
      ...Object.entries(labels).map(([key,value]) => ({op:'add', path:'/metadata/labels/' + key.replaceAll('~','~0').replaceAll('/','~1'), value}))
    ]));
  };
  const setSelector = (component, from, to) => kube('patch', 'service', name(component), '--type=json', '-p', JSON.stringify([
    {op:'test',path:'/spec/selector',value:from}, {op:'replace',path:'/spec/selector',value:to}
  ]));
  const guardEndpoints = (component, allowUnverified = false) => {
    const pods = new Map(json('get', 'pods', '-l', trafficLabel+'='+sha).items.map(pod => [pod.metadata.name, pod]));
    return guardNames[component].map(guard => {
      const pod = pods.get(guard);
      assert.ok(pod && ready(pod) && pod.metadata.uid && pod.status.podIP, 'Transition guard is not ready: ' + guard);
      const baseline = guardBaselines.get(guard);
      const expected = baseline.spec.containers.find(c => c.name === component).image;
      assert.ok(pod.spec.containers.some(c => c.name === component && c.image === expected), 'Guard image changed: ' + guard);
      verifyPodImage(pod, component, expected, baseline);
      if (component === 'web') {
        verifyPodImage(pod, 'retain-candidate-assets', image('web'));
      } else {
        assert.ok(allowUnverified || isVerified(pod), 'API guard changed identity since verification: ' + guard);
      }
      return [name(component), pod];
    });
  };
  const labelGuards = (component, instance, endpoints = guardEndpoints(component)) => {
    if (component !== 'api') {
      kube('label', 'pod', ...guardNames[component], 'app.kubernetes.io/instance=' + instance, '--overwrite');
      return;
    }
    for (const [,pod] of endpoints) setApiLabels(pod, {
      'app.kubernetes.io/instance':instance, [verifiedApiLabel]:verification
    });
  };
  const routeToGuard = async component => {
    const current = service(component).spec.selector;
    const guardOnly = pinned(component);
    const alreadyPinned = isDeepStrictEqual(current, guardOnly);
    if (!alreadyPinned && !(component === 'api' && isDeepStrictEqual(current, verifiedSelector))) {
      assert.deepEqual(current, selectors[component], 'Unexpected Service selector during guard handoff');
    }
    const guards = guardEndpoints(component, true);
    if (component === 'api') verifyPods(guards.map(([,pod]) => pod));
    labelGuards(component, release, guards);
    await waitFor(() => endpointsReady(json, guardEndpoints(component), []), 'Guard endpoint missing: ' + name(component));
    if (!alreadyPinned) setSelector(component, current, guardOnly);
    await waitFor(() => {
      const endpoints = guardEndpoints(component);
      return endpointsReady(json, endpoints, endpoints);
    }, 'Exclusive ready endpoints missing for ' + name(component));
  };
  const removeGuard = guard => {
    kube('delete', 'pod', guard, '--ignore-not-found=true', '--wait=true', '--timeout=120s');
    guards.splice(guards.indexOf(guard), 1);
  };

  let verifyServingApi;
  const promote = async component => {
    assert.deepEqual(service(component).spec.selector, pinned(component), 'Helm changed the guarded Service selector');
    kube('rollout', 'status', 'deployment/' + name(component), '--timeout=300s');
    const deployment = json('get', 'deployment', name(component));
    assert.ok(deployment.spec.template.spec.containers.some(c => c.name === component && c.image === image(component)),
      'Deployment does not target the candidate: ' + component);
    const revision = 'deployment.kubernetes.io/revision';
    const replicaSet = json('get', 'replicasets', '-l', selectorQuery(component)).items.find(rs =>
      rs.metadata.annotations?.[revision] === deployment.metadata.annotations?.[revision] &&
      rs.metadata.ownerReferences?.some(owner => owner.kind === 'Deployment' && owner.controller && owner.uid === deployment.metadata.uid));
    assert.ok(deployment.metadata.annotations?.[revision] && replicaSet?.metadata.uid, 'Candidate ReplicaSet missing: ' + component);
    // An isolated candidate can look idle to HPA. Keep the existing serving floor
    // up to the operator's new ceiling, even if the HPA temporarily scales it down.
    const floor = component === 'api' && apiAutoscaling
      ? Math.max(apiAutoscaling.minReplicas, Math.min(capacity.api.replicas, apiAutoscaling.maxReplicas)) : 1;
    let candidates;
    const candidatePodsReady = () => {
      const desired = json('get', 'deployment', name(component)).spec.replicas;
      candidates = selectedPods(component).filter(pod => !guardNames[component].includes(pod.metadata.name));
      return candidates.length >= Math.max(desired, floor) && candidates.every(pod =>
        ready(pod) && pod.metadata.uid && pod.status.podIP &&
        pod.metadata.ownerReferences?.some(owner => owner.controller && owner.uid === replicaSet.metadata.uid) &&
        pod.spec.containers.some(c => c.name === component && c.image === image(component)));
    };
    const candidateFailure = 'Candidate pods are not all ready or old pods are still present: ' + component;
    const candidateEndpoints = () => candidates.map(pod => [name(component), pod]);
    const admitCandidates = () => {
      if (!candidatePodsReady()) return false;
      for (const pod of candidates) verifyPodImage(pod, component, image(component));
      if (component === 'api') {
        verifyPods(candidates);
        for (const pod of candidates) {
          if (pod.metadata.labels[verifiedApiLabel] !== verification) setApiLabels(pod, {[verifiedApiLabel]:verification});
        }
        // Observe the current Deployment and Pods again after potentially slow probes.
        if (!candidatePodsReady()) return false;
        for (const pod of candidates) verifyPodImage(pod, component, image(component));
        return candidates.every(pod => pod.metadata.labels[verifiedApiLabel] === verification && isVerified(pod));
      }
      return true;
    };
    await waitFor(admitCandidates, candidateFailure);
    // Keep serving the old guards until all admitted candidates have endpoints.
    guardEndpoints(component);
    setSelector(component, pinned(component), component === 'api' ? verifiedSelector : selectors[component]);
    await waitFor(() => admitCandidates() && endpointsReady(json, [...guardEndpoints(component), ...candidateEndpoints()], []),
      'Candidate endpoint missing during handoff: ' + name(component));
    labelGuards(component, 'release-guard');
    const verifyServing = () => waitFor(() => admitCandidates() && endpointsReady(json, candidateEndpoints(), candidateEndpoints()),
      'Candidate endpoint did not become exclusive: ' + name(component));
    await verifyServing();
    if (component === 'api') verifyServingApi = async () => {
      assert.deepEqual(service('api').spec.selector, verifiedSelector, 'Verified API Service selector changed during handoff');
      await verifyServing();
    };
  };

  let routingStarted = false;
  try {
    for (const pod of guardPods) writePod(pod, true);
    for (const pod of guardPods) {
      writePod(pod, false);
      guards.push(pod.metadata.name);
    }
    kube('wait', '--for=condition=Ready', ...guards.map(guard => 'pod/' + guard), '--timeout=300s');
    verifyPods(guardEndpoints('api', true).map(([,pod]) => pod));
    const currentCapacity = releaseCapacity(json, release);
    for (const component of components) {
      assert.ok(currentCapacity[component].guards <= guardNames[component].length, 'Guard capacity changed before handoff: ' + component);
    }
    routingStarted = true;
    for (const component of components) await routeToGuard(component);
    for (const component of components) {
      for (const rollbackComponent of components) guardEndpoints(rollbackComponent);
      if (component === 'web') {
        await verifyServingApi();
        for (const guard of guardNames.web) checkWebHandoff(guard);
      }
      upgrade(component);
      // The first chart render can also change the Web Deployment.
      if (component === 'api') assert.deepEqual(service('web').spec.selector, pinned('web'), 'Helm changed the guarded Web selector');
      await promote(component);
    }
    await verifyServingApi();
    await verify();
    await verifyServingApi();
    setSelector('api', verifiedSelector, selectors.api);
    await complete?.();
  } catch (error) {
    const recovery = [];
    if (routingStarted) {
      for (const component of [...components].reverse()) {
        try { await routeToGuard(component); recovery.push({ component, serving: guardNames[component] }); }
        catch (failure) { recovery.push({ component, error: failure.message }); }
      }
    } else {
      for (const guard of [...guards]) {
        try { removeGuard(guard); } catch (failure) { recovery.push({ guard, error: failure.message }); }
      }
    }
    save('traffic-recovery.json', recovery);
    throw error;
  }
  const cleanup = [];
  for (const guard of [...guards]) {
    try { removeGuard(guard); } catch (error) { cleanup.push({ guard, error: error.message }); }
  }
  if (cleanup.length) {
    console.warn('Verified release is serving; detached guard cleanup failed: ' + cleanup.map(item => item.guard).join(', '));
    try { save('guard-cleanup-warning.json', cleanup); }
    catch (error) { console.warn('Could not write guard cleanup warning: ' + error.message); }
  }
}

function stagedSourceParent({ root, home, sha, stageId, allowMissingSource = false }) {
  assert.ok(/^[a-f0-9]{40}-\d{13}-[a-f0-9]{16}$/.test(stageId) && stageId.startsWith(sha+'-'), 'Invalid source stage ID');
  const releases = path.join(home, 'mamage-releases');
  const parent = path.join(releases, stageId);
  assert.equal(root, path.join(parent, 'source'), 'Source stage path does not match this release');
  for (const dir of [releases, parent, root]) {
    const stat = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (!stat && dir === root && allowMissingSource) continue;
    assert.ok(stat?.isDirectory() && stat.uid === process.getuid() && fs.realpathSync(dir) === dir, 'Unsafe source stage directory');
  }
  const marker = path.join(parent, '.source-stage');
  const stat = fs.lstatSync(marker);
  assert.ok(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1, 'Unsafe source stage marker');
  assert.equal(fs.readFileSync(marker, 'utf8'), stageId, 'Source stage marker does not match this release');
  return parent;
}

function cleanStagedSource({ root, home, sha, stageId, archive, guards, retentionHealthy }) {
  if (!stageId || guards.length || !retentionHealthy) return false;
  stagedSourceParent({ root, home, sha, stageId, allowMissingSource:true });
  assert.ok(!fs.existsSync(path.join(archive, 'attention.json')), 'Release requires investigation');
  const receipt = JSON.parse(fs.readFileSync(path.join(archive, 'receipt.json'), 'utf8'));
  assert.ok(receipt.dataVerified === true && receipt.sha === sha && receipt.stageId === stageId && receipt.archive === archive,
    'Successful receipt does not match this source stage');
  const current = JSON.parse(fs.readFileSync(path.join(home, 'mamage-deploy/current-kubernetes-release.json'), 'utf8'));
  assert.deepEqual(current, receipt, 'Source stage has no matching published release pointer');
  if (!fs.lstatSync(root, {throwIfNoEntry:false})) return false;
  fs.rmSync(root, {recursive:true});
  return true;
}

async function main(sha = process.argv[2], options = JSON.parse(process.argv[3])) {
  if (!/^[a-f0-9]{40}$/.test(sha) || ![options.namespace, options.release].every(s => /^[a-z][a-z0-9-]{0,45}$/.test(s))) throw Error('Invalid release');
  assert.ok(Number.isSafeInteger(options.runId) && options.runId > 0 && /^[a-f0-9]{64}$/.test(options.webSHA256),
    'A verified CI build is required');
  assertSchoolBases(options);
  const offline = isSchoolTarget(options);
  if (offline) assert.match(options.base, /^sha256:[a-f0-9]{64}$/, 'School API base must be the preflight Docker config ID');
  const root = path.resolve(__dirname, '..'), home = os.homedir();
  const stageId = options.stageId;
  releaseDirectories(home);
  const valuesDirectory = stageId === undefined ? root : stagedSourceParent({ root, home, sha, stageId });
  let archive = path.join(home, 'mamage-deploy/releases', sha + '-' + Date.now());
  const lock = path.join(home, 'mamage-deploy/kubernetes-release.lock');
  fs.mkdirSync(path.dirname(archive), { recursive: true, mode: 0o700 });
  const lockFd = fs.openSync(lock, 'wx', 0o600);
  const save = (name, data) => fs.writeFileSync(path.join(archive, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2), { mode: 0o600 });
  const run = (file, args, opts = {}) => cp.execFileSync(file, args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2, ...opts });
  const kube = (...args) => run('sudo', ['k3s', 'kubectl', '-n', options.namespace, ...args]);
  const json = (...args) => JSON.parse(kube(...args, '-o', 'json'));
  const helm = (...args) => run('sudo', ['env', 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml', 'helm', ...args]);
  const apiName = releaseName(options.release) + '-api';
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
  const waitFor = async (condition, failure) => {
    for (let attempt = 0; attempt < 90; attempt++) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Error(failure);
  };
  let archiveCreated = false;
  try {
    if (stageId) archive = claimUploadStage(home, stageId, root);
    else fs.mkdirSync(archive, { mode: 0o700 });
    archiveCreated = true;
    fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, sha, archive }));
    assertNoTransitionGuards(json, options.release);
    const requirements = workerRequirements();
    const verifyPodImage = createPodImageVerifier(
      digest => run('sudo', ['k3s','ctr','content','get',digest]),
      nodeName => json('get','node',nodeName)
    );
    const verifyBaselineCompatibility = deployment => assertCompatibleApiWorkers({
      json,kube,release:options.release,deployment,requirements,verifyPodImage
    });
    if (requirements.length) {
      assert.deepEqual(incompatibleWorkerMigrations(path.join(root,'apps/server'), requirements), [],
        'Candidate is missing a required API write contract');
      verifyBaselineCompatibility(json('get', 'deployment', apiName));
    }
    const capacity = releaseCapacity(json, options.release);
    const helmFlags = guardedHelmFlags(helm('upgrade', '--help'));
    const beforeValues = JSON.parse(helm('get', 'values', options.release, '-n', options.namespace, '--all', '-o', 'json'));
    const override = options.values ? JSON.parse(fs.readFileSync(path.join(valuesDirectory, 'release-values.private.json'), 'utf8')) : {};
    const next = merge(beforeValues, override);
    assertCandidateCapacity(next);
    const apiLabels = 'app.kubernetes.io/instance=' + options.release + ',app.kubernetes.io/component=api';
    const baselinePods = () => json('get', 'pods', '-l', apiLabels).items;
    const database = verifyDatabaseReplicas(kube, baselinePods());
    assertGuardDatabaseTarget(json, json('get', 'deployment', apiName), database.target);
    assertReleaseMigrations(database.applied);
    const verifyCandidateTarget = () => assertDatabaseTarget(next, json('get', 'secret', next.existingSecret), database.target);
    verifyCandidateTarget();
    const verifyBaselineApi = deployment => {
      verifyBaselineCompatibility(deployment);
      verifyDatabaseReplicas(kube, baselinePods(), database);
      assertGuardDatabaseTarget(json, deployment, database.target);
      verifyCandidateTarget();
    };
    next.config = { ...next.config, MAMAGE_RELEASE_SHA: sha };
    const dockerRoot = run('sudo', ['docker', 'info', '--format', '{{.DockerRootDir}}']).trim();
    const storage = (...args) => run('sudo', ['-n', ...args]);
    const imagePaths = imageStorage(storage);
    assert.ok(path.isAbsolute(dockerRoot), 'Cannot identify Docker storage directory');
    const webName = releaseName(options.release) + '-web';
    const assetDirectory = path.join(root, 'release-web');
    const webGuards = Math.max(capacity.web.guards, next.web.replicaCount);
    checkWebAssets(kube, webName, assetDirectory, webGuards);
    const { version: helmRevision } = JSON.parse(helm('status', options.release, '-n', options.namespace, '-o', 'json'));
    assert.ok(Number.isSafeInteger(helmRevision) && helmRevision > 0, 'Cannot identify baseline Helm revision');
    save('helm-revision-before.json', { revision: helmRevision });
    save('values-before.private.json', beforeValues);
    const secret = json('get', 'secret', beforeValues.existingSecret);
    save('runtime-secret-before.private.json', secret);
    const db = database.target.database;
    const tag = candidateTag(sha);
    save('candidate-tag.json', {tag});
    save('build-attempt.json', {sha, tag, phase:'build'});
    // Measure and tag the same immutable base even if a local reference moves.
    const resolveBaseId = reference => resolveBuildBase(storage, reference);
    const budget = planBuildBudget(storage, {
      dockerRoot, storage:imagePaths, archive, sources:{api:path.join(root,'apps/server'), web:assetDirectory},
      apiBase:resolveBaseId(options.base), webBase:resolveBaseId(options.webBase), compatibility:options.compatibility,
      snapshotBytes:snapshotReservation(node), attempts:failedAttempts(path.join(home,'mamage-deploy'), sha),
    });
    save('build-budget.json', budget);
    assertBuildBudget(budget);
    const onBuilt = kind => save('build-output-' + kind + '.json', buildOutput(storage, kind, sha, tag));
    const localBase = (id, component) => {
      if (!id) return null;
      const alias = `mamage-${component}:verified-base-${id.slice(7)}`;
      run('sudo', ['docker', 'tag', id, alias]);
      if (offline) assert.equal(resolveBaseId(alias), id, 'Offline build base changed before use');
      return alias;
    };
    const apiBase = localBase(budget.apiBaseId, 'api');
    const webBase = localBase(budget.webBaseId, 'web');
    console.log('Building API and checking the actual native runtime');
    buildReleaseApi(run, logRun, { apiBase, compatibility: options.compatibility, offline, sha, tag, onBuilt });
    for (const script of ['verify_container_runtime.js', 'test_compatible_image_runtime.js']) {
      logRun('api-native-' + script, 'sudo', ['docker', 'run', '--rm', '--network=none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL',
        '-e', 'EXPECT_LEGACY_CPU=' + (options.compatibility ? '1' : '0'), 'mamage-api:' + tag, 'node', 'scripts/' + script]);
    }
    // The complete API and browser suites ran in CI. Check native binaries here on the actual CPU.
    logRun('api-migrations', 'sudo', ['docker', 'run', '--rm', '--network=none', 'mamage-api:' + tag, 'node', 'scripts/test_migration_files.js']);
    console.log('Packaging the browser-tested web artifact from CI run ' + options.runId);
    logRun('web-build', 'sudo', ['docker', 'build', '--pull=false',
      ...(offline ? ['--network=none'] : []),
      ...(webBase ? ['--build-arg', 'NGINX_IMAGE=' + webBase] : []), '--label', 'org.opencontainers.image.revision=' + sha,
      '-f', 'deploy/docker/Dockerfile.web.release', '-t', 'mamage-web:' + tag, '.']);
    onBuilt('web');
    logRun('web-check', 'sudo', ['docker', 'run', '--rm', '--network=none', '--read-only', '--tmpfs', '/tmp', '--add-host', 'mamage-api:127.0.0.1', 'mamage-web:' + tag, 'nginx', '-t']);
    // Compare the complete served tree, including extra files inherited from a base.
    const listFiles = ['find', '.', '-type', 'f', '-exec', 'sha256sum', '{}', '+'];
    const manifest = output => output.trim().split('\n').sort().join('\n');
    const artifactFiles = manifest(run(listFiles[0], listFiles.slice(1), {cwd:path.join(root,'release-web')}));
    const imageFiles = manifest(run('sudo', ['docker', 'run', '--rm', '--network=none', '--read-only',
      '-w', '/usr/share/nginx/html', '--entrypoint', listFiles[0], 'mamage-web:' + tag, ...listFiles.slice(1)]));
    assert.equal(imageFiles, artifactFiles, 'Web image file list or content differs from CI');
    checkImageImport(storage, imagePaths, archive, tag, snapshotReservation(node));
    recordImportStart(archive, sha, tag);
    const images = {};
    for (const component of ['api', 'web']) {
      console.log('Importing verified ' + component + ' image');
      images[component] = importReleaseImage((...args) => run('sudo', args), logRun, component, tag);
    }
    save('images.json', images);
    const before = snapshot(); save('protected-before.json', before);
    const databasePod = json('get', 'pods').items.find(p => p.spec.containers.some(c => /mamage-mysql/.test(c.image)) && p.status.phase === 'Running');
    if (!databasePod) throw Error('Database pod not found');
    const backupServerUuid = kube('exec', databasePod.metadata.name, '--', 'sh', '-ec',
      'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; mysql -uroot --batch --skip-column-names -e "SELECT @@server_uuid"').trim();
    assert.equal(backupServerUuid, database.serverUuid, 'Backup pod does not serve the database verified by the API');
    assertStorageBudget(storageBudget(storage, [{directory:archive, amount:snapshotReservation(node), label:'release archive before database dump'}]));
    console.log('Backing up the live database before switch');
    const dumpFd = fs.openSync(path.join(archive, 'database-before.sql.gz'), 'w', 0o600);
    try {
      run('sudo', ['k3s', 'kubectl', '-n', options.namespace, 'exec', databasePod.metadata.name, '--',
        'bash', '-o', 'pipefail', '-ec', `export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; mysqldump -uroot --single-transaction --quick --no-tablespaces --set-gtid-purged=OFF --hex-blob ${db} | gzip -1`], { stdio: ['ignore', dumpFd, 'inherit'], timeout: 300000 });
    } finally { fs.closeSync(dumpFd); }
    run('gzip', ['-t', path.join(archive, 'database-before.sql.gz')]);
    checkWebAssets(kube, webName, assetDirectory, Math.max(releaseCapacity(json, options.release).web.guards, webGuards));
    const index = fs.readFileSync(path.join(assetDirectory,'index.html'));
    await switchRelease({
      release: options.release, sha, images, guards, kube, json, waitFor, save,
      apiAutoscaling: next.api.autoscaling ? next.api : null,
      verifyBaselineApi, verifyPodImage, verifyApiDatabase: pods => verifyDatabaseReplicas(kube, pods, database),
      webAssetsClaim: next.persistence.webAssets.existingClaim || releaseName(options.release) + '-webassets',
      checkWebHandoff: guard => verifyWebHandoff(kube, guard, artifactFiles),
      writePod: (pod, dryRun) => run('sudo', ['k3s', 'kubectl', '-n', options.namespace, 'create', '-f', '-',
        ...(dryRun ? ['--dry-run=server'] : [])], { input: JSON.stringify(pod) }),
      upgrade: stage => {
        console.log('Releasing ' + stage + ' with baseline guards available');
        const values = releaseStageValues(stage, next, beforeValues, images);
        save('values-' + stage + '.private.json', values);
        logRun(stage + '-helm', 'sudo', ['env', 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml', 'helm', 'upgrade', ...helmFlags, options.release,
          path.join(root, 'deploy/helm/mamage'), '-n', options.namespace, '-f', path.join(archive, 'values-' + stage + '.private.json'), '--wait', '--timeout=300s'], 360000);
      },
      verify: () => {
        assertProtectedSnapshot(before, snapshot());
        assert.equal(json('get', 'pod', databasePod.metadata.name).metadata.uid, databasePod.metadata.uid, 'Database pod unexpectedly changed');
        run('curl', ['--fail', '--silent', '--max-time', '15', next.publicURL + '/api/health/ready']);
        const liveIndex = run('curl', ['--fail', '--silent', '--max-time', '15', next.publicURL + '/'], {encoding:null});
        assert.ok(liveIndex.equals(index),'Web build differs from the tested artifact');
      },
      complete: () => {
        const receipt = { sha, images, archive, at: new Date().toISOString(), dataVerified: true,
          ciRun:options.runId, webSHA256:options.webSHA256, ...(stageId ? {stageId} : {}) };
        if (offline && stageId) {
          const { schoolEvidence } = require('./release-current.cjs');
          Object.assign(receipt, schoolEvidence({kube, helm, sha, helmRevision, budget, publicURL:next.publicURL,
            secretName:next.existingSecret, indexSHA256:createHash('sha256').update(index).digest('hex'), values:options.values}));
        }
        save('receipt.json', receipt);
        const pointer = path.join(home,'mamage-deploy/current-kubernetes-release.json');
        const pending = pointer+'.'+process.pid;
        fs.writeFileSync(pending, JSON.stringify(receipt,null,2), {mode:0o600,flag:'wx'});
        fs.renameSync(pending,pointer);
      },
    });
    console.log(JSON.stringify({ deployed: sha, dataVerified: true, archive }));
    // Keep the exclusive lock through retirement. A maintenance error does not invalidate a live release.
    let retentionHealthy = true;
    if (options.host==='ubuntu@10.1.131.37' && options.namespace==='mamage' && options.release==='school') {
      try {
        const report = require('./release-retention.cjs').maintain(options,true);
        save('retention.json',report);
        console.log('Retired '+report.snapshots+' snapshot(s), '+(report.removedTags || 0)+' old image tag(s)');
      } catch (error) {
        retentionHealthy = false;
        console.warn('Release healthy; retention stopped. Inspect inventory with npm run release:plan.');
        save('retention-warning.json',{error:error.name,reason:error.message.split('\n')[0].slice(0,140)});
      }
    }
    // Nothing after this point uses the extracted checkout or Web tree.
    try {
      if (cleanStagedSource({ root, home, sha, stageId, archive, guards, retentionHealthy })) {
        console.log('Removed this release source and Web staging: ' + stageId);
      }
    } catch (error) {
      console.warn('Release healthy; source stage cleanup did not complete: ' + error.message.split('\n')[0]);
      try { save('source-cleanup-warning.json', { stageId, error: error.message.split('\n')[0] }); }
      catch { /* The warning is already in the release output. */ }
    }
  } catch (error) {
    if (!archiveCreated) throw error;
    save('attention.json', { error: error.message, guards, action: 'Review traffic-recovery.json, Service selectors and EndpointSlices. Keep healthy guards until the reviewed Helm revision or a forward repair is serving. Keep the database unchanged and verify the migration write contracts before any code rollback.' });
    throw Error('Release stopped; inspect private logs in ' + archive + ': ' + error.message);
  } finally { fs.closeSync(lockFd); fs.unlinkSync(lock); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {
  main, merge, assertReleaseMigrations, importReleaseImage, switchRelease, releaseStageValues, verifyWebHandoff, endpointsReady,
  buildReleaseApi, guardedHelmFlags, assertCandidateCapacity, cleanStagedSource, candidateTag,
  workerRequirements, incompatibleWorkerMigrations, assertCompatibleApiWorkers,
  assertDatabaseTarget, assertGuardDatabaseTarget, readDatabaseState, verifyDatabaseReplicas, assertReleaseSourceCompatibility,
  assertProtectedSnapshot
};
