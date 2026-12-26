const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { quote, targetOptions } = require('./deploy-kubernetes.cjs');
const {
  main, merge, assertReleaseMigrations, importReleaseImage, switchRelease, releaseStageValues, verifyWebHandoff, endpointsReady, buildReleaseApi
} = require('./deploy-kubernetes-remote.cjs');
test('deployment uses the school cluster, validates targets and only accepts immutable native bases', () => {
  assert.equal(targetOptions({}).host, 'ubuntu@10.1.131.37');
  for (const env of [{ MAMAGE_DEPLOY_HOST: 'host;exit' }, { MAMAGE_NAMESPACE: '../db' }, { MAMAGE_COMPAT_BASE_IMAGE: 'api:latest' }]) {
    assert.throws(() => targetOptions(env));
  }
  assert.equal(targetOptions({ MAMAGE_COMPAT_BASE_IMAGE: 'sha256:' + 'a'.repeat(64) }).base, 'sha256:' + 'a'.repeat(64));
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
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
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

function rolloutFixture() {
  const images = { api: {repository:'mamage-api', digest:'api-new'}, web: {repository:'mamage-web', digest:'web-new'} };
  const specs = Object.fromEntries(['api', 'web'].map(c => [c, { nodeName:'fixture-node', containers:[{name:c,image:'mamage-'+c+':old'}] }]));
  specs.web.containers[0].volumeMounts = [
    {name:'config',mountPath:'/etc/nginx/conf.d/default.conf',subPath:'nginx.conf',readOnly:true},
    {name:'assets',mountPath:'/var/cache/mamage-assets',readOnly:true}
  ];
  specs.web.volumes = [
    {name:'config',configMap:{name:'old-web-config'}},
    {name:'assets',persistentVolumeClaim:{claimName:'web-assets'}}
  ];
  specs.web.initContainers = [{name:'retain-hashed-assets',image:'mamage-web:old',volumeMounts:[{name:'assets',mountPath:'/assets'}]}];
  const pods = new Map(), endpoints = new Set(), events = [];
  const controls = { failEndpoint:null, failUpgrade:null, staleApi:false, failHandoff:false };
  const ready = [{type:'Ready',status:'True'}];
  const options = {
    release:'school', sha:'a'.repeat(40), images, guards:[], webAssetsClaim:'web-assets',
    json(_get, kind, value, selector) {
      if (kind === 'pod') return pods.get(value);
      if (kind === 'endpointslice' || (kind === 'pods' && !value)) return {items:[]};
      const component = (selector || value).split(/[-=]/).at(-1);
      if (kind === 'deployment') return {spec:{template:{metadata:{labels:{}},spec:specs[component]}}};
      assert.equal(kind,'pods');
      return {items:[...pods.values(), {
        metadata:{name:component+'-managed',ownerReferences:[{kind:'ReplicaSet',controller:true}]},
        spec:specs[component], status:{conditions:ready}
      }]};
    },
    createPod(pod) {
      pods.set(pod.metadata.name, pod);
      events.push('create:'+pod.metadata.name);
    },
    kube(action, ...args) {
      if (action === 'wait') pods.get(args[1].slice(4)).status = {conditions:ready};
      if (action === 'label') endpoints.add(args[1]);
      if (action === 'delete') events.push('delete:'+args[1]);
    },
    async waitEndpoints(batch, exclusive) {
      for (const [, pod] of batch) {
        if (pods.has(pod.metadata.name)) assert.ok(endpoints.has(pod.metadata.name), 'Guard is not selected');
        if (pod.metadata.name === controls.failEndpoint) throw Error('Endpoint missing');
        events.push('endpoint:'+pod.metadata.name);
      }
      if (exclusive) {
        assert.deepEqual(exclusive.map(([service, pod]) => [service, pod.metadata.name]), [
          ['school-mamage-api',apiGuard], ['school-mamage-api','api-managed']
        ]);
        if (controls.staleApi) throw Error('Old API endpoint remains');
        events.push('api-only-candidate');
      }
    },
    checkWebHandoff(guard) {
      assert.equal(guard, webGuard);
      if (controls.failHandoff) throw Error('Web handoff failed');
      events.push('web-handoff');
    },
    upgrade(stage) {
      events.push('helm:'+stage);
      const {spec} = pods.get(webGuard);
      assert.equal(spec.containers[0].image, 'mamage-web:old');
      assert.equal(spec.volumes[0].configMap.name, 'old-web-config');
      assert.equal(spec.containers[0].volumeMounts[0].subPath, 'nginx.conf');
      assert.deepEqual(spec.initContainers.map(c => [c.name, c.image, c.volumeMounts[0].name]), [
        ['retain-hashed-assets','mamage-web:old','assets'],
        ['retain-candidate-assets','mamage-web@web-new','assets']
      ]);
      if (stage === controls.failUpgrade) throw Error('Helm failed');
      // The first chart render also changes Web's pod template.
      specs.web = {...specs.web, nginxChecksum:'new'};
      specs[stage].containers[0].image = images[stage].repository + '@' + images[stage].digest;
    }
  };
  return {options, controls, events};
}

const apiGuard = 'school-mamage-api-release-aaaaaaaa';
const webGuard = 'school-mamage-web-release-aaaaaaaa';
test('release preflight blocks a previous guard already labeled for traffic before any build or switch', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-preflight-'));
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
  await assert.rejects(main('a'.repeat(40), {namespace:'fixture',release:'school',runId:1,webSHA256:'0'.repeat(64)}),
    /Unresolved transition guards: school-mamage-web-release-bbbbbbbb/);
  assert.equal(execute.mock.callCount(), 1);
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

test('full, full-compatible, and refresh API builds all stamp the current OCI revision', () => {
  const sha = 'a'.repeat(40), tag = 'release-' + sha.slice(0,12), image = 'mamage-api:' + tag;
  for (const [options, expected, retag] of [
    [{}, [['api-build','',image+'-base']], true],
    [{compatibility:true}, [['api-build','',image+'-base'],['api-compatible-build','.compat',image]], false],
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
    assert.deepEqual(tags, retag ? [['sudo','docker','tag',image+'-base',image]] : []);
  }
});

test('both guards serve traffic before the first chart render and stay through both replacement endpoint checks', async () => {
  const {options, events} = rolloutFixture();
  await switchRelease(options);
  assert.deepEqual(events, [
    'create:'+apiGuard, 'create:'+webGuard, 'endpoint:'+apiGuard, 'endpoint:'+webGuard,
    'helm:api', 'endpoint:'+apiGuard, 'endpoint:'+webGuard, 'endpoint:api-managed', 'api-only-candidate', 'web-handoff',
    'helm:web', 'endpoint:api-managed', 'endpoint:web-managed', 'delete:'+apiGuard, 'delete:'+webGuard
  ]);
  assert.deepEqual(options.guards, []);
});

test('a missing Web guard prevents Helm, and a stale API or unsafe asset handoff blocks Web with both guards online', async () => {
  for (const [fail, value, stages] of [
    ['failEndpoint',webGuard,[]], ['failUpgrade','api',['helm:api']],
    ['staleApi',true,['helm:api']], ['failHandoff',true,['helm:api']],
    ['failEndpoint','web-managed',['helm:api','helm:web']]
  ]) {
    const {options, controls, events} = rolloutFixture();
    controls[fail] = value;
    await assert.rejects(switchRelease(options), /Endpoint missing|Helm failed|Old API endpoint remains|Web handoff failed/);
    assert.deepEqual(events.filter(e => /^(helm|delete):/.test(e)), stages);
    assert.deepEqual(options.guards, [apiGuard, webGuard]);
  }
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
    return execFileSync('sh',['-ec',script,...args.slice(8)], {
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
