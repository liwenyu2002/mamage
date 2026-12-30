// Read-only operations view. Never read a release archive through the shared
// directories, open a window or use this as a substitute for deployment proof.
const {execFileSync} = require('node:child_process');
const {quote, targetOptions} = require('./deploy-kubernetes.cjs');
const {createReleaseSSH, schoolJump} = require('./release-ssh.cjs');
const {maxArchiveImages} = require('../apps/server/lib/activity_article_limits');

async function activitySummary(pool, env = process.env, load = require) {
  let db;
  try {
    db = await pool.getConnection();
    await db.query('START TRANSACTION READ ONLY');
    const now = Date.now();
    const knownImage = "CAST(image.kind AS BINARY)='image' AND TRIM(image.url)<>''";
    const atLimit = `a.saved=${maxArchiveImages} AND a.missing>0`;
    // A superseded edition still contributes to the totals, but not to the explanation.
    const capped = `${atLimit} AND (a.article_id IS NULL OR a.revision_id=m.current_revision_id)
        AND (ir.asset_id IS NULL OR ir.version=i.version)`;
    // Jobs belong to one approval, but even a superseded block pauses the queue.
    // Count each reading copy once, including legacy image-only and missing-image copies.
    const [[row]] = await db.query(`SELECT COUNT(*) AS linked, COUNT(a.asset_id) AS archived,
      COUNT(CASE WHEN a.saved>0 THEN 1 END) AS illustrated,
      COUNT(CASE WHEN a.incomplete THEN 1 END) AS partial,
      COUNT(CASE WHEN a.incomplete AND a.saved=0 THEN 1 END) AS noImage,
      COALESCE(SUM(a.missing),0) AS missingImages,
      COALESCE(SUM(CASE WHEN ${capped} THEN a.missing END),0) AS cappedImages,
      COUNT(CASE WHEN ${capped} THEN 1 END) AS cappedArticles,
      COUNT(CASE WHEN a.incomplete AND j.asset_id IS NULL THEN 1 END) AS noJob,
      COUNT(CASE WHEN j.state='blocked' AND j.next_run>? THEN 1 END) AS blocked,
      GREATEST(0, CEIL((CAST(GREATEST(
        COALESCE((SELECT MAX(expires_at) FROM runtime_state WHERE namespace='activity-wechat-archive' AND state_key='restricted'),0),
        COALESCE((SELECT MAX(next_run) FROM activity_wechat_archive_jobs WHERE state='blocked'),0)
      ) AS SIGNED)-?)/60000e0)) AS cooldownMinutes,
      (SELECT COUNT(DISTINCT project_id) FROM activity_web_polls WHERE last_success BETWEEN ? AND ?) AS searched24h
      FROM (
        SELECT a.id,a.event_id,a.article_id,a.revision_id,c.asset_id,COUNT(DISTINCT p.image_key) AS saved,
          COUNT(DISTINCT CASE WHEN ${knownImage} AND p.image_key IS NULL
            THEN SHA2(image.url,256) END) AS missing,
          c.partial=1 OR MAX(CAST(image.kind AS BINARY)='image' AND p.image_key IS NULL)
            OR MIN(CAST(image.kind AS BINARY)='image' AND COALESCE(image.alt,'')='') AS incomplete
        FROM activity_assets a LEFT JOIN activity_article_archives c ON c.asset_id=a.id
        LEFT JOIN JSON_TABLE(COALESCE(c.blocks,JSON_ARRAY()), '$[*]' COLUMNS (
          kind VARCHAR(24) PATH '$.type', url TEXT PATH '$.url', alt TEXT PATH '$.alt'
        )) AS image ON TRUE
        LEFT JOIN activity_article_archive_images p ON p.asset_id=c.asset_id
          AND ${knownImage} AND p.image_key=SHA2(image.url,256)
        WHERE a.state='linked' GROUP BY a.id,a.event_id,a.article_id,a.revision_id,c.asset_id,c.partial
      ) AS a
      LEFT JOIN activity_events e ON ${atLimit} AND e.id=a.event_id
      LEFT JOIN wechat_monitor_articles m ON m.id=a.article_id AND m.scope_key=e.scope_key
      LEFT JOIN activity_intel_reviews ir ON ${atLimit} AND ir.asset_id=a.id
      LEFT JOIN activity_intel_articles i ON i.id=ir.intel_id AND i.scope_key=e.scope_key
      LEFT JOIN activity_wechat_archive_jobs j ON j.asset_id=a.id AND j.approval_id=(
        SELECT CASE WHEN h.action='linked' THEN h.id END FROM activity_history h
        WHERE h.event_id=a.event_id AND h.asset_id=a.id AND h.action IN ('linked','pending','excluded')
        ORDER BY h.id DESC LIMIT 1)`, [now,now,now-86400000,now]);
    const feeds = env.ACTIVITY_INTEL_ENABLED === '1' ? load('./lib/activity_intel_config').configuredFeeds(env) : new Map();
    const minutes = Number(env.ACTIVITY_INTEL_INTERVAL_MINUTES || 60);
    return {...row, sha:env.MAMAGE_RELEASE_SHA,
      web:env.ACTIVITY_WEB_ENABLED === '1' && load('./lib/activity_web_config').configuredWebScopes(env).size > 0,
      intel:feeds.size > 0 && Number.isInteger(minutes) && minutes >= 15 && minutes <= 1440,
      wechat:!env.MAMAGE_DEV_SOCKET && env.ACTIVITY_WECHAT_ARCHIVE_ENABLED === '1' &&
        [...feeds.values()].some(sources => [...sources.values()].some(feed => feed.kind === 'wechat')),
      cos:!env.MAMAGE_DEV_SOCKET && env.ACTIVITY_ARCHIVE_STORAGE === 'cos'};
  } finally {
    try { await db?.rollback(); } finally { db?.release(); await pool.end(); }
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
    // Older releases predate the lightweight policy module. Do not initialize the image processor here.
    const policy = "const maxArchiveImages = require('node:fs').existsSync('./lib/activity_article_limits.js')" +
      " ? require('./lib/activity_article_limits').maxArchiveImages : " + maxArchiveImages + ";\n";
    const input = policy + '(' + activitySummary.toString() + ")(require('./db').pool).then(r=>console.log(JSON.stringify(r)),()=>process.exit(1))";
    const raw = JSON.parse(kube(['exec','-i','deployment/school-mamage-api','-c','api','--','node'],input));
    const data = {sameVersion:!!sha && raw.sha === sha};
    for (const key of ['web','intel','wechat','cos']) {
      if (typeof raw[key] !== 'boolean') return null;
      data[key] = raw[key];
    }
    for (const key of ['linked','archived','illustrated','partial','noImage','missingImages',
      'cappedImages','cappedArticles','blocked','noJob','cooldownMinutes','searched24h']) {
      if (!['number','string'].includes(typeof raw[key]) || !/^\d+$/.test(raw[key]) || !Number.isSafeInteger(Number(raw[key]))) return null;
      data[key] = Number(raw[key]);
    }
    if (data.archived > data.linked || data.illustrated > data.archived || data.partial > data.archived ||
        data.noImage > data.partial || data.noImage > data.archived-data.illustrated ||
        data.partial-data.noImage > data.illustrated || data.cappedArticles > data.partial-data.noImage ||
        data.cappedImages > data.missingImages || data.cappedArticles > data.cappedImages ||
        (data.cappedImages > 0 && !data.cappedArticles) ||
        data.noJob > data.partial || data.blocked > data.linked) return null;
    return data;
  });
  const api = replicas('api'), web = replicas('web');
  const ready = http('/api/health/ready'), index = http('/');
  return {sha,api,web,ready,index,activity,busy:transitioning || busy()};
}

function readStatus(session) {
  const js = ['const maxArchiveImages = '+maxArchiveImages+';',activitySummary.toString(),collect.toString(),
    'console.log(JSON.stringify(collect()));'].join('\n');
  try {
    const status = JSON.parse(session.read('exec "$HOME/.local/bin/node" -e '+quote(js)));
    if (typeof status?.busy !== 'boolean' || ![status.ready,status.index].every(v => v === null || typeof v === 'boolean') ||
        ![status.api,status.web].every(v => v === null || typeof v?.settled === 'boolean') ||
        !(status.activity === null || typeof status.activity?.sameVersion === 'boolean')) throw Error('Invalid status');
    return status;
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
    if (!a.sameVersion) lines.push(s.sha ? 'API 实例与配置版本不一致' : '无法核对 API 实例与配置版本');
    lines.push('已存配图 '+a.illustrated+' / '+a.linked+' 篇关联报道 · 已归档 '+a.archived+' 篇 · 未归档 '+(a.linked-a.archived)+' 篇 · 归档不完整 '+a.partial+' 篇');
    if (a.partial) lines.push('不完整归档中，未存图 '+a.noImage+' 篇 · 已有配图 '+(a.partial-a.noImage)+' 篇 · 已知图位缺少 '+a.missingImages+' 张'+
      (a.sameVersion && a.cappedImages ? '，其中因达到单篇张数上限未存 '+a.cappedImages+' 张（'+a.cappedArticles+' 篇）' : ''));
    lines.push('本次确认仍受限 '+a.blocked+' 篇 · 归档不完整且本次确认无公众号补图任务 '+a.noJob+' 篇 · 补图队列冷却剩余 '+a.cooldownMinutes+' 分钟');
    const flag = enabled => enabled ? '开' : '关';
    lines.push('任务配置 · 网页检索'+flag(a.web)+' · 情报订阅'+flag(a.intel)+' · 公众号补图'+flag(a.wechat)+' · COS 归档'+flag(a.cos)+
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
