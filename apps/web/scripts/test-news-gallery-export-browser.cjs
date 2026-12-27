const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://news-gallery-export.fixture';
const photoPath = '/api/image/uploads/units/23/51.png';
const oldUrl = photoPath + '?ma=old';
const freshUrl = photoPath + '?ma=fresh';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aezsAAAAASUVORK5CYII=', 'base64');
let assets, entry, browser;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-gallery-export-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'news-gallery-export-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import NewsArticleEditor from './NewsArticleEditor';
        import { exportArticlePreview } from './utils/newsPreviewExport';
        import { renderNewsPreviewHtml } from './utils/newsArticlePreview';
        import { freezeContent, materializeLayout, templateLayout } from './utils/wechatWorkflow';
        import { THEME_PRESETS } from './wechat/themes';
        import { bindTabWorkspace, setToken } from './services/sessionToken';
        import './global.css';
        import './newsWriter.css';

        const headers = { 'x-mamage-unit-id': '23' };
        setToken('fixture-token');
        bindTabWorkspace(headers);
        window.switchWorkspace = () => bindTabWorkspace({ 'x-mamage-unit-id': '24' });
        const app = createAppRoot();
        function Editor() {
          const [markdown, setMarkdown] = React.useState('Synthetic paragraph.');
          const [photos, setPhotos] = React.useState([]);
          window.article = { markdown, photos, title: 'Fixture' };
          return <NewsArticleEditor markdown={markdown} onChange={setMarkdown} photos={photos} workspaceId={23}
            onPhotosAdded={items => setPhotos(items)} />;
        }
        window.startEditor = () => app.render(<Editor />);
        window.preview = (markdown, photos) => renderNewsPreviewHtml(markdown, '', photos, []);
        window.layout = article => {
          const confirmed = freezeContent(article);
          return materializeLayout(confirmed, templateLayout(confirmed.source, THEME_PRESETS.minimal)).doc
            .filter(block => block.type === 'imageCard').map(({src, photoId}) => ({src, photoId}));
        };
        window.capture = async html => {
          const article = document.querySelector('main');
          article.innerHTML = html;
          await Promise.all([...article.querySelectorAll('img')].map(img => img.decode()));
          try {
            const blob = await exportArticlePreview(article, headers, new AbortController().signal);
            return { type: blob.type, size: blob.size };
          } catch (error) { return { message: error.message }; }
        };
      ` : null,
    }],
    build: { write: false, minify: false, rolldownOptions: { input } },
  });
  assets = new Map(output.map(file => ['/' + file.fileName, file]));
  const styles = output.filter(file => file.fileName.endsWith('.css')).map(file => '<link rel="stylesheet" href="/' + file.fileName + '">');
  entry = '<!doctype html><html data-glass-fallback="true"><meta charset="utf-8">' + styles.join('') +
    '<div id="root"></div><main></main><script type="module" src="/' + output.find(file => file.isEntry).fileName + '"></script>';
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function fixture(t, mode) {
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => page.close());
  const requests = [];
  let signedUrl = oldUrl;
  let denied = false;
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: entry });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({
      contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source,
    });
    if (url.pathname === '/api/projects/list') return route.fulfill({ json: { list: [{ id: 1, projectName: 'Fixture album' }] } });
    if (url.pathname === '/api/photos') return route.fulfill({ json: { list: [{ id: 51, url: oldUrl }] } });
    if (url.pathname === '/api/photos/station-items') {
      const { photoIds } = request.postDataJSON();
      assert.equal(request.headers()['x-mamage-unit-id'], '23');
      requests.push({ kind: 'authorization', ids: photoIds });
      return route.fulfill({ json: { items: denied ? [] : [{ id: 51, url: signedUrl }] } });
    }
    if (url.pathname === '/api/ai/news/render-preview') {
      requests.push({ kind: 'server', html: request.postDataJSON().html });
      signedUrl = freshUrl;
      denied = mode === 'revoke-after-render';
      if (mode === 'switch-after-render') await page.evaluate(() => window.switchWorkspace());
      return route.fulfill({ status: 501, json: { message: 'Fixture renderer unavailable' } });
    }
    if (url.pathname === photoPath) {
      requests.push({ kind: request.resourceType(), version: url.searchParams.get('ma') });
      return route.fulfill(denied ? { status: 403 } : { contentType: 'image/png', body: png });
    }
    return route.abort();
  });
  await page.goto(origin);
  await page.waitForFunction(() => window.startEditor);
  return { page, requests, rotateSignature() { signedUrl = freshUrl; } };
}

test('handpicked photos persist a gallery ID and reselecting refreshes the same placement', async t => {
  const { page, rotateSignature, requests } = await fixture(t);
  await page.evaluate(() => window.startEditor());
  const block = page.getByRole('button', { name: '编辑第 1 个内容块', exact: true });
  const choose = async () => {
    await block.hover();
    await block.click();
    await page.getByRole('button', { name: '在下方插入图片' }).click();
    const picker = page.getByRole('dialog', { name: '选择活动照片' });
    await picker.getByRole('button', { name: /Fixture album/ }).click();
    await picker.getByRole('button', { name: '选择照片 51' }).click();
    await picker.getByRole('button', { name: '使用所选照片' }).click();
    await picker.waitFor({ state: 'hidden' });
  };
  await choose();
  const initial = await page.evaluate(() => window.article.markdown);
  assert.match(initial, /ma=old#mamage-photo=51/);
  const image = page.locator('.news-edit-photo img');
  assert.equal(await image.count(), 1);
  rotateSignature();
  await choose();
  await page.locator('.news-edit-photo img[src*="ma=fresh"]').waitFor();
  assert.equal(await image.count(), 1);
  assert.deepEqual(requests.filter(request => request.kind === 'authorization').map(request => request.ids), [[51], [51]]);
  assert.deepEqual(await page.evaluate(() => window.layout(window.article)), [{ photoId: 51, src: freshUrl + '#mamage-photo=51' }]);

  const legacy = await page.evaluate(({ oldUrl, freshUrl }) => {
    const article = { markdown: '![Caption](' + oldUrl + ')', photos: [{ id: 51, url: freshUrl }] };
    const changedVersion = { ...article, markdown: '![Kind](' + oldUrl + '&original=1)' };
    return {
      html: window.preview(article.markdown, article.photos),
      layout: window.layout(article),
      distinct: window.layout(changedVersion),
    };
  }, { oldUrl, freshUrl });
  assert.match(legacy.html, /ma=fresh#mamage-photo=51/);
  assert.deepEqual(legacy.layout, [{ photoId: 51, src: freshUrl }]);
  assert.deepEqual(legacy.distinct, [{ photoId: undefined, src: oldUrl + '&original=1' }]);
});

test('PNG refreshes the marked gallery source and checks again before local fallback', async t => {
  const { page, requests, rotateSignature } = await fixture(t, 'permit');
  rotateSignature();
  const result = await page.evaluate(url => window.capture('<img src="' + url + '#mamage-photo=51">'), oldUrl);
  assert.equal(result.type, 'image/png', result.message);
  assert.ok(result.size > 0);
  assert.deepEqual(requests.filter(request => request.kind === 'authorization').map(request => request.ids), [[51], [51]]);
  assert.match(requests.find(request => request.kind === 'server').html, /ma=fresh/);
  assert.deepEqual(requests.filter(request => request.kind === 'fetch').map(request => request.version), ['fresh']);
});

for (const marked of [true, false]) {
  test('PNG refuses decoded gallery pixels after revocation (' + (marked ? 'marked placement' : 'legacy URL') + ')', async t => {
    const { page, requests } = await fixture(t, 'revoke-after-render');
    const result = await page.evaluate(url => window.capture('<img src="' + url + '">'),
      oldUrl + (marked ? '#mamage-photo=51' : ''));
    assert.match(result.message, /第 1 张配图/);
    assert.equal(requests.some(request => request.kind === 'image' && request.version === 'old'), true);
    assert.equal(requests.filter(request => request.kind === 'authorization').length, marked ? 2 : 0);
    assert.equal(requests.filter(request => request.kind === 'fetch').length, marked ? 0 : 1);
  });
}

test('PNG discards the export when the workspace switches before fallback', async t => {
  const { page, requests } = await fixture(t, 'switch-after-render');
  const result = await page.evaluate(url => window.capture('<img src="' + url + '#mamage-photo=51">'), oldUrl);
  assert.match(result.message, /工作空间已切换/);
  assert.equal(requests.filter(request => request.kind === 'authorization').length, 1);
  assert.equal(requests.filter(request => request.kind === 'fetch').length, 0);
});
