const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');

// Verification is outside the ACL window. The only retryable operations are
// reads. In particular an ambiguous rollout result must never start a second one.
async function publishSchool({ sha, values, verifyBuild, ssh, preflight, currentRelease, verifySource,
  upload, rollout, log = console.log }) {
  const seconds = {};
  const started = Date.now();
  const token = randomBytes(16).toString('hex');
  const script = fs.readFileSync(path.join(__dirname,'school-release-window.sh'));
  const window = action => ssh('bash -s -- auto-' + action + ' ' + token,script);
  let interrupted;
  const cancel = signal => { interrupted = signal; };
  async function step(name, operation) {
    // Allow cancellation between synchronous subprocesses as well as Ctrl-C
    // delivered to the active child. Always attempt our own close.
    await setImmediate();
    if (interrupted && name !== 'close') throw Error('发布中断 ' + interrupted);
    log('[release] ' + name);
    const start = Date.now();
    try { return await operation(); }
    catch (error) { throw Error('[' + name + '] ' + error.message, {cause:error}); }
    finally { seconds[name] = (seconds[name] || 0) + (Date.now()-start)/1000; }
  }

  const build = await step('verify',verifyBuild);
  let state, failure;
  const signals = ['SIGINT','SIGTERM','SIGHUP'];
  for (const signal of signals) process.on(signal,cancel);
  try {
    await step('open',()=>window('open'));
    const checked = await step('preflight',()=>preflight(build));
    if (!values && await step('current',()=>currentRelease(build,checked))) {
      state = 'current';
    } else {
      await step('source',verifySource);
      const stageId = await step('upload',()=>upload(build,checked));
      await step('source',verifySource);
      await step('rollout',()=>rollout(build,checked,stageId));
      if (!await step('proof',()=>currentRelease(build,checked,stageId))) {
        throw Error('本次发布回执未通过复核，请先核对生产状态。');
      }
      state = 'deployed';
    }
  } catch (error) { failure = error; }
  finally {
    try { await step('close',()=>window('close')); }
    catch (error) {
      throw Error([failure?.message,error.message,'请检查远端发布锁和 ~/.mamage-release-window，核实后按文档恢复权限。']
        .filter(Boolean).join('\n'),{cause:error});
    } finally {
      // A signal received during synchronous close is delivered on the next turn.
      await setImmediate();
      for (const signal of signals) process.off(signal,cancel);
    }
  }
  if (failure) throw failure;
  if (interrupted) throw Error('发布中断 ' + interrupted + '，已核验状态 ' + state + '，请先核对回执。');
  const result = {state,sha,ciRun:build.runId,seconds,totalSeconds:(Date.now()-started)/1000};
  log(JSON.stringify(result));
  return result;
}

module.exports = { publishSchool };
