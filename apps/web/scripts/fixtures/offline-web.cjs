const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

function fixtureDist(variable) {
  return path.resolve(process.env[variable] || process.env.MAMAGE_WEB_DIST || path.join(__dirname, '../../dist'));
}

function fixtureArtifacts(name, { required = false } = {}) {
  if (!required && process.env.MAMAGE_BROWSER_QA_ARTIFACTS !== '1') return undefined;
  const temp = fs.realpathSync(os.tmpdir());
  const checkout = fs.realpathSync(path.resolve(__dirname, '../../../..'));
  if (temp === checkout || temp.startsWith(checkout + path.sep)) throw Error('Use a temporary directory outside the checkout');
  const directory = fs.mkdtempSync(path.join(temp, 'mamage-' + name + '-'));
  console.error('Fixture artifacts at ' + directory);
  return directory;
}

async function openOfflineWeb(chromium, dist, { handleAsset } = {}) {
  const root = fs.realpathSync(dist);
  const index = path.join(root, 'index.html');
  if (!fs.statSync(index).isFile() || fs.realpathSync(index) !== index) throw Error('Missing standalone fixture index in ' + root);

  let base;
  const server = http.createServer((req, res) => {
    let url, pathname;
    try {
      url = new URL(req.url, base);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }

    // The listener can also act as Chromium's proxy, with no upstream connections.
    if (url.origin !== base || url.username || url.password) { res.writeHead(403).end(); return; }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
    if (pathname.startsWith('/api/') || pathname === '/api' || pathname.split('/').some(part => part.startsWith('.'))) {
      res.writeHead(404).end(); return;
    }
    if (handleAsset?.(pathname, res)) return;

    const candidate = path.resolve(root, '.' + pathname);
    const real = candidate.startsWith(root + path.sep) && fs.existsSync(candidate) ? fs.realpathSync(candidate) : null;
    const target = real?.startsWith(root + path.sep) && fs.statSync(real).isFile() ? real
      : !path.extname(pathname) ? index : null;
    if (!target) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', mime[path.extname(target)] || 'application/octet-stream');
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(target);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  server.on('upgrade', (_req, socket) => socket.destroy());

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = 'http://127.0.0.1:' + server.address().port;
  const stop = () => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  };
  let browser;
  try {
    browser = await chromium.launch({
      proxy: { server: base, bypass: '<-loopback>' },
      args: ['--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, browser, close: async () => { try { await browser.close(); } finally { await stop(); } } };
}

module.exports = { fixtureArtifacts, fixtureDist, openOfflineWeb };
