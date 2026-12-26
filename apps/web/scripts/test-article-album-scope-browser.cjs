const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

test('only the acknowledged suggestion version in the current workspace stays hidden', async t => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/article-album-scope-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'article-album-scope-fixture',
      resolveId: id => id === input ? input : undefined,
      load: id => id === input ? `
        import React from 'react';
        import {createRoot} from 'react-dom/client';
        import Suggestions, {useArticleAlbums} from './ArticleAlbumSuggestions';
        import {bindTabWorkspace, setToken} from './services/sessionToken';
        import {setStationUser} from './services/transferStore';
        function View() {
          const albums = useArticleAlbums(1, true, [{id:71}]);
          window.refreshSuggestions = albums?.refresh;
          return albums && <Suggestions albums={albums} assetId={71} />;
        }
        setToken('synthetic-session');
        const app = createRoot(document.getElementById('root'));
        window.showWorkspace = id => {
          bindTabWorkspace({'x-mamage-unit-id': String(id)});
          setStationUser(7, {organizationId: 10, unitId: id});
          app.render(<View />);
        };
        window.showWorkspace(20);
      ` : undefined,
    }],
    build: { write: false, rolldownOptions: { input } },
  });
  const files = new Map(output.map(asset => ['/' + asset.fileName, asset]));
  const styles = output.filter(asset => asset.fileName.endsWith('.css')).map(asset =>
    '<link rel="stylesheet" href="/' + asset.fileName + '">').join('');
  const html = '<!doctype html>' + styles + '<div id="root"></div><script type="module" src="/' +
    output.find(asset => asset.isEntry).fileName + '"></script>';
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const origin = 'http://article-album-scope.fixture';
  let version = 'v1', includeNewAlbum = false;
  const requests = [];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const asset = files.get(url.pathname);
    if (asset) return route.fulfill({
      contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source,
    });
    const unit = request.headers()['x-mamage-unit-id'];
    requests.push([request.method(), unit]);
    if (url.pathname.endsWith('/article-albums')) return route.fulfill({ json: {
      scope: '10:' + unit, pending: false, suggestions: [
        { assetId: 71, projectId: 2, count: 0, version, title: '候选 ' + unit + ' ' + version },
        ...(includeNewAlbum ? [{ assetId: 71, projectId: 3, count: 0, version: 'new-album', title: '新加入的相册' }] : []),
      ],
    } });
    if (url.pathname.endsWith('/related-albums')) return route.fulfill({ json: { ok: true } });
    return route.abort();
  });
  await page.goto(origin);
  const candidate = (unit, version) => page.getByRole('group', { name: '候选 ' + unit + ' ' + version });
  const ignore = () => page.getByRole('button', { name: '忽略', exact: true }).click();
  await candidate(20, 'v1').waitFor();
  await ignore();
  await page.getByText('已忽略建议', { exact: true }).waitFor();
  const echoed = page.waitForResponse(response => response.url().endsWith('/article-albums'));
  await page.evaluate(() => window.refreshSuggestions());
  await echoed;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await candidate(20, 'v1').count(), 0);

  version = 'v2';
  includeNewAlbum = true;
  const reads = requests.length;
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(requests.length, reads, 'a completed scan does not resume on visibility changes');
  await page.getByRole('button', { name: '刷新相关相册建议', exact: true }).click();
  await candidate(20, 'v2').waitFor();
  await page.getByRole('button', { name: '另有 1 本', exact: true }).click();
  await page.getByRole('group', { name: '新加入的相册' }).waitFor();
  await candidate(20, 'v2').getByRole('button', { name: '忽略', exact: true }).click();
  await page.getByText('已忽略建议', { exact: true }).waitFor();
  await page.evaluate(() => window.showWorkspace(30));
  await candidate(30, 'v2').waitFor();
  assert.equal(await candidate(20, 'v2').count(), 0);
  assert.ok(requests.some(([method, unit]) => method === 'GET' && unit === '30'));
  assert.deepEqual(requests.filter(([method]) => method === 'POST'), [['POST', '20'], ['POST', '20']]);
});
