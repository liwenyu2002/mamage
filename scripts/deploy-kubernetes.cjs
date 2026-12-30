const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { checkPublish } = require('./check-publish.cjs');
const trafficLabel = 'mamage.io/release-guard';
const verifiedApiLabel = 'mamage.io/release-verified';
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const releaseName = release => (release + '-mamage').slice(0, 48).replace(/-$/, '');

function assertNoTransitionGuards(json, release) {
  const services = ['api', 'web'].map(component => releaseName(release) + '-' + component);
  const assertClear = names => {
    const guards = [...new Set(names.filter(name => services.some(service => name?.startsWith(service + '-release-'))))];
    if (guards.length) throw Error('Unresolved transition guards: ' + guards.join(', '));
  };
  assertClear(json('get', 'pods').items.map(pod => pod.metadata.name));
  const selector = 'kubernetes.io/service-name in (' + services.join(',') + ')';
  assertClear(json('get', 'endpointslice', '-l', selector).items.flatMap(slice =>
    (slice.endpoints || []).map(endpoint => endpoint.targetRef?.name)));
  for (const service of services) {
    const selector = json('get', 'service', service).spec.selector || {};
    if ([trafficLabel, verifiedApiLabel].some(label => Object.hasOwn(selector, label))) {
      throw Error('Unresolved transition Service selector: ' + service);
    }
  }
}

function releaseCapacity(json, release) {
  const autoscalers = json('get', 'hpa').items.filter(hpa => hpa.spec.scaleTargetRef.kind === 'Deployment');
  return Object.fromEntries(['api', 'web'].map(component => {
    const name = releaseName(release) + '-' + component;
    const { replicas } = json('get', 'deployment', name).spec;
    if (!Number.isSafeInteger(replicas) || replicas < 1) throw Error('Guarded release requires a serving replica: ' + name);
    const limits = autoscalers.filter(hpa => hpa.spec.scaleTargetRef.name === name).map(hpa => hpa.spec.maxReplicas);
    const guards = Math.max(replicas, ...limits);
    if (!Number.isSafeInteger(guards)) throw Error('Cannot determine guard capacity: ' + name);
    return [component, { replicas, guards }];
  }));
}
const isSchoolTarget = ({profile}) => profile === 'school';
const pinnedImage = /^(?:[a-zA-Z0-9._/:@-]+@)?sha256:[a-f0-9]{64}$/;

function assertDeployProfile({profile, namespace, release}) {
  if (!['school', 'custom'].includes(profile)) throw Error('MAMAGE_DEPLOY_PROFILE must be school or custom');
  const schoolRelease = namespace === 'mamage' && release === 'school';
  if ((profile === 'school') !== schoolRelease) {
    throw Error('The mamage/school release is reserved for the school profile; use custom with a different namespace or release');
  }
}

function assertSchoolBases(target) {
  assertDeployProfile(target);
  if (isSchoolTarget(target) && (!pinnedImage.test(target.base) || !pinnedImage.test(target.webBase) ||
      target.compatibility !== true)) {
    throw Error('School releases require a pinned compatible API base and a pinned Web base for offline builds');
  }
}

function targetOptions(env = process.env) {
  const profile = env.MAMAGE_DEPLOY_PROFILE ?? 'school';
  if (profile === 'custom' && !env.MAMAGE_DEPLOY_HOST) throw Error('The custom deployment profile requires MAMAGE_DEPLOY_HOST');
  const host = env.MAMAGE_DEPLOY_HOST || 'ubuntu@10.1.131.37';
  const namespace = env.MAMAGE_NAMESPACE || 'mamage';
  const release = env.MAMAGE_RELEASE || 'school';
  if (!/^[a-zA-Z0-9_.@-]+$/.test(host) || ![namespace, release].every(s => /^[a-z][a-z0-9-]{0,45}$/.test(s))) throw Error('Invalid deployment target');
  const school = isSchoolTarget({profile});
  const base = env.MAMAGE_COMPAT_BASE_IMAGE || (school && env.MAMAGE_COMPAT_BUILD !== '0'
    ? 'sha256:eaf8ba597699feb710a2464f7bee9de4ae89821288814067ee9acc8123b0e301' : '');
  const webBase = env.MAMAGE_WEB_BASE_IMAGE || (school
    ? 'sha256:8540b614e2762c815863424829d8b1953e19f5ad68647e946ed3cf7c2150752f' : '');
  if ([base, webBase].some(value => value && !pinnedImage.test(value))) throw Error('Build base must be digest-pinned');
  const target = { profile, host, namespace, release, base, webBase, compatibility: env.MAMAGE_COMPAT_BUILD !== '0' };
  assertDeployProfile(target);
  return target;
}
const repository = 'liwenyu2002/mamage';
const releaseProofStep = 'Require Verify suites and release container compatibility';
function verifiedRun(runs, sha) {
  const run = runs.find(r=>r.headSha===sha && r.headBranch==='main' && r.event==='push');
  if (!run || run.status !== 'completed') return null;
  if (run.conclusion !== 'success' || !Number.isSafeInteger(run.databaseId)) {
    throw Error('CI failed for '+sha+'; see https://github.com/'+repository+'/actions/runs/'+run.databaseId);
  }
  return run.databaseId;
}
function checkTips(sha, tips) {
  if (tips.length !== 2 || tips.some(tip=>tip!==sha)) throw Error('Both mirror main branches must match the verified commit');
}

function waitForCI(sha, {
  execute = execFileSync,
  now = Date.now,
  wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000)
} = {}) {
  const started = now();
  const discoveryDeadline = started + 2 * 60000;
  const deadline = started + 60 * 60000;
  let foundRun = false;
  console.log('Waiting for Verify on main '+sha);
  while (now() < deadline) {
    const raw = execute('gh',['run','list','-R',repository,'--workflow','ci.yml','--branch','main',
      '--event','push','--commit',sha,'--json','databaseId,headSha,headBranch,event,status,conclusion'],
    {encoding:'utf8', timeout:60000});
    const runs = JSON.parse(raw);
    const runId = verifiedRun(runs, sha);
    if (runId) {
      const proof = execute('gh', ['run', 'view', String(runId), '-R', repository, '--json', 'jobs'],
        {encoding:'utf8', timeout:60000});
      const job = JSON.parse(proof).jobs?.find(job => job.name === 'verify');
      if (job?.status !== 'completed' || job.conclusion !== 'success' ||
          !job.steps?.some(step => step.name === releaseProofStep && step.status === 'completed' && step.conclusion === 'success')) {
        throw Error('Verify run ' + runId + ' lacks successful release container compatibility evidence. ' +
          'Use a main push with the release container gate and rerun all Verify jobs if needed.');
      }
      return runId;
    }
    foundRun ||= runs.some(run => run.headSha === sha && run.headBranch === 'main' && run.event === 'push');
    if (!foundRun && now() >= discoveryDeadline) {
      throw Error('No Verify main push run found for ' + sha + '. Check the workflow trigger before retrying.');
    }
    wait();
  }
  throw Error('CI timeout; no release started');
}

function webArtifact(sha, runId) {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mamage-verified-web-'));
  try {
    execFileSync('gh',['run','download',String(runId),'-R',repository,'-n','web-'+sha,'-D',temp],
      {stdio:'inherit',timeout:180000});
    const bytes = fs.readFileSync(path.join(temp,'web.tar.gz'));
    const hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    if (fs.readFileSync(path.join(temp,'web.sha256'),'utf8').trim()!==hash+'  web.tar.gz') throw Error('Artifact mismatch');
    return {bytes,hash};
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}

function releasePreflight(target, ssh, read) {
  const { releaseDirectories } = require('./release-attempts.cjs');
  ssh(`set -eu
    test ! -e ~/mamage-deploy/kubernetes-release.lock || { echo "Release lock present"; exit 1; }
    if test -x ~/.local/bin/node; then
      ~/.local/bin/node -e ${quote('(' + releaseDirectories.toString() + ')(require("node:os").homedir())')}
    fi
    sudo -n k3s kubectl -n ${target.namespace} get deployment ${releaseName(target.release)}-api ${releaseName(target.release)}-web
    ${[target.base,target.webBase].filter(Boolean).map(id=>'sudo -n docker image inspect --format \'{{.Id}}\' '+quote(id)).join('\n')}
  `);
  const json = (...args) => JSON.parse(read('sudo -n k3s kubectl -n ' +
    [target.namespace, ...args, '-o', 'json'].map(quote).join(' ')));
  assertNoTransitionGuards(json, target.release);
  return releaseCapacity(json, target.release);
}

function releaseSpacePreflight(target, read, input) {
  const { snapshotReservation, preflightBuildSpace } = require('./deploy-kubernetes-capacity.cjs');
  const [archive, stage] = read(`set -eu
    for dir in "$HOME/mamage-deploy/releases" "$HOME/mamage-releases"; do
      while [ ! -d "$dir" ]; do dir=$(dirname -- "$dir"); done
      printf '%s\n' "$dir"
    done`).trimEnd().split('\n');
  const run = (...args) => read('sudo -n ' + args.map(quote).join(' '));
  const kubeNode = ['k3s','kubectl','-n',target.namespace,'exec','-i',
    'deployment/' + releaseName(target.release) + '-api','-c','api','--','node'];
  const snapshotBytes = snapshotReservation(source => read('printf %s ' + quote(source) +
    ' | sudo -n ' + kubeNode.map(quote).join(' ')));
  return preflightBuildSpace(run, {...input, target, archive, stage, snapshotBytes});
}

function uploadReleaseStage(ssh, {stageId, archive, web, values, budget}) {
  const { registerUploadStage, releaseDirectories } = require('./release-attempts.cjs');
  const { stagingReserve } = require('./deploy-kubernetes-capacity.cjs');
  if (!/^[a-f0-9]{40}-\d{13}-[a-f0-9]{16}$/.test(stageId) || !/^[a-f0-9]{64}$/.test(web.hash) ||
      ![budget.payload, budget.entries].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid source upload');
  const location = `stage="$HOME/mamage-releases/${stageId}"; source="$stage/source"`;
  try {
    const bootstrap = releaseDirectories.toString() + '\n(' + registerUploadStage.toString() + ')(process.argv[1])';
    ssh(`set -eu; umask 077; ~/.local/bin/node -e ${quote(bootstrap)} ${quote(stageId)}
      ${location}
      if command -v setfacl >/dev/null; then setfacl -k "$stage" "$source"; fi
      block=$(stat -f -c '%S' -- "$source")
      free=$(df -B1 --output=avail -- "$source" | tail -1)
      need=$((${budget.payload} + 2 * block * ${budget.entries} + ${stagingReserve}))
      test "$free" -ge "$need" || { echo "Source and Web staging peak: need $need bytes, have $free" >&2; exit 1; }`);
    // Keep both parents private, but allow non-root Docker build steps to read
    // the source after COPY. The storage budget still uses uncompressed bytes.
    ssh(`set -eu; umask 022; ${location}; tar --no-same-owner --no-same-permissions -xzf - -C "$source"`,
      require('node:zlib').gzipSync(archive, {level:9}));
    ssh(`set -eu; umask 077; ${location}; cd "$source"; cat > web.tar.gz; echo '${web.hash}  web.tar.gz' | sha256sum -c -; mkdir release-web; tar -xzf web.tar.gz -C release-web --no-same-owner; chmod -R a+rX release-web; test -s release-web/index.html; rm web.tar.gz`,web.bytes);
    if (values) ssh(`set -eu; umask 077; ${location}; dd of="$stage/release-values.private.json" status=none`,values);
  } catch {
    throw Error('Source staging stopped for ' + stageId + '. Use npm run release:plan-failed to inspect verified remnants.');
  }
}

function releaseSourceArchive(root, sha) {
  // Dockerfile.web.release takes the verified CI artifact separately. Keep
  // the server, migrations and deployment inputs pinned to the same commit.
  return execFileSync('git', ['archive', sha, '--', '.', ':(top,exclude)apps/web', ':(top,exclude)docs/prototypes'],
    {cwd:root, maxBuffer:128*1024**2});
}

async function deploy() {
  const root = path.resolve(__dirname, '..');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const run = (name, args, options = {}) => execFileSync(name, args, { cwd: root, stdio: 'inherit', ...options });
  const target = targetOptions();
  const sshArgs = ['-o','BatchMode=yes','-o','ConnectTimeout=10',target.host];
  const ssh = (command,input) => run('ssh',[...sshArgs,command],
    input===undefined ? {} : {input,stdio:['pipe','inherit','inherit']});
  const read = command => run('ssh',[...sshArgs,command],
    {encoding:'utf8',stdio:['ignore','pipe','inherit'],maxBuffer:32*1024**2,timeout:60000});
  assertSchoolBases(target);
  const preflight = (revision, spaceInput) => {
    const guardCapacity = releasePreflight(target, ssh, read);
    const apiBase = isSchoolTarget(target) ? require('./deploy-api-base.cjs').verifySchoolApiBase({
      reference:target.base, receipt:process.env.MAMAGE_API_BASE_IDENTITY_FILE,
      readCandidate: file => execFileSync('git', ['show', revision + ':' + file], {cwd:root}),
      run: (...args) => read('sudo -n ' + args.map(quote).join(' ')),
    }) : undefined;
    const space = releaseSpacePreflight({...target, base:apiBase || target.base}, read, spaceInput);
    return {guardCapacity, ...(apiBase ? {apiBase} : {}), space:{...space, estimatedWeb:spaceInput.estimatedWeb}};
  };
  const preflightOnly = process.argv.includes('--preflight');
  if (!preflightOnly) {
    if (git('branch','--show-current')!=='main' || git('status','--porcelain')) throw Error('Deploy only a clean, committed main');
    if (!/github\.com[:/]liwenyu2002\/mamage(?:\.git)?$/.test(git('remote','get-url','origin'))) throw Error('Unexpected repository');
    checkPublish(root);
  }
  const sha = git('rev-parse','HEAD');
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid revision');
  const archive = releaseSourceArchive(root, sha);
  const sourceEntries = execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8',maxBuffer:16*1024**2}).split('\n').length;
  const valuesPath = process.env.MAMAGE_HELM_VALUES;
  const values = !preflightOnly && valuesPath ? fs.readFileSync(valuesPath) : null;
  if (values) JSON.parse(values);
  const valuesBytes = values?.length ?? (valuesPath ? fs.statSync(valuesPath).size : 0);
  // CI has not produced this revision's Web artifact yet. Replace this allowance
  // with the verified compressed and expanded sizes before any upload.
  const webAllowance = 64 * 1024 ** 2;
  const initial = preflight(sha, {sourceBytes:archive.length, webBytes:webAllowance, compressedWebBytes:webAllowance,
    upload:{payload:archive.length + 2 * webAllowance + valuesBytes, entries:sourceEntries + 4096}, estimatedWeb:true});
  if (preflightOnly) {
    console.log(JSON.stringify(initial));
    return;
  }
  const mirrors = ['origin','gitee'];
  const verifyTips = () => checkTips(sha,mirrors.map(remote=>git('ls-remote',remote,'refs/heads/main').split(/\s+/)[0]));
  if (!process.argv.includes('--skip-push') && !process.argv.includes('--verify-only')) for (const remote of mirrors) run('git',['push',remote,sha+':refs/heads/main']);
  verifyTips();
  const runId = waitForCI(sha);
  const web = webArtifact(sha,runId);
  verifyTips();
  const budget = await require('./release-build-budget.cjs').uploadBudget(archive, web.bytes, values);
  const checked = preflight(sha, {sourceBytes:archive.length, webBytes:budget.payload - archive.length - web.bytes.length - valuesBytes,
    compressedWebBytes:web.bytes.length, upload:budget, estimatedWeb:false});
  if (checked.space.apiBaseId !== initial.space.apiBaseId || checked.space.webBaseId !== initial.space.webBaseId) {
    throw Error('Selected build base changed during preflight');
  }
  console.log('Verified GitHub run '+runId+'; web SHA256 '+web.hash);
  if (process.argv.includes('--verify-only')) return;
  const image = checked.apiBase || target.base || 'mamage-api:bootstrap';
  ssh(`set -e; test -x ~/.local/bin/node || { mkdir -p ~/.local/bin; c=$(sudo docker create ${checked.apiBase ? '--pull=never ' : ''}${quote(image)}); sudo docker cp "$c":/usr/local/bin/node ~/.local/bin/node; sudo docker rm "$c"; sudo chown "$(id -u):$(id -g)" ~/.local/bin/node; }`);
  const stageId = `${sha}-${Date.now()}-${randomBytes(8).toString('hex')}`;
  uploadReleaseStage(ssh, {stageId, archive, web, values, budget});
  const options = {...target,base:checked.space.apiBaseId || target.base,webBase:checked.space.webBaseId || target.webBase,
    values:Boolean(values),runId,webSHA256:web.hash,stageId};
  ssh(`~/.local/bin/node "$HOME/mamage-releases/${stageId}/source/scripts/deploy-kubernetes-remote.cjs" ${quote(sha)} ${quote(JSON.stringify(options))}`);
}
function main() {
  return deploy().catch(error => { console.error(error.message); process.exitCode = 1; });
}
if (require.main === module) main();
module.exports = { quote, targetOptions, verifiedRun, waitForCI, checkTips, main, releasePreflight, assertNoTransitionGuards,
  releaseCapacity, trafficLabel, verifiedApiLabel, releaseName, uploadReleaseStage, isSchoolTarget, assertSchoolBases,
  releaseSpacePreflight, releaseSourceArchive };
