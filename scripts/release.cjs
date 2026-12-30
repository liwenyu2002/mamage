const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkPublish } = require('./check-publish.cjs');

const usage = 'Usage: npm run release:preview | npm run release:prod [-- --committed]';
function rejectNpmFlags() {
  if (['dry_run','plan','preflight','verify_only','skip_push','committed','status'].some(flag =>
    process.env['npm_config_'+flag] && process.env['npm_config_'+flag] !== 'false')) {
    throw Error('npm 已截获发布参数，请用 npm run release:preview 预览。传递脚本参数请加 -- 分隔。');
  }
}

const git = (cwd,...args) => execFileSync('git',args,{
  cwd, encoding:'utf8', maxBuffer:16*1024**2, stdio:['ignore','pipe','inherit'],
}).trimEnd();

function checkRemotes(root) {
  for (const [remote, pattern] of [
    ['origin',/^(?:https:\/\/github\.com\/|git@github\.com:)liwenyu2002\/mamage(?:\.git)?$/],
    ['gitee',/^(?:https:\/\/z\.gitee\.cn\/|git@z\.gitee\.cn:)Levy\/MaMage(?:\.git)?$/],
  ]) {
    for (const flags of [[],['--push']]) {
      if (!pattern.test(git(root,'remote','get-url',...flags,'--all',remote)))
        throw Error('请核对 ' + remote + ' 的读取和推送地址。');
    }
  }
}

function mainWorktree(root) {
  for (const record of git(root,'worktree','list','--porcelain','-z').split('\0\0')) {
    const fields = record.split('\0');
    if (fields.includes('branch refs/heads/main')) return fields[0].slice('worktree '.length);
  }
}

// CI polling blocks the event loop. Keep the owner of a temporary main
// responsive to signals, and wait for the publisher's ACL cleanup before removal.
function temporaryPublisher() {
  let child, interrupted;
  const forward = signal => {
    interrupted ||= signal;
    child?.kill(signal);
  };
  const signals = ['SIGINT','SIGTERM','SIGHUP'];
  for (const signal of signals) process.on(signal,forward);
  return {
    dispose() {
      for (const signal of signals) process.off(signal,forward);
    },
    async publish(script,sha) {
      // Drain signals queued during synchronous worktree setup before publishing.
      await require('node:timers/promises').setImmediate();
      if (interrupted) throw Error('发布中断 ' + interrupted);
      const entry = `require(process.argv[1]).deploy([],process.argv[2]).then(
        result => process.send({result}), error => process.send({error:error.message})
      )`;
      child = spawn(process.execPath,['-e',entry,script,sha],{stdio:['inherit','inherit','inherit','ipc']});
      let reply;
      child.once('message',message=>{ reply = message; });
      const [code,signal] = await once(child,'close');
      if (signal) throw Error('发布中断 ' + signal);
      if (code || !reply?.result) throw Error(reply?.error || '发布进程异常退出，请核对回执。');
      if (interrupted) throw Error('发布中断 ' + interrupted + '，请先核对回执。');
      return reply.result;
    },
  };
}

async function release(root, argv, publish) {
  rejectNpmFlags();
  const plan = argv.length === 0 || (argv.length === 1 && argv[0] === '--plan');
  if (!plan && !(argv[0] === '--production' && (argv.length === 1 ||
    (argv.length === 2 && argv[1] === '--committed')))) throw Error(usage);
  const branch = git(root,'branch','--show-current');
  if (!branch) throw Error('请先切换到要发布的分支。');
  const sha = git(root,'rev-parse','HEAD');
  const previous = git(root,'rev-parse','refs/heads/main');
  if (git(root,'merge-base',previous,sha) !== previous) throw Error('无法快进 main，请先合入主线并验证。');
  const main = mainWorktree(root);
  const dirty = cwd => Boolean(git(cwd,'status','--porcelain','-uall'));
  if (main && dirty(main)) throw Error('main 工作区有未提交改动，请先处理。');
  const ignoredChanges = dirty(root);
  if (ignoredChanges && !plan && !argv.includes('--committed')) {
    throw Error('有未提交改动。请先提交，或明确执行 npm run release:prod -- --committed 仅发布 HEAD。');
  }
  checkRemotes(main || root);
  checkPublish(root,sha);
  const commits = Number(git(root,'rev-list','--count',previous+'..'+sha));
  const summary = {branch,sha,previous,commits,ignoredChanges};
  console.log(JSON.stringify({mode:plan ? 'plan' : 'release',...summary}));
  if (plan) return summary;

  // Never switch, stash or commit the developer's working tree.
  const temp = main ? null : fs.mkdtempSync(path.join(os.tmpdir(),'mamage-main-'));
  const cwd = main || path.join(temp,'main');
  const publisher = temp && !publish ? temporaryPublisher() : null;
  let attached = false;
  try {
    if (temp) {
      git(root,'worktree','add','--quiet',cwd,'main');
      attached = true;
    }
    const stable = id => git(cwd,'branch','--show-current') === 'main' &&
      git(cwd,'rev-parse','HEAD') === id && !dirty(cwd);
    if (!stable(previous)) throw Error('发布准备期间 main 已发生变化。');
    if (previous !== sha) git(cwd,'merge','--ff-only','--no-overwrite-ignore',sha);
    if (!stable(sha)) throw Error('main 与待发布版本不一致。');
    if (publish) return await publish(cwd,sha);
    const script = path.join(cwd,'scripts/deploy-kubernetes.cjs');
    return publisher ? await publisher.publish(script,sha) : await require(script).deploy([],sha);
  } finally {
    try {
      if (attached) git(root,'worktree','remove',cwd);
      if (temp && !fs.readdirSync(temp).length) fs.rmdirSync(temp);
    } finally { publisher?.dispose(); }
  }
}

if (require.main === module) {
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.GH_PROMPT_DISABLED = '1';
  release(path.resolve(__dirname,'..'),process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { release, checkRemotes, rejectNpmFlags };
