// backend/app.js锛堝畬鏁寸ず渚嬶級
// Load local .env. Fill variables that PM2 may have injected as empty strings.
try {
  const dotenvResult = require('dotenv').config();
  if (dotenvResult && dotenvResult.parsed) {
    for (const [key, value] of Object.entries(dotenvResult.parsed)) {
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = value;
      }
    }
  }
} catch (e) { }
// 涓存椂璋冭瘯锛氬 process.exit 杩涜杞婚噺鍖呰锛屾墦鍗拌皟鐢ㄦ爤浠ュ畾浣嶈皝瑙﹀彂浜嗛€€鍑恒€?// 璋冭瘯瀹屾垚鍚庝細绉婚櫎姝や唬鐮併€?// (Removed temporary process.exit wrapper used for debugging)
// Load local .env in development (optional). Ensure .env is in .gitignore.

// 鍦ㄥ簲鐢ㄥ惎鍔ㄥ墠楠岃瘉鐜鍙橀噺
const { validateEnvironment } = require('./lib/validateEnv');
try {
  validateEnvironment(true); // true 琛ㄧず寮€鍚弗鏍兼ā寮忥紙鎺ㄨ崘閰嶇疆涔熶細妫€鏌ワ級
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// (Removed temporary exit/signal debug handlers)
// Validate AI keys/models on startup and print concise status
const { validateAll } = require('./lib/validateAi');
const { eventLoopMonitor } = require('./lib/event_loop_monitor');

async function runStartupValidations() {
  try {
    const res = await validateAll();
    if (res.text) {
      if (res.text.ok) console.log('鉁?Text AI key & model validated');
      else console.log('鈿狅笍 Text AI validation:', res.text.reason);
    }
    if (res.vision) {
      if (res.vision.ok) console.log(`鉁?Vision AI validated (${res.vision.provider || 'unknown'}${res.vision.model ? `/${res.vision.model}` : ''})`);
      else console.log('鈿狅笍 Vision AI validation:', res.vision.reason);
    }
  } catch (e) {
    console.error('AI validation failed:', e && e.stack ? e.stack : e);
  }
}

const express = require('express');
const projectsRouter = require('./routes/projects');
const photosRouter = require('./routes/photos');
const uploadRouter = require('./routes/upload');
const usersRouter = require('./routes/users');
const aiNewsRouter = require('./routes/ai_news');
const aiVideoRouter = require('./routes/ai_video');
const videoProjectsRouter = require('./routes/video_projects');
const orgsRouter = require('./routes/organizations');
const workspacesRouter = require('./routes/workspaces');
const shareRouter = require('./routes/share');
const internalSharesRouter = require('./routes/internal_shares');
const similarityRouter = require('./routes/similarity_groups');
const facesRouter = require('./routes/faces');
const imageProxyRouter = require('./routes/image_proxy');
const wxImageProxyRouter = require('./routes/wx_image_proxy');
const wechatStyleRouter = require('./routes/wechat_style');
const wechatPreviewRouter = require('./routes/wechat_preview');
const wechatCompositionsRouter = require('./routes/wechat_compositions');
const userFavoritesRouter = require('./routes/user_favorites');
const externalImportsRouter = require('./routes/external_imports');
const { searchRequestLogTarget, startSearchTelemetry, stopSearchTelemetry } = require('./lib/search_telemetry');
const { createRuntimeLifecycle, bounded } = require('./lib/runtime_lifecycle');
const { pool } = require('./db');
const { coordinator, distributed } = require('./lib/distributed_runtime');
const operationsRouter = require('./routes/operations');
let operationsMonitor = null;
require('./lib/search_visual_worker');
if (distributed()) {
  require('./lib/ai_tags_worker');
  require('./lib/face_auto_worker');
}
const requeueTimers = [];
const runtime = createRuntimeLifecycle({
  checkReady: async () => {
    await pool.query({ sql: 'SELECT 1 AS ready', timeout: 2000 });
    if (distributed()) await coordinator.ready();
  },
  readyTimeoutMs: 2500,
  shutdownTimeoutMs: bounded(process.env.SHUTDOWN_TIMEOUT_MS, 55000, 1000, 600000),
  stopWork: async () => {
    await operationsMonitor?.stop();
    if (distributed()) await coordinator.stopDispatch();
    requeueTimers.forEach(timer => { clearTimeout(timer); clearInterval(timer); });
    await Promise.all([
      require('./lib/activity_photo_worker').stop(),
      ...['organization_copy_worker', 'external_import_worker', 'ai_job_worker', 'ai_tags_worker', 'face_auto_worker', 'image_similarity', 'search_visual_worker', 'wechat_monitor_worker', 'activity_intel_worker', 'activity_web_worker']
        .map(name => require(`./lib/${name}`).stop()),
      uploadRouter.stopBackgroundTasks(), videoProjectsRouter.stopBackgroundTasks(), photosRouter.stopBackgroundTasks(),
    ]);
    if (distributed()) await coordinator.stop();
  },
  closeDependencies: async () => { await stopSearchTelemetry(); await pool.end(); },
});
runtime.installSignals();

const app = express();
app.use('/api/integrations/iam', require('./routes/iam_push'));

// 9mb：给 JSON 包裹开销（字段名/引号/花括号等）留余量，让路由自身的内容上限校验真正能命中，
// 而不是被这里的通用限制提前拦截掉（body-parser 超限直接抛 Express 内置 413，绕过路由的
// 自定义错误结构）。目前最大的内容上限来自 /api/wechat-compositions 的 doc（8MB，画布整篇
// DocBlock[] 快照，raw 块可能含图片编辑器导出的 data URL）；/api/wechat-preview 的 2MB html
// 上限同样在此范围内。
app.use(express.json({ limit: '9mb' }));
app.use(express.urlencoded({ extended: true, limit: '9mb' }));

// ============ CORS ============
const configuredCorsOrigins = String(process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const defaultCorsOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5188',
  'http://127.0.0.1:5188',
  'http://10.100.65.147:3000',
  'http://10.100.83.67:3000',
  'https://mamage.wenyuli.site',
  'https://lan.mamage.wenyuli.site',
  'https://lan.mamage.wenyuli.site:3443',
  'http://mamage.wenyuli.site',
];
const allowedCorsOrigins = new Set(configuredCorsOrigins.length
  ? configuredCorsOrigins
  : defaultCorsOrigins);
app.use((req, res, next) => {
  const origin = req.get('origin');
  const originAllowed = origin && allowedCorsOrigins.has(origin);
  if (originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Mamage-Unit-Id,X-Requested-With,Range,If-None-Match,If-Modified-Since');
  if (req.method === 'OPTIONS') {
    return originAllowed || !origin ? res.status(204).end() : res.status(403).end();
  }
  next();
});

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.get('/api/health/live', (req, res) => res.json({ status: 'ok' }));
app.get('/api/health/ready', async (req, res) => {
  const ready = await runtime.ready();
  res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not-ready' });
});
app.use((req, res, next) => {
  if (!runtime.isDraining()) return next();
  res.set('Retry-After', '5').status(503).json({ error: 'SERVER_DRAINING' });
});

// ============ /uploads 闈欐€佹枃浠讹紙浣犲師鏉ョ殑閫昏緫锛?============
const keys = require('./config/keys');
const { uploadRoot: staticUploadsDir } = require('./lib/photo_files');

app.use('/api/image', imageProxyRouter);
app.use('/api/wx-img', wxImageProxyRouter);
const storage = require('./lib/cos_storage');
app.use('/uploads', require('./lib/legacy_media_guard').createLegacyMediaGuard({
  normalizeKey: storage.keyFromUrlOrPath,
  isSafeKey: storage.isSafeKey,
  authorizeMediaKey: require('./lib/media_access').authorizeMediaKey,
}), express.static(staticUploadsDir, { dotfiles: 'deny' }));
// ============ 鏃ュ織 ============
// Machine clients have independent read grants and never use a browser session.
// Mount before the general URL logger so search terms stay out of access logs.
app.use('/api/integrations/library/v1', require('./routes/library'));
app.use((req, res, next) => {
  if (process.env.REQUEST_LOGS !== '0') console.log(`${req.method} ${searchRequestLogTarget(req)}`);
  next();
});
const collegeWindow = require('./routes/college_window').createCollegeWindow();
app.use(require('./lib/college_window_policy').DELIVERY_PATH, collegeWindow.delivery);
app.use(require('./lib/college_window_policy').PUBLIC_IMAGE_PATH, collegeWindow.publicImages);
app.use('/api/auth/iam', require('./routes/auth_iam'));
app.use('/api/auth/oidc', require('./routes/auth_oidc'));
app.use('/api', require('./lib/iam_account_guard').bearerGuard(keys.JWT_SECRET));
app.use('/api', require('./lib/oidc_assignment_guard').createOidcAssignmentGuard({ secret: keys.JWT_SECRET }));

// ============ API 璺敱 ============
app.use('/api/projects', projectsRouter);
app.use('/api/photos', photosRouter);
app.use('/api/upload', uploadRouter);
app.use('/api/external-imports', externalImportsRouter);
app.use('/api/users', usersRouter);
app.use('/api/college-window', collegeWindow.manage);
app.use('/api/operations', operationsRouter);
app.use('/api/ai/news', aiNewsRouter);
app.use('/api/ai/video', aiVideoRouter);
app.use('/api/video-projects', videoProjectsRouter);
app.use('/api/wechat-style', wechatStyleRouter);
app.use('/api/wechat-preview', wechatPreviewRouter);
app.use('/api/wechat-compositions', wechatCompositionsRouter);
app.use('/api/wechat-monitor', require('./routes/wechat_monitor'));
app.use('/api/activity-assets', require('./routes/activity_assets'));
app.use('/api/favorites', userFavoritesRouter);
app.use('/api/organizations', orgsRouter);
app.use('/api/workspaces', workspacesRouter);
app.use('/api/album-desktop', require('./routes/album_desktop'));
app.use('/api/auth', require('./routes/auth_dingtalk'));
app.use('/api/network', require('./routes/network'));
app.use('/api/share', shareRouter);
app.use('/api/internal-shares', internalSharesRouter);
app.use('/api/folder-shares', require('./routes/folder_shares'));
app.use('/api/similarity', similarityRouter);
app.use('/api', facesRouter);

// 不暴露实现框架；未匹配的 /api 路径回 JSON 404 而非 Express 默认文本页。
// 必须挂在所有 /api 路由（含 facesRouter 和 /api/health）之后，否则会截胡。
app.disable('x-powered-by');
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', path: req.originalUrl });
});

app.get('/', (req, res) => {
  res.type('html').send(
    "<!doctype html><html><head><meta charset='utf-8'><title>MaMage API</title></head><body><h1>MaMage API Server</h1><p>This backend serves API only.</p><p>Health: <a href='/api/health'>/api/health</a></p></body></html>"
  );
});
// ============ 鍚姩鏈嶅姟 ============
const PORT = Number(process.env.PORT || 8000);

// 发布切换瞬间 MySQL Service 可能短暂拒绝连接；启动期重试几次，避免无谓的容器重启。
async function readyWithRetry(attempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try { await coordinator.ready(); return; }
    catch (error) {
      const transient = ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST'].includes(error.code);
      if (!transient || attempt >= attempts) throw error;
      console.warn(`[runtime] database not ready (${error.code}), retry ${attempt}/${attempts}`);
      await new Promise(resolve => setTimeout(resolve, Math.min(attempt * 1000, 5000)));
    }
  }
}

async function startup() {
  // 事件循环卡顿观测：长同步任务会同时拖慢健康检查，先留证据再谈要不要拆线程。
  eventLoopMonitor({ logger: console }).start();
  if (distributed()) await readyWithRetry();
  const server = app.listen(PORT, () => {
    runtime.markStarted(server);
    console.log(`API server listening on http://localhost:${PORT}`);
    // Provider availability must not block serving the non-AI parts of the application.
    if (process.env.AI_VALIDATE_ON_STARTUP === '1') void runStartupValidations();
  });
  server.on('error', () => { void runtime.shutdown('listen-error', 1); });

  if (distributed()) coordinator.start({ onLeader: async () => {
    startBackgroundWorkers();
    await uploadRouter.startSharedCleanup();
    await videoProjectsRouter.startSharedCleanup();
    await videoProjectsRouter.recoverInterruptedRenders();
    await photosRouter.recoverSharedJobs();
  } });
  else startBackgroundWorkers();
  startSearchTelemetry();
  // 预热相册桌面用到的 photos 聚合与封面窗口查询，避免进程重启后第一个用户落在冷缓存上。
  void (async () => {
    try {
      const { pool } = require('./db');
      await pool.query('SELECT project_id, COUNT(*) FROM photos GROUP BY project_id LIMIT 1');
      await pool.query(`SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC, id DESC) rn FROM photos) t WHERE rn = 1 LIMIT 1`);
    } catch { /* 预热失败不影响启动 */ }
  })();
  if (process.env.OPERATIONS_MONITOR_ENABLED === '1') {
    operationsMonitor = require('./lib/operations_status').startOperationsMonitor({ status: operationsRouter.status,
      pool, isLeader: () => !distributed() || coordinator.isLeader() });
  }
  return server;
}

function startBackgroundWorkers() {
  require('./lib/organization_copy_worker').start();
  require('./lib/external_import_worker').start();
  require('./lib/ai_job_worker').start();
  require('./lib/wechat_monitor_worker').start();
  require('./lib/activity_intel_worker').start(() => !distributed() || coordinator.isLeader());
  require('./lib/activity_web_worker').start(() => !distributed() || coordinator.isLeader());
  require('./lib/activity_photo_worker').start(() => !distributed() || coordinator.isLeader());
  require('./lib/face_auto_worker').start();

  // AI 打标队列是纯内存的：重启后把 pending/running 孤儿重新入队。
  // 延迟执行避开启动高峰；AI_REQUEUE_ON_BOOT=0 可关闭。
  if (String(process.env.AI_REQUEUE_ON_BOOT || '1') !== '0') {
    requeueTimers.push(setTimeout(() => {
      try {
        require('./lib/ai_tags_worker').requeueStuckPhotos({ limit: Number(process.env.AI_REQUEUE_LIMIT) || 200 });
      } catch (e) {
        console.warn('AI requeue on boot failed:', e && e.message ? e.message : e);
      }
    }, 15000));

    // 运行中的服务也要兜底扫描：上传过程中短暂重启、内存队列异常或模型断连后，
    // 遗留的 pending/running 任务能自行回到队列，不必等待下一次部署重启。
    const requeueIntervalMs = Math.max(30000, Math.min(3600000, Number(process.env.AI_REQUEUE_INTERVAL_MS) || 120000));
    const requeueTimer = setInterval(() => {
      try {
        require('./lib/ai_tags_worker').requeueStuckPhotos({ limit: Number(process.env.AI_REQUEUE_LIMIT) || 200 });
      } catch (e) {
        console.warn('AI periodic requeue failed:', e && e.message ? e.message : e);
      }
    }, requeueIntervalMs);
    if (typeof requeueTimer.unref === 'function') requeueTimer.unref();
    requeueTimers.push(requeueTimer);
  }
}

if (require.main === module) startup().catch(error => {
  console.error('[runtime] startup failed:', error?.stack || error);
  void runtime.shutdown('startup-error', 1);
});
module.exports = { app, startup, runtime };
