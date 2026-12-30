const assert = require('node:assert/strict');
const fs = require('node:fs');
const { releaseDirectories } = require('./release-attempts.cjs');
const { webEvidence, verifyPublicWeb } = require('./release-web.cjs');

// Shared by the final Helm handoff and the read-only check. Only record versions,
// never Helm values, Secret data or the contents of either ConfigMap.
function schoolConfiguration(kube, helm, sha, secretName, helmRevision) {
  const status = JSON.parse(helm('status','school','-n','mamage','-o','json'));
  assert.ok(status.name === 'school' && status.namespace === 'mamage' && status.info?.status === 'deployed' &&
    status.version === helmRevision, 'Unexpected deployed Helm revision');
  const config = JSON.parse(kube('get','configmap','school-mamage-config','-o','json'));
  assert.equal(config.data.MAMAGE_RELEASE_SHA,sha,'Unexpected API config revision');
  const web = JSON.parse(kube('get','configmap','school-mamage-web','-o','json'));
  assert.match(secretName,/^[a-z0-9][a-z0-9.-]*$/);
  const runtime = kube('get','secret',secretName,'-o','jsonpath={.metadata.resourceVersion}').trim();
  const versions = {api:config.metadata.resourceVersion, web:web.metadata.resourceVersion, runtime};
  for (const version of Object.values(versions)) assert.match(version,/^\S+$/,'Missing configuration version');
  return versions;
}

function schoolEvidence({kube, helm, sha, helmRevision, budget, publicURL, secretName, indexSHA256, values,
  images, guards, webAssetsClaim, verifyPodImage}) {
  // The guarded switch always installs the API first, then the Web revision.
  const revision = helmRevision + 2;
  const configVersions = schoolConfiguration(kube,helm,sha,secretName,revision);
  // Both selectors have been restored. A failure here still permits recovery via the detached guards.
  verifySchoolWorkloads({sha,images,publicURL,secretName},{kube,verifyPodImage,guards,webAssetsClaim});
  return {receiptVersion:1, profile:'school', privateValues:Boolean(values), helmRevision:revision,
    configVersions, publicURL, secretName, indexSHA256, apiBaseId:budget.apiBaseId, webBaseId:budget.webBaseId};
}

function verifyServing(receipt, webEntries) {
  const { execFileSync } = require('node:child_process');
  const run = (file,args,encoding='utf8') => execFileSync(file,args,
    {encoding,stdio:'pipe',maxBuffer:32*1024**2,timeout:15000});
  const sudo = (...args) => run('sudo',['-n',...args]);
  const kube = (...args) => sudo('k3s','kubectl','-n','mamage',...args);
  const helm = (...args) => sudo('env','KUBECONFIG=/etc/rancher/k3s/k3s.yaml','helm',...args);
  const verifyPodImage = createPodImageVerifier(
    digest => sudo('k3s','ctr','content','get',digest), node => JSON.parse(kube('get','node',node,'-o','json')));
  const slices = verifySchoolWorkloads(receipt,{kube,helm,verifyPodImage});
  verifyPublicWeb(receipt.publicURL,{indexSHA256:receipt.indexSHA256,webEntries});
  const versions = schoolConfiguration(kube,helm,receipt.sha,receipt.secretName,receipt.helmRevision);
  assert.deepEqual(versions,receipt.configVersions,'Release configuration changed');
  // Recheck the exact slices validated before HTTP, without fetching full workloads a second time.
  const latest = kube('get','endpointslice','-l','kubernetes.io/service-name in (school-mamage-api,school-mamage-web)',
    '-o','jsonpath={range .items[*]}{.metadata.uid}{" "}{.metadata.resourceVersion}{"\\n"}{end}');
  assert.ok(latest.trim().split('\n').sort().join('\n') === slices.sort().join('\n'),
    'API/Web EndpointSlices changed during verification');
}

function verifySchoolWorkloads(receipt,{kube,helm,verifyPodImage,guards=[],webAssetsClaim}) {
  const { isIP } = require('node:net');
  const familyOf = ip => 'IPv'+isIP(ip);
  const json = (...args) => JSON.parse(kube(...args,'-o','json'));
  const pods = json('get','pods').items;
  for (const {metadata:{name,labels}} of pods) {
    if (!/^school-mamage-(api|web)-release-/.test(name)) continue;
    assert.ok(guards.includes(name) && labels?.['app.kubernetes.io/instance'] === 'release-guard' &&
      labels['mamage.io/release-guard'] === receipt.sha, 'Release guard present');
  }
  const ownedBy = (object,kind,uid) => uid && object.metadata.ownerReferences?.some(owner =>
    owner.controller && owner.kind === kind && owner.uid === uid);
  // Keep values local to this probe. Neither command errors nor JSON errors may echo them.
  if (webAssetsClaim === undefined) {
    try {
      const {existingClaim} = JSON.parse(helm('get','values','school','-n','mamage',
        '--revision',String(receipt.helmRevision),'--all','-o','json')).persistence.webAssets;
      assert.ok(typeof existingClaim === 'string');
      webAssetsClaim = existingClaim || 'school-mamage-webassets';
    } catch { throw Error('Cannot verify Web asset claim'); }
  }

  const slices = [];
  for (const component of ['api','web']) {
    const name = 'school-mamage-'+component;
    const selector = {'app.kubernetes.io/instance':'school','app.kubernetes.io/component':component};
    const labels = Object.entries(selector);
    const service = json('get','service',name).spec;
    assert.deepEqual(service.selector,selector,'Unexpected Service selector: '+name);
    const port = service.ports[0];
    assert.ok(!service.publishNotReadyAddresses && service.ports.length === 1 && (port.protocol || 'TCP') === 'TCP' &&
      port.name === 'http' && port.targetPort === 'http' && port.port === (component === 'api' ? 8080 : 80),
      'Unexpected Service routing: '+name);
    const deployment = json('get','deployment',name);
    const {metadata,spec,status} = deployment;
    assert.deepEqual(spec.selector,{matchLabels:selector});
    assert.ok(!metadata.deletionTimestamp && !spec.paused && !status.unavailableReplicas && metadata.generation > 0 &&
      status.observedGeneration === metadata.generation && Number.isSafeInteger(spec.replicas) && spec.replicas > 0 &&
      ['replicas','updatedReplicas','availableReplicas','readyReplicas'].every(key => status[key] === spec.replicas),
      'Deployment not settled: '+name);
    const revision = 'deployment.kubernetes.io/revision';
    const sets = json('get','replicasets','-l',labels.map(pair => pair.join('=')).join(',')).items.filter(rs =>
      ownedBy(rs,'Deployment',metadata.uid) && rs.metadata.annotations?.[revision] === metadata.annotations?.[revision]);
    assert.ok(metadata.annotations?.[revision] && sets.length === 1 && !sets[0].metadata.deletionTimestamp,
      'Missing current ReplicaSet: '+name);

    const {repository,digest} = receipt.images[component];
    const image = repository+'@'+digest;
    const verifyContainer = (spec,pod) => {
      const app = spec.containers.find(c => c.name === component);
      assert.ok(app?.image === image && app.imagePullPolicy === 'Never','Unexpected image: '+name);
      if (component === 'web') {
        const init = spec.initContainers.find(c => c.name === 'retain-hashed-assets');
        assert.ok(init?.image === image && init.imagePullPolicy === 'Never','Unexpected Web asset image');
        const mounted = (container,path,readOnly,subPath='') => {
          const m = container.volumeMounts?.find(m => m.mountPath === path);
          if (m && Boolean(m.readOnly) === readOnly && (m.subPath || '') === subPath && !m.subPathExpr) {
            return spec.volumes?.find(v => v.name === m.name);
          }
        };
        const config = mounted(app,'/etc/nginx/conf.d/default.conf',true,'nginx.conf')?.configMap;
        assert.ok(config?.name === name && !config.items?.length,'Unexpected Web config mount');
        const assets = mounted(app,'/var/cache/mamage-assets',true);
        assert.ok(assets && assets === mounted(init,'/assets',false) &&
          assets.persistentVolumeClaim?.claimName === webAssetsClaim && !assets.persistentVolumeClaim.readOnly,
          'Unexpected Web assets mount');
        if (pod) verifyPodImage(pod,init.name,image);
      } else {
        assert.ok(!app.env.some(e => ['DB_HOST','DB_PORT','DB_NAME'].includes(e.name)),'Unexpected API database override');
        assert.ok(app.env.every(e => e.name !== 'MAMAGE_RELEASE_SHA' || (e.value === receipt.sha && !e.valueFrom)),
          'Unexpected API release revision override');
        assert.equal(app.env.find(e => e.name === 'MAMAGE_PUBLIC_URL')?.value,receipt.publicURL);
        assert.deepEqual(app.envFrom,[{configMapRef:{name:'school-mamage-config'}},{secretRef:{name:receipt.secretName}}]);
      }
      if (pod) verifyPodImage(pod,component,image);
    };
    verifyContainer(spec.template.spec);
    const selected = pods.filter(pod => !['Failed','Succeeded'].includes(pod.status?.phase) &&
      labels.every(([key,value]) => pod.metadata.labels?.[key] === value));
    assert.equal(selected.length,spec.replicas,'Unexpected Pod count: '+name);
    const remaining = new Map();
    for (const pod of selected) {
      const app = pod.status.containerStatuses?.find(c => c.name === component);
      assert.ok(pod.metadata.uid && !pod.metadata.deletionTimestamp && ownedBy(pod,'ReplicaSet',sets[0].metadata.uid) &&
        pod.status.phase === 'Running' && pod.status.podIP && app?.ready === true && app.state?.running &&
        pod.status.conditions.some(c => c.type === 'Ready' && c.status === 'True'), 'Unready or stale Pod: '+name);
      verifyContainer(pod.spec,pod);
      assert.ok(!remaining.has(pod.metadata.uid),'Duplicate Pod identity');
      // Dual-stack Pods can also back single-stack Services. Require exactly the routed families.
      const {podIP,podIPs = [{ip:podIP}]} = pod.status;
      const ips = new Map();
      for (const family of service.ipFamilies ?? [familyOf(podIP)]) {
        const ip = podIPs.find(a => familyOf(a.ip) === family)?.ip;
        assert.ok(isIP(ip) && !ips.has(family),'Missing or duplicate Pod address: '+name);
        ips.set(family,ip);
      }
      assert.ok(ips.size && podIPs[0]?.ip === podIP,'Unexpected Pod addresses: '+name);
      remaining.set(pod.metadata.uid,{name:pod.metadata.name,ips});
    }
    for (const slice of json('get','endpointslice','-l','kubernetes.io/service-name='+name).items) {
      const {uid,resourceVersion} = slice.metadata;
      assert.ok(uid && resourceVersion,'Missing EndpointSlice identity: '+name);
      slices.push(uid+' '+resourceVersion);
      assert.ok(slice.ports.some(port => port.name === 'http' && port.port === 8080 && (port.protocol || 'TCP') === 'TCP'),
        'Unexpected endpoint port: '+name);
      for (const {targetRef,addresses,conditions} of slice.endpoints) {
        const pod = remaining.get(targetRef?.uid);
        const family = slice.addressType ?? familyOf(addresses[0]);
        assert.ok(pod && targetRef.kind === 'Pod' && targetRef.name === pod.name &&
          conditions.ready === true && !conditions.terminating && conditions.serving !== false &&
          addresses.length === 1 && addresses[0] === pod.ips.get(family), 'Unexpected endpoint: '+name);
        pod.ips.delete(family);
        if (!pod.ips.size) remaining.delete(targetRef.uid);
      }
    }
    assert.equal(remaining.size,0,'Missing ready endpoint: '+name);
  }

  return slices;
}

function checkCurrent(expected) {
  const fs = require('node:fs');
  const path = require('node:path');
  const home = require('node:os').homedir();
  const {releases,stages} = releaseDirectories(home);
  const deploy = path.dirname(releases);
  const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});
  const unlocked = () => assert.ok(!stat(path.join(deploy,'kubernetes-release.lock')),'Release lock present');
  const read = file => {
    const s = stat(file);
    assert.ok(s?.isFile() && s.uid === process.getuid() && s.nlink === 1 && !(s.mode & 0o077) &&
      s.size > 0 && s.size <= 1024**2, 'Missing or unsafe release evidence: '+path.basename(file));
    return JSON.parse(fs.readFileSync(file,'utf8'));
  };
  unlocked();
  const pointer = path.join(deploy,'current-kubernetes-release.json');
  if (!stat(pointer)) return false;
  const r = read(pointer);
  assert.match(r.sha,/^[a-f0-9]{40}$/);
  assert.ok(r.dataVerified === true && Number.isFinite(Date.parse(r.at)), 'Invalid success receipt');
  assert.match(r.archive,/\/[a-f0-9]{40}-\d{13}$/);
  assert.equal(r.archive,path.join(releases,r.sha+'-'+r.archive.slice(-13)),'Unexpected release archive');
  const archive = stat(r.archive);
  assert.ok(archive?.isDirectory() && archive.uid === process.getuid() && !(archive.mode & 0o077),'Unsafe release archive');
  const saved = name => read(path.join(r.archive,name));
  const checkArchive = () => {
    assert.ok(!stat(path.join(r.archive,'attention.json')), 'Release needs attention');
    assert.deepEqual(saved('receipt.json'),r,'Release pointer and receipt disagree');
  };
  checkArchive();
  if (r.receiptVersion === undefined) {
    for (const component of ['api','web']) {
      assert.equal(r.images[component].repository,'mamage-'+component);
      assert.match(r.images[component].digest,/^sha256:[a-f0-9]{64}$/);
    }
    assert.ok(!['configVersions','helmRevision','indexSHA256','privateValues','apiBaseId','webBaseId'].some(k => k in r),
      'Incomplete release receipt');
    unlocked();
    return false;
  }
  assert.ok(r.receiptVersion === 1 && r.profile === 'school' && typeof r.privateValues === 'boolean' &&
    Number.isSafeInteger(r.ciRun) && r.ciRun > 0 && Number.isSafeInteger(r.helmRevision) && r.helmRevision > 2,
    'Invalid school receipt');
  assert.match(r.stageId,/^[a-f0-9]{40}-\d{13}-[a-f0-9]{16}$/);
  assert.equal(r.archive,path.join(releases,r.stageId.slice(0,54)));
  assert.deepEqual(saved('source-stage.json'),{stageId:r.stageId,path:path.join(stages,r.stageId,'source'),phase:'upload'});
  assert.equal(saved('helm-revision-before.json').revision,r.helmRevision-2);
  assert.match(r.publicURL,/^https?:\/\/[^/@?#\s\\]+\/?$/);
  assert.match(r.secretName,/^[a-z0-9][a-z0-9.-]*$/);
  for (const key of ['api','web','runtime']) assert.match(r.configVersions[key],/^\S+$/);
  for (const key of ['webSHA256','indexSHA256']) assert.match(r[key],/^[a-f0-9]{64}$/);
  const budget = saved('build-budget.json');
  const digest = /^sha256:[a-f0-9]{64}$/;
  for (const key of ['apiBaseId','webBaseId']) {
    assert.match(r[key],digest);
    assert.equal(budget[key],r[key],'Build base differs from archive');
  }
  assert.deepEqual(saved('images.json'),r.images,'Image archive mismatch');
  for (const component of ['api','web']) {
    const image = r.images[component];
    assert.equal(image.repository,'mamage-'+component);
    assert.equal(image.pullPolicy,'Never');
    assert.match(image.digest,digest);
    assert.match(image.dockerConfigId,digest);
    assert.match(image.tag,/^release-[a-f0-9]{12}-\d{13}-[a-f0-9]{16}$/);
    assert.ok(image.tag.startsWith('release-'+r.sha.slice(0,12)+'-') && image.tag === r.images.api.tag);
  }
  // A private override can be confirmed immediately after its own rollout, never reused.
  const eligible = expected.stageId === undefined ? !r.privateValues : r.stageId === expected.stageId;
  const matches = eligible && r.ciRun === expected.runId &&
    ['sha','webSHA256','indexSHA256','apiBaseId','webBaseId'].every(key => r[key] === expected[key]);
  if (matches) verifyServing(r,expected.webEntries);
  // A concurrent publisher may have finished while we were probing the cluster.
  checkArchive();
  assert.deepEqual(read(pointer),r,'Release pointer changed during verification');
  unlocked();
  return matches;
}

function currentRelease(read, {sha,runId,webSHA256,indexSHA256,webEntries,target,apiBaseId,webBaseId,stageId}) {
  const {quote,assertSchoolBases} = require('./deploy-kubernetes.cjs');
  assertSchoolBases(target);
  assert.equal(target.profile,'school');
  assert.match(sha,/^[a-f0-9]{40}$/);
  assert.ok(Number.isSafeInteger(runId) && runId > 0);
  for (const hash of [webSHA256,indexSHA256]) assert.match(hash,/^[a-f0-9]{64}$/);
  for (const id of [apiBaseId,webBaseId]) assert.match(id,/^sha256:[a-f0-9]{64}$/);
  if (stageId !== undefined) {
    assert.match(stageId,/^[a-f0-9]{40}-\d{13}-[a-f0-9]{16}$/,'Invalid release stage');
    assert.ok(stageId.startsWith(sha+'-'));
  }
  const expected = {sha,runId,webSHA256,indexSHA256,webEntries,apiBaseId,webBaseId,stageId};
  // Ship trusted local code in one SSH request. Successful releases remove their source tree.
  const script = [fs.readFileSync(require.resolve('./deploy-kubernetes-image.cjs'),'utf8'),
    releaseDirectories,schoolConfiguration,webEvidence,verifyPublicWeb,verifySchoolWorkloads,verifyServing,checkCurrent,
    'console.log(checkCurrent(JSON.parse(process.argv[1])))'].join('\n');
  // On the first release the private Node binary may not have been installed yet.
  // A missing interpreter must never hide an existing pointer, a lock or an inaccessible directory.
  const command = `set -eu
    node="$HOME/.local/bin/node"
    if [ -x "$node" ]; then exec "$node" -e ${quote(script)} ${quote(JSON.stringify(expected))}; fi
    dir="$HOME/mamage-deploy"
    test -x "$HOME" && test ! -L "$dir" || exit 1
    if [ -e "$dir" ]; then test -d "$dir" && test -x "$dir" || exit 1; fi
    for file in "$node" "$dir/kubernetes-release.lock" "$dir/current-kubernetes-release.json"; do
      test ! -e "$file" && test ! -L "$file" || exit 1
    done
    echo false`;
  let result;
  try { result = read(command).trim(); }
  catch (error) {
    // SSH inherits stderr. Avoid printing the entire inline program again on failure.
    if (error.message?.includes(command)) {
      throw Error(stageId === undefined
        ? '当前版本复核失败，本次未上传或切换。请查看 SSH 诊断。'
        : '发布后复核失败，版本可能已上线。请查看 SSH 诊断，先核对回执和服务状态再重试。', {cause:error});
    }
    throw error;
  }
  assert.ok(result === 'true' || result === 'false','Invalid current release response');
  return result === 'true';
}

module.exports = {currentRelease,schoolEvidence};
