const { pathToFileURL } = require('node:url');
const { serverRequire, webRequire, web } = require('./paths.cjs');

const origin = 'http://127.0.0.1:5188';
function localPlugin(session) {
  return {
    name: 'local-workspace', enforce: 'pre',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.headers.host !== '127.0.0.1:5188' ||
            (req.headers.origin && req.headers.origin !== origin) ||
            req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') {
          res.writeHead(403).end(); return;
        }
        if (req.url === '/__local/session') {
          if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-local-session'] !== '1') {
            res.writeHead(403).end(); return;
          }
          res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
          res.end(JSON.stringify(session()));
          return;
        }
        res.setHeader('Content-Security-Policy', "connect-src 'self' ws://127.0.0.1:5188 blob: data:; img-src 'self' blob: data:; media-src 'self' blob: data:; frame-ancestors 'none'");
        next();
      });
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace('<title>', '<title>[本地开发] ').replace('<script type="module" src="/src/index.jsx"></script>',
          `<script type="module">
            const result = await fetch('/__local/session', { method:'POST', headers:{ 'X-Local-Session':'1' } });
            if (!result.ok) throw Error('本地开发账号初始化失败');
            const session = await result.json();
            localStorage.setItem('mamage_jwt_token', session.token);
            await import('/src/index.jsx');
          </script>`);
      },
    },
  };
}

async function startWeb(env) {
  // The Vite config reads process.env and loadEnv itself. Pin every runtime endpoint.
  for (const key of Object.keys(process.env)) {
    if (/^(VITE_|MAMAGE_|WEBPACK_DEV_SERVER_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    NODE_ENV: 'development', MAMAGE_BACKEND_URL: 'http://127.0.0.1:8000',
    MAMAGE_API_BASE: '', MAMAGE_COS_BASE: '', MAMAGE_UPLOAD_API_BASE: '',
    MAMAGE_UPLOAD_LAN_BASES: '', MAMAGE_DISABLE_DIRECT_UPLOAD: '1', MAMAGE_PRODUCTION_READONLY: '0',
  });
  const { createServer } = await import(pathToFileURL(webRequire.resolve('vite')).href);
  let token, refreshAfter = 0;
  const session = () => {
    if (Date.now() >= refreshAfter) {
      token = serverRequire('jsonwebtoken').sign({ id: 1, role: 'admin' }, env.JWT_SECRET, { expiresIn: '24h' });
      refreshAfter = Date.now() + 23 * 3600000;
    }
    return { token, id: env.MAMAGE_DEV_PROFILE };
  };
  const vite = await createServer({
    root: web, envDir: false, plugins: [localPlugin(session)],
    server: { host: '127.0.0.1', port: 5188, strictPort: true, cors: false, open: false },
  });
  await vite.listen();
  return vite;
}
module.exports = { startWeb, localPlugin };
