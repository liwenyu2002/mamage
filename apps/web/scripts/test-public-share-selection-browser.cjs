const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://public-share.fixture';
const album = Array.from({ length: 100 }, (_, index) => ({
  id: index + 1, title: `照片 ${index + 1}`, url: '/media/photo.svg',
}));
const unavailableVideo = { id: 1, type: 'video', thumbUrl: '/media/photo.svg' };
let bundle;
let browser;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/public-share-selection-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'public-share-selection-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import ShareView from './ShareView';
          import { usePublicShare } from './usePublicShare';
          window.untouchedPhotoReads = 0;
          function Fixture() {
            const { result } = usePublicShare('test');
            const photos = React.useMemo(() => result?.photos?.map(photo => photo.id === 99 ? {
              ...photo, get playbackUrl() { window.untouchedPhotoReads++; return photo.playbackUrl; }
            } : photo), [result?.photos]);
            return result ? <ShareView share={{ ...result, photos }} /> : null;
          }
          createRoot(document.getElementById('root')).render(<Fixture />);
        `;
      },
    }],
    build: { write: false, minify: false, rolldownOptions: { input } },
  });
  const entry = output.find(asset => asset.isEntry);
  const styles = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
  bundle = {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div><script type="module" src="/${entry.fileName}"></script>`,
    assets: new Map(output.map(asset => ['/' + asset.fileName, asset])),
  };
  browser = await chromium.launch();
});

after(async () => { await browser?.close(); });

async function scenario(run) {
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const downloads = [];
  try {
    await page.route('**/*', route => {
      const { origin: requestedOrigin, pathname, searchParams } = new URL(route.request().url());
      if (requestedOrigin !== origin) return route.abort();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: bundle.html });
      const asset = bundle.assets.get(pathname);
      if (asset) return route.fulfill({
        contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
        body: asset.code || asset.source,
      });
      if (pathname === '/api/share/test') return route.fulfill({ json: searchParams.has('cursor')
        ? { photos: [unavailableVideo, { id: 101, url: '/media/photo.svg' }], hasMore: false }
        : { photos: album, nextCursor: 'page-2', hasMore: true } });
      if (pathname === '/api/share/test/download-ticket') {
        downloads.push(route.request().postDataJSON().photoIds);
        return route.fulfill({ status: 409, json: { error: 'SHARED_MEDIA_UNAVAILABLE' } });
      }
      if (pathname === '/media/photo.svg') return route.fulfill({
        contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      });
      return route.abort();
    });
    await page.goto(origin);
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await run(page, downloads);
  } finally { await page.close(); }
}

test('勾选一项不会重新解析其他卡片的媒体', async () => {
  await scenario(async page => {
    const first = page.getByRole('checkbox', { name: '选择第 1 张照片', exact: true });
    await first.waitFor();
    await page.evaluate(() => { window.untouchedPhotoReads = 0; });
    await first.press('Space');
    await page.getByText('已选 1 项', { exact: true }).waitFor();
    assert.equal(await first.isChecked(), true);
    assert.equal(await page.evaluate(() => window.untouchedPhotoReads), 0);
  });
});

test('全选只涵盖已加载且可下载的作品，分页更新会撤销失效勾选', async () => {
  await scenario(async (page, downloads) => {
    await page.getByRole('button', { name: '全选已加载', exact: true }).click();
    await page.getByText('已选 100 项', { exact: true }).waitFor();
    await page.getByRole('button', { name: '加载更多照片', exact: true }).click();
    const updated = page.getByRole('checkbox', { name: '选择第 1 张视频', exact: true });
    await updated.waitFor();
    assert.equal(await updated.isDisabled(), true);
    assert.equal(await updated.isChecked(), false);
    assert.equal(await page.getByRole('checkbox', { name: '选择第 101 张照片', exact: true }).isChecked(), false);
    await page.getByText('已选 99 项', { exact: true }).waitFor();
    await page.getByRole('button', { name: '下载', exact: true }).click();
    await page.getByRole('alert').getByText(/部分作品暂时无法打包/).waitFor();
    assert.deepEqual(downloads, [album.slice(1).map(photo => photo.id)]);
    await page.getByRole('button', { name: '全选', exact: true }).click();
    await page.getByText('已选 100 项', { exact: true }).waitFor();
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await page.getByText('已选 0 项', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '下载', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByRole('button', { name: '查看第 2 张照片', exact: true }).click();
    await page.getByRole('dialog', { name: '照片查看器' }).getByText('2 / 101', { exact: true }).waitFor();
  });
});
