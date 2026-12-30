// Read-only operations view. Never read a release archive through the shared
// directories, open a window or use this as a substitute for deployment proof.
const {execFileSync} = require('node:child_process');
const {quote, targetOptions} = require('./deploy-kubernetes.cjs');
const {createReleaseSSH, schoolJump} = require('./release-ssh.cjs');

async function activitySummary(pool) {
  const db = await pool.getConnection();
  try {
    await db.query('START TRANSACTION READ ONLY');
    const [[row]] = await db.query(`SELECT COUNT(*) AS linked, COUNT(c.asset_id) AS archived,
      COUNT(CASE WHEN EXISTS (SELECT 1 FROM activity_article_archive_images i WHERE i.asset_id=c.asset_id) THEN 1 END) AS illustrated,
      COUNT(CASE WHEN c.partial=1 THEN 1 END) AS partial,
      COUNT(CASE WHEN c.partial=1 AND j.asset_id IS NULL THEN 1 END) AS noJob,
      COUNT(CASE WHEN j.state='blocked' THEN 1 END) AS blocked,
      GREATEST(0, CEIL((CAST(GREATEST(
        COALESCE((SELECT MAX(expires_at) FROM runtime_state WHERE namespace='activity-wechat-archive' AND state_key='restricted'),0),
        COALESCE((SELECT MAX(next_run) FROM activity_wechat_archive_jobs WHERE state='blocked'),0)
      ) AS SIGNED)-UNIX_TIMESTAMP()*1000)/60000)) AS cooldownMinutes,
      (SELECT COUNT(DISTINCT project_id) FROM activity_web_polls
        WHERE last_success >= UNIX_TIMESTAMP(NOW() - INTERVAL 1 DAY)*1000) AS searched24h
      FROM activity_assets a LEFT JOIN activity_article_archives c ON c.asset_id=a.id
      LEFT JOIN activity_wechat_archive_jobs j ON j.asset_id=a.id WHERE a.state='linked'`);
    return {...row, sha:process.env.MAMAGE_RELEASE_SHA,
      web:process.env.ACTIVITY_WEB_ENABLED === '1', intel:process.env.ACTIVITY_INTEL_ENABLED === '1',
      wechat:process.env.ACTIVITY_WECHAT_ARCHIVE_ENABLED === '1', cos:process.env.ACTIVITY_ARCHIVE_STORAGE === 'cos'};
  } finally {
    try { await db.rollback(); } finally { db.release(); await pool.end(); }
  }
}

function collect(execute = require('node:child_process').execFileSync,
  exists = file => !!require('node:fs').lstatSync(file,{throwIfNoEntry:false})) {
  const home = require('node:os').homedir();
  const busy = () => exists(home+'/mamage-deploy/kubernetes-release.lock') || exists(home+'/.mamage-release-window');
  const run = (file,args,input) => execute(file,args,{input,encoding:'utf8',timeout:15000,stdio:'pipe',maxBuffer:2*1024**2});
  const kube = (args,input) => run('sudo',['-n','k3s','kubectl','-n','mamage',...args],input);
  const observe = fn => { try { return fn(); } catch { return null; } };
  const transitioning = busy();
  const items = observe(() => JSON.parse(kube(['get','deployments','school-mamage-api','school-mamage-web','-o','json'])).items);
  const replicas = kind => observe(() => {
    const {metadata,spec,status} = items.find(row=>row.metadata.name === 'school-mamage-'+kind);
    const total = spec.replicas, ready = status.readyReplicas || 0;
    if (![total,ready].every(Number.isSafeInteger)) return null;
    return {ready,total,settled:total>0 && !metadata.deletionTimestamp && !spec.paused && !status.unavailableReplicas &&
      status.observedGeneration === metadata.generation && ready === total && status.replicas === total &&
      status.updatedReplicas === total && status.availableReplicas === total};
  });
  const sha = observe(() => {
    const version = kube(['get','configmap','school-mamage-config','-o','jsonpath={.data.MAMAGE_RELEASE_SHA}']).trim();
    return /^[a-f0-9]{40}$/.test(version) ? version : null;
  });
  const http = path => observe(() => {
    const response = run('curl',['--disable','--silent','--fail','--noproxy','*','--max-time','10','--write-out',
      '%{http_code}','--','http://10.1.131.37'+path]);
    return response.endsWith('200') && (path === '/' ? /<html\b/i.test(response) : JSON.parse(response.slice(0,-3)).status === 'ready');
  });
  const activity = observe(() => {
    const input = '(' + activitySummary.toString() + ")(require('./db').pool).then(r=>console.log(JSON.stringify(r)),()=>process.exit(1))";
    const raw = JSON.parse(kube(['exec','-i','deployment/school-mamage-api','-c','api','--','node'],input));
    const data = {sameVersion:!!sha && raw.sha === sha};
    for (const key of ['web','intel','wechat','cos']) {
      if (typeof raw[key] !== 'boolean') return null;
      data[key] = raw[key];
    }
    for (const key of ['linked','archived','illustrated','partial','blocked','noJob','cooldownMinutes','searched24h']) {
      if (!/^\d+$/.test(String(raw[key])) || !Number.isSafeInteger(Number(raw[key]))) return null;
      data[key] = Number(raw[key]);
    }
    return data;
  });
  const api = replicas('api'), web = replicas('web');
  const ready = http('/api/health/ready'), index = http('/');
  return {sha,api,web,ready,index,activity,busy:transitioning || busy()};
}

function readStatus(session) {
  const js = [activitySummary.toString(),collect.toString(),'console.log(JSON.stringify(collect()));'].join('\n');
  try {
    return JSON.parse(session.read('exec "$HOME/.local/bin/node" -e '+quote(js)));
  } catch {
    throw Error('无法读取学校运行状态，请检查 SSH 跳板与服务器连接。');
  } finally { session.close(); }
}

function exitCode(s) {
  if (s.busy) return 2;
  return s.api?.settled && s.web?.settled && s.ready && s.index && s.activity?.sameVersion ? 0 : 1;
}

function describe(s) {
  const count = v => v ? v.ready+'/'+v.total+(v.settled ? '' : '（未稳定）') : '未知';
  const lines = [
    ['服务就绪','需要检查','发布窗口或锁存在，请稍后复查'][exitCode(s)]+' · '+(s.sha || '版本未知'),
    'API '+count(s.api)+' · Web '+count(s.web)+' · 就绪检查'+(s.ready ? '通过' : '未通过')+' · 首页'+(s.index ? '正常' : '异常'),
  ];
  const a = s.activity;
  if (!a) lines.push('无法读取活动资料统计');
  else {
    if (!a.sameVersion) lines.push('API 实例与配置版本不一致');
    lines.push('已存配图 '+a.illustrated+' / '+a.linked+' 篇关联报道 · 已归档 '+a.archived+' 篇 · 归档不完整 '+a.partial+' 篇');
    lines.push('来源受限 '+a.blocked+' 篇 · 不完整且无公众号补图任务 '+a.noJob+' 篇 · 补图冷却剩余 '+a.cooldownMinutes+' 分钟');
    const flag = enabled => enabled ? '开' : '关';
    lines.push('网页检索'+flag(a.web)+' · 情报订阅'+flag(a.intel)+' · 公众号补图'+flag(a.wechat)+' · COS 归档'+flag(a.cos)+
      ' · 近 24 小时检索成功 '+a.searched24h+' 个相册');
  }
  return lines.join('\n');
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--json')) throw Error('用法 npm run release:status [-- --json]');
    const run = (cmd,argv,options)=>execFileSync(cmd,argv,{stdio:'inherit',...options});
    const result = readStatus(createReleaseSSH(targetOptions({}).host,run,schoolJump(run)));
    console.log(args.length ? JSON.stringify(result) : describe(result));
    process.exitCode = exitCode(result);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { collect, activitySummary, readStatus, describe, exitCode };
