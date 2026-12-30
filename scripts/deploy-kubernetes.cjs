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

function pause(ms = 12000) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
}

function retryRemoteRead(operation, wait = pause, remaining = () => Infinity) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(attempt); }
    catch (error) {
      const message = [error.code,error.message,error.stderr].join(' ');
      const disconnected = /ENETUNREACH|EADDRNOTAVAIL|ENETDOWN|network is (?:unreachable|down)|can't assign requested address/i.test(message);
      const transient = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|TLS handshake timeout|connection reset|HTTP (?:408|50[0234])\b|HTTP2 framing layer|operation (?:too slow|timed out)|connection timed out/i;
      // execFileSync reports its own timeout as both ETIMEDOUT and SIGTERM.
      const timedOut = error.code === 'ETIMEDOUT' && error.signal === 'SIGTERM';
      const delay = disconnected ? (attempt ? 30000 : 10000) : 2000 * (attempt + 1);
      if (attempt >= 2 || (error.signal && !timedOut) || remaining() <= delay ||
          (!disconnected && !transient.test(message))) throw error;
      console.log('远端暂时不可用，重试读取 (' + (attempt + 1) + '/2)');
      wait(delay);
    }
  }
}

function readMirrorTip(root, remote, {execute = execFileSync, wait = pause, apiFirst = false} = {}) {
  const ref = 'refs/heads/main';
  return retryRemoteRead(attempt => {
    const options = {cwd:root,encoding:'utf8',timeout:45000,
      env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_HTTP_LOW_SPEED_LIMIT:'1',GIT_HTTP_LOW_SPEED_TIME:'20'}};
    // The GitHub Git and REST endpoints provide the same ref over different
    // transports. When only the push uses the relay, prefer REST for the ref.
    // Only switch after a transient read error, never a mismatch.
    if (remote === 'origin' && (apiFirst ? attempt !== 1 : attempt > 0)) {
      const tip = JSON.parse(execute('gh',['api','--hostname','github.com','repos/'+repository+'/git/ref/heads/main'],options));
      if (tip?.ref !== ref || tip.object?.type !== 'commit' || typeof tip.object.sha !== 'string' ||
          !/^[a-f0-9]{40}$/.test(tip.object.sha)) throw Error('Invalid GitHub main ref');
      return tip.object.sha;
    }
    const line = execute('git',['ls-remote',remote,ref],options).trim();
    if (!/^[a-f0-9]{40}\trefs\/heads\/main$/.test(line)) throw Error('Invalid '+remote+' main ref');
    return line.slice(0,40);
  },wait);
}

function waitForCI(sha, {
  execute = execFileSync,
  now = Date.now,
  wait = pause
} = {}) {
  const started = now();
  const discoveryMs = 2 * 60000;
  const deadline = started + 60 * 60000;
  let until = started + discoveryMs;
  const remaining = () => until - now();
  function requireTime() {
    const ms = remaining();
    if (ms > 0) return ms;
    if (until === deadline) throw Error('CI timeout; no release started');
    throw Error('No Verify main push run found for ' + sha + '. Check the workflow trigger before retrying.');
  }
  function read(args) {
    const response = retryRemoteRead(() => execute('gh', args, {
      encoding: 'utf8', timeout: Math.min(60000, requireTime())
    }), wait, remaining);
    const result = JSON.parse(response);
    requireTime(); // A synchronous child may return after its timeout.
    return result;
  }
  console.log('Waiting for Verify on main '+sha);
  while (true) {
    const runs = read(['run','list','-R',repository,'--workflow','ci.yml','--branch','main',
      '--event','push','--commit',sha,'--json','databaseId,headSha,headBranch,event,status,conclusion']);
    const runId = verifiedRun(runs, sha);
    if (runId) {
      until = deadline;
      const proof = read(['run', 'view', String(runId), '-R', repository, '--json', 'jobs']);
      const job = proof.jobs?.find(job => job.name === 'verify');
      if (job?.status !== 'completed' || job.conclusion !== 'success' ||
          !job.steps?.some(step => step.name === releaseProofStep && step.status === 'completed' && step.conclusion === 'success')) {
        throw Error('Verify run ' + runId + ' lacks successful release container compatibility evidence. ' +
          'Use a main push with the release container gate and rerun all Verify jobs if needed.');
      }
      return runId;
    }
    // A vanished run must not keep us polling for the entire hour.
    if (runs.some(run => run.headSha === sha && run.headBranch === 'main' && run.event === 'push')) {
      until = Math.min(deadline, now() + discoveryMs);
    }
    wait(Math.min(12000, requireTime()));
  }
}

function webArtifact(sha, runId) {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mamage-verified-web-'));
  try {
    execFileSync('gh',['run','download',String(runId),'-R',repository,'-n','web-'+sha,'-D',temp],
      {stdio:['ignore','inherit','pipe'],timeout:180000});
    const bytes = fs.readFileSync(path.join(temp,'web.tar.gz'));
    const hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    if (fs.readFileSync(path.join(temp,'web.sha256'),'utf8').trim()!==hash+'  web.tar.gz') throw Error('Artifact mismatch');
    return {bytes,hash};
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}

// Only the selected local functions and inputs travel to the private runtime.
// Keep kubectl JSON (including Pod environments) and failed command output there.
function preflightProbe(check) {
  const run = (args, stdin) => {
    try {
      return require('node:child_process').execFileSync('sudo', ['-n', ...args],
        {input:stdin, encoding:'utf8', stdio:'pipe', maxBuffer:32*1024**2});
    } catch { throw Error('Preflight command failed: ' + args.slice(0,2).join(' ')); }
  };
  try {
    const result = check(run, JSON.parse(process.argv[1]), ...process.argv.slice(2));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid preflight JSON' : error.message);
    process.exitCode = 1;
  }
}

function readPreflight(read, setup, source, input, pathCount = 0) {
  const script = [preflightProbe, ...source].join('\n');
  const command = `set -eu
    node="$HOME/.local/bin/node"
    if ! test -x "$node"; then
      test ! -e "$node" && test ! -L "$node" || exit 1
      node=''
    fi
    set --
    ${setup}
    if test -z "$node"; then printf '%s\\n' no-node "$@"; exit 0; fi
    printf 'node\\n'
    exec "$node" -e ${quote(script)} ${quote(JSON.stringify(input))} "$@"`;
  let response;
  try { response = read(command).trimEnd(); }
  catch (error) {
    if (error.message?.includes(command)) throw Error('Release preflight failed. See SSH diagnostics.', {cause:error});
    throw error;
  }
  // Only the shell can select the legacy path, before starting Node.
  const [mode, ...lines] = response.split('\n');
  if (mode === 'no-node' && lines.length === pathCount && lines.every(path.isAbsolute)) return {paths:lines};
  if (mode !== 'node' || lines.length !== 1) throw Error('Invalid preflight response');
  return {result:JSON.parse(lines[0])};
}

function guardCheck(run, {namespace, release}) {
  const json = (...args) => JSON.parse(run(['k3s','kubectl','-n',namespace,...args,'-o','json']));
  assertNoTransitionGuards(json, release);
  return releaseCapacity(json, release);
}

function releasePreflight(target, _ssh, read) {
  const { releaseDirectories } = require('./release-attempts.cjs');
  const {namespace, release} = target;
  const setup = `test ! -e ~/mamage-deploy/kubernetes-release.lock || { echo "Release lock present" >&2; exit 1; }
    if test -n "$node"; then
      "$node" -e ${quote('(' + releaseDirectories.toString() + ')(require("node:os").homedir())')}
    fi
    sudo -n k3s kubectl -n ${namespace} get deployment ${releaseName(release)}-api ${releaseName(release)}-web >/dev/null
    ${[target.base,target.webBase].filter(Boolean).map(id=>'sudo -n docker image inspect --format \'{{.Id}}\' '+quote(id)+' >/dev/null').join('\n')}`;
  const source = [`const releaseName = ${releaseName}, {trafficLabel,verifiedApiLabel} = ${JSON.stringify({trafficLabel,verifiedApiLabel})};`,
    assertNoTransitionGuards, releaseCapacity, `preflightProbe(${guardCheck});`];
  const {result, paths} = readPreflight(read, setup, source, {namespace,release});
  if (paths) return guardCheck(args => read('sudo -n ' + args.map(quote).join(' ')), target);
  for (const key of ['api','web']) {
    const {replicas, guards} = result?.[key] || {};
    if (!Number.isSafeInteger(replicas) || replicas < 1 || !Number.isSafeInteger(guards) || guards < replicas)
      throw Error('Invalid guard preflight response');
  }
  return result;
}

// Load exactly the same capacity modules without a remote checkout or temporary files.
function capacitySource() {
  const files = ['./release-capacity.cjs','./release-build-budget.cjs','./deploy-kubernetes-capacity.cjs'];
  return ['const modules = {};', ...files.map(file => `
    modules['${file}'] = ((module, require) => {
      ${fs.readFileSync(require.resolve(file),'utf8')}
      return module.exports;
    })({}, id => id.startsWith('node:') ? require(id) : modules[id]);`)];
}

function spaceCheck(capacity, run, {kubeNode, ...input}, archive, stage) {
  const snapshotBytes = capacity.snapshotReservation(source => run(kubeNode, source));
  return capacity.preflightBuildSpace((...args) => run(args), {...input, archive, stage, snapshotBytes});
}

function releaseSpacePreflight(target, read, input) {
  const setup = `for dir in "$HOME/mamage-deploy/releases" "$HOME/mamage-releases"; do
      while [ ! -d "$dir" ]; do dir=$(dirname -- "$dir"); done
      set -- "$@" "$dir"
    done`;
  const kubeNode = ['k3s','kubectl','-n',target.namespace,'exec','-i',
    'deployment/' + releaseName(target.release) + '-api','-c','api','--','node'];
  const {base,webBase,compatibility} = target;
  const {sourceBytes,webBytes,compressedWebBytes,upload:{payload,entries}} = input;
  const values = {kubeNode,target:{base,webBase,compatibility},sourceBytes,webBytes,compressedWebBytes,upload:{payload,entries}};
  const source = [...capacitySource(), spaceCheck,
    "preflightProbe(spaceCheck.bind(null, modules['./deploy-kubernetes-capacity.cjs']));"];
  const {result,paths} = readPreflight(read, setup, source, values, 2);
  if (paths) {
    const run = (args, stdin) => read((stdin ? 'printf %s ' + quote(stdin) + ' | ' : '') +
      'sudo -n ' + args.map(quote).join(' '));
    return spaceCheck(require('./deploy-kubernetes-capacity.cjs'), run, values, ...paths);
  }
  if (!result?.devices?.length || !result.staging || !Object.hasOwn(result,'apiBaseId') ||
      !Object.hasOwn(result,'webBaseId')) throw Error('Invalid space preflight response');
  return result;
}

// Sent to the bootstrapped Node runtime. Validate the exact Git tar in
// bounded memory, before creating any files in the private source directory.
function unpackSource(hash, length, directory) {
  const tar = require('node:zlib').brotliDecompressSync(require('node:fs').readFileSync(0),
    {maxOutputLength:length});
  if (tar.length !== length || require('node:crypto').createHash('sha256').update(tar).digest('hex') !== hash) {
    throw Error('Source archive mismatch');
  }
  require('node:child_process').execFileSync('tar',
    ['--no-same-owner','--no-same-permissions','-xf','-','-C',directory],{input:tar});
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
    const zlib = require('node:zlib');
    const hash = require('node:crypto').createHash('sha256').update(archive).digest('hex');
    const unpack = '(' + unpackSource.toString() + ')("' + hash + '",' + archive.length + ',process.argv[1])';
    ssh(`set -eu; umask 022; ${location}; ~/.local/bin/node -e ${quote(unpack)} "$source"`,
      zlib.brotliCompressSync(archive,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9}}));
    ssh(`set -eu; umask 077; ${location}; cd "$source"; cat > web.tar.gz; echo '${web.hash}  web.tar.gz' | sha256sum -c -; mkdir release-web; tar -xzf web.tar.gz -C release-web --no-same-owner; chmod -R a+rX release-web; test -s release-web/index.html; rm web.tar.gz`,web.bytes);
    if (values) ssh(`set -eu; umask 077; ${location}; dd of="$stage/release-values.private.json" status=none`,values);
  } catch {
    throw Error('Source staging stopped for ' + stageId + '. Use npm run release:plan-failed to inspect verified remnants.');
  }
}

function releaseSourceArchive(root, sha) {
  // Dockerfile.web.release takes the verified CI artifact separately. Keep
  // the server, migrations and deployment inputs pinned to the same commit.
  return execFileSync('git', ['archive', sha, '--', '.', ':(top,exclude)apps/web', ':(top,exclude)docs/prototypes',
    ':(top,exclude)docs/audits', ':(top,exclude)docs/research', ':(top,exclude,glob)scripts/**/*.test.cjs'],
    {cwd:root, maxBuffer:128*1024**2});
}

async function deploy(argv = process.argv.slice(2), expectedSha) {
  require('./release.cjs').rejectNpmFlags();
  if (argv.length > 1 || (argv.length && !['--skip-push','--verify-only','--preflight'].includes(argv[0])) ||
      (expectedSha && argv.length)) throw Error('Usage: npm run deploy [-- --skip-push | --verify-only | --preflight]');
  const root = path.resolve(__dirname, '..');
  const target = targetOptions();
  assertSchoolBases(target);
  if (expectedSha && (!isSchoolTarget(target) || target.host !== targetOptions({}).host)) {
    throw Error('自动发布只适用于学校服务器。其他目标请使用 npm run deploy。');
  }
  const run = (name, args, options = {}) => execFileSync(name, args, { cwd: root, stdio: 'inherit', ...options });
  if (isSchoolTarget(target) && target.host === targetOptions({}).host) {
    const {createReleaseSSH, schoolJump, githubViaSchoolJump} = require('./release-ssh.cjs');
    const jump = schoolJump(run);
    const transport = createReleaseSSH(target.host,run,jump,{
      github:Boolean(expectedSha && jump && githubViaSchoolJump(run)),
    });
    try { return await deployRevision({root,target,run,argv,expectedSha,...transport}); }
    finally { transport.close(); }
  }
  const sshArgs = ['-o','BatchMode=yes','-o','ConnectTimeout=10',target.host];
  const ssh = (command,input) => run('ssh',[...sshArgs,command],
    input===undefined ? {} : {input,stdio:['pipe','inherit','inherit']});
  const read = command => run('ssh',[...sshArgs,command],
    {encoding:'utf8',stdio:['ignore','pipe','inherit'],maxBuffer:32*1024**2,timeout:60000});
  return deployRevision({root,target,run,argv,ssh,read});
}

async function deployRevision({root,target,run,argv,ssh,read,expectedSha,github}) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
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
  const preflightOnly = argv.includes('--preflight');
  if (!preflightOnly) {
    if (git('branch','--show-current')!=='main' || git('status','--porcelain')) throw Error('Deploy only a clean, committed main');
    if (!/github\.com[:/]liwenyu2002\/mamage(?:\.git)?$/.test(git('remote','get-url','origin'))) throw Error('Unexpected repository');
    checkPublish(root);
  }
  const sha = git('rev-parse','HEAD');
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid revision');
  if (expectedSha && sha !== expectedSha) throw Error('main 已变化，请重新预览。');
  const archive = releaseSourceArchive(root, sha);
  const sourceEntries = execFileSync('tar',['-tf','-'],{input:archive,encoding:'utf8',maxBuffer:16*1024**2}).split('\n').length;
  const valuesPath = process.env.MAMAGE_HELM_VALUES;
  const values = !preflightOnly && valuesPath ? fs.readFileSync(valuesPath) : null;
  if (values) {
    try { JSON.parse(values); }
    catch { throw Error('MAMAGE_HELM_VALUES 不是有效的 JSON 文件。'); }
  }
  const valuesBytes = values?.length ?? (valuesPath ? fs.statSync(valuesPath).size : 0);
  // CI has not produced this revision's Web artifact yet. Replace this allowance
  // with the verified compressed and expanded sizes before any upload.
  const webAllowance = 64 * 1024 ** 2;
  const initial = expectedSha ? null : preflight(sha, {sourceBytes:archive.length, webBytes:webAllowance, compressedWebBytes:webAllowance,
    upload:{payload:archive.length + 2 * webAllowance + valuesBytes, entries:sourceEntries + 4096}, estimatedWeb:true});
  if (preflightOnly) {
    console.log(JSON.stringify(initial));
    return;
  }
  const mirrors = ['origin','gitee'];
  const remoteTips = () => mirrors.map(remote => readMirrorTip(root,remote,{apiFirst:Boolean(github)}));
  const verifySource = () => {
    if (expectedSha) {
      require('./release.cjs').checkRemotes(root);
      if (git('branch','--show-current') !== 'main' || git('rev-parse','HEAD') !== sha ||
          git('status','--porcelain')) throw Error('发布期间本地 main 已变化。');
    }
    checkTips(sha,remoteTips());
  };
  const verifyBuild = async () => {
    if (expectedSha) {
      // Fail early off campus. No permissions change or production write until
      // the exact main push and its CI artifact have both been verified.
      try {
        read('set -eu; test ! -e ~/mamage-deploy/kubernetes-release.lock; ' +
          'test ! -e ~/.mamage-release-window; sudo -n k3s kubectl -n mamage get deployment school-mamage-api school-mamage-web -o name');
      } catch (error) {
        throw Error('学校发布预检失败。请检查校内网络、SSH、发布锁及窗口。' + error.message,{cause:error});
      }
    }
    if (!argv.includes('--skip-push') && !argv.includes('--verify-only')) {
      if (expectedSha) require('./release.cjs').checkRemotes(root);
      const tips = expectedSha ? remoteTips() : [];
      for (const tip of tips) {
        if (!/^[a-f0-9]{40}$/.test(tip) || git('merge-base',tip,sha) !== tip)
          throw Error('远端 main 无法快进，请先同步两端历史。');
      }
      try {
        for (const [index,remote] of mirrors.entries()) {
          if (tips[index] === sha) continue;
          if (github && remote === 'origin') github.push(sha);
          else run('git',['push',remote,sha+':refs/heads/main']);
        }
      } finally { if (github) github.finish(); }
    }
    verifySource();
    const runId = waitForCI(sha);
    const web = retryRemoteRead(()=>webArtifact(sha,runId));
    // Compute once from the exact CI bundle, before opening the release window.
    if (expectedSha) web.evidence = require('./release-web.cjs').webEvidence(file =>
      execFileSync('tar',['-xOzf','-','./'+file],{input:web.bytes,maxBuffer:8*1024**2}));
    verifySource();
    const budget = await require('./release-build-budget.cjs').uploadBudget(archive,web.bytes,values);
    console.log('Verified GitHub run '+runId+'; web SHA256 '+web.hash);
    return {web,runId,budget};
  };
  const checkBuild = ({web,budget}) => {
    const checked = preflight(sha, {sourceBytes:archive.length, webBytes:budget.payload - archive.length - web.bytes.length - valuesBytes,
      compressedWebBytes:web.bytes.length, upload:budget, estimatedWeb:false});
    if (initial && (checked.space.apiBaseId !== initial.space.apiBaseId || checked.space.webBaseId !== initial.space.webBaseId)) {
      throw Error('Selected build base changed during preflight');
    }
    return checked;
  };
  const upload = ({web,budget},checked) => {
    const image = checked.apiBase || target.base || 'mamage-api:bootstrap';
    ssh(`set -e; test -x ~/.local/bin/node || { mkdir -p ~/.local/bin; c=$(sudo docker create ${checked.apiBase ? '--pull=never ' : ''}${quote(image)}); sudo docker cp "$c":/usr/local/bin/node ~/.local/bin/node; sudo docker rm "$c"; sudo chown "$(id -u):$(id -g)" ~/.local/bin/node; }`);
    const stageId = `${sha}-${Date.now()}-${randomBytes(8).toString('hex')}`;
    uploadReleaseStage(ssh, {stageId, archive, web, values, budget});
    return stageId;
  };
  const rollout = ({web,runId},checked,stageId) => {
    const options = {...target,base:checked.space.apiBaseId || target.base,webBase:checked.space.webBaseId || target.webBase,
      values:Boolean(values),runId,webSHA256:web.hash,stageId};
    ssh(`~/.local/bin/node "$HOME/mamage-releases/${stageId}/source/scripts/deploy-kubernetes-remote.cjs" ${quote(sha)} ${quote(JSON.stringify(options))}`);
  };
  if (expectedSha) {
    const { currentRelease } = require('./release-current.cjs');
    const proof = ({web,runId},checked,stageId) =>
      currentRelease(read,{sha,runId,webSHA256:web.hash,...web.evidence,target,stageId,
        apiBaseId:checked.space.apiBaseId,webBaseId:checked.space.webBaseId});
    return require('./release-pipeline.cjs').publishSchool({sha,values,verifyBuild,ssh,preflight:checkBuild,
      currentRelease:proof,verifySource,upload,rollout});
  }
  const build = await verifyBuild();
  const checked = checkBuild(build);
  if (!argv.includes('--verify-only')) rollout(build,checked,upload(build,checked));
}
function main() {
  return deploy().catch(error => { console.error(error.message); process.exitCode = 1; });
}
if (require.main === module) main();
module.exports = { quote, targetOptions, verifiedRun, waitForCI, readMirrorTip, checkTips, main, deploy, releasePreflight, assertNoTransitionGuards,
  releaseCapacity, trafficLabel, verifiedApiLabel, releaseName, uploadReleaseStage, isSchoolTarget, assertSchoolBases,
  releaseSpacePreflight, releaseSourceArchive };
