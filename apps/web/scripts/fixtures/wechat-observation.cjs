const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { openOfflineWeb } = require('./offline-web.cjs');

const root = path.resolve(__dirname, '../..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

async function openObservationFixture(name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-' + name + '-'));
  const clean = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const { build } = await import('vite');
    const { output } = await build({
      root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
      build: { write: false, cssCodeSplit: false, rolldownOptions: { input: path.join(__dirname, name + '.jsx') } },
    });
    for (const asset of output) {
      const file = path.join(directory, asset.fileName);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, asset.code || asset.source);
    }
    const styles = output.filter(asset => asset.fileName.endsWith('.css'))
      .map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
    fs.writeFileSync(path.join(directory, 'index.html'),
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
      <div id="root"></div><script type="module" src="/${output.find(asset => asset.isEntry).fileName}"></script>`);
    const fixture = await openOfflineWeb(chromium, directory, { handleAsset: (pathname, response) => {
      if (pathname !== '/__news-qa/config') return false;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"liveRevision":false}');
      return true;
    } });
    return { ...fixture, async close() { try { await fixture.close(); } finally { clean(); } } };
  } catch (error) {
    clean();
    throw error;
  }
}

module.exports = { openObservationFixture };
