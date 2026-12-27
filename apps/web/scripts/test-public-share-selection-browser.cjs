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
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});

after(async () => { await browser?.close(); });

async function scenario(run, { remainingSeconds, onTicket, onPhotoCheck, largeAlbum = false, folder = false } = {}) {
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const downloads = [];
  try {
    await page.route('**/*', async route => {
      const { origin: requestedOrigin, pathname, searchParams } = new URL(route.request().url());
      if (requestedOrigin !== origin) return route.abort();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: bundle.html });
      const asset = bundle.assets.get(pathname);
      if (asset) return route.fulfill({
        contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
        body: asset.code || asset.source,
      });
      if (pathname === '/api/share/test') {
        if (onPhotoCheck && searchParams.has('photoId')) {
          return route.fulfill(onPhotoCheck(Number(searchParams.get('photoId'))));
        }
        if (folder && !searchParams.has('projectId')) return route.fulfill({ json: {
          folder: {
            public: true, share: { folderId: 'root', mode: 'read' },
            groups: [{ id: 'root', name: '夹具文件夹', projectIds: [76] }],
            albums: [{ id: 76, name: '夹具相册', count: album.length }],
          },
        } });
        if (largeAlbum) {
          const offset = Number(searchParams.get('cursor')) || 0;
          const next = Math.min(offset + 200, 1001);
          return route.fulfill({ json: {
            photos: Array.from({ length: next - offset }, (_, i) => ({ id: offset + i + 1, url: '/media/photo.svg' })),
            limit: 200, hasMore: next < 1001, nextCursor: String(next),
          } });
        }
        return route.fulfill({ json: searchParams.has('cursor')
          ? { photos: [unavailableVideo, { id: 101, url: '/media/photo.svg' }], hasMore: false }
          : { photos: album, nextCursor: 'page-2', hasMore: true, remainingSeconds, ...(folder ? { projectId: 76 } : {}) } });
      }
      if (pathname === '/api/share/test/download-ticket') {
        downloads.push(route.request().postDataJSON().photoIds);
        if (onTicket) {
          const response = await onTicket(downloads.at(-1));
          return (response ? route.fulfill(response) : route.abort('failed')).catch(() => {});
        }
        return route.fulfill({ status: 409, json: { error: 'SHARED_MEDIA_UNAVAILABLE' } });
      }
      if (pathname === '/media/photo.svg') return route.fulfill({
        contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      });
      return route.abort();
    });
    await page.goto(origin);
    if (folder) await page.getByRole('button', { name: '进入相册 夹具相册', exact: true }).click();
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await run(page, downloads);
  } finally { await page.close(); }
}

test('a failed selection recheck keeps every original ID and does not start a partial download', async () => {
  let failed = true;
  await scenario(async (page, downloads) => {
    for (const id of [1, 2, 3]) await page.getByRole('checkbox', { name: `选择第 ${id} 张照片`, exact: true }).click();
    const download = page.getByRole('button', { name: '下载', exact: true });
    await page.evaluate(() => {
      HTMLAnchorElement.prototype.click = function () { window.lastHandoff = this.href; };
    });
    await download.click();
    await page.getByRole('alert').getByText(/已保留原选择/).waitFor();
    await page.getByText('已选 3 项', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: '选择第 1 张照片', exact: true }).isChecked(), true);
    assert.equal(await page.evaluate(() => window.lastHandoff), undefined);
    failed = false;
    await download.click();
    await page.getByRole('alert').getByText(/已保留其余 2 项/).waitFor();
    await page.getByText('已选 2 项', { exact: true }).waitFor();
    assert.deepEqual(downloads, [[1, 2, 3], [1, 2, 3]]);
    assert.equal(await page.evaluate(() => window.lastHandoff), undefined);
    await download.click();
    await page.waitForFunction(() => window.lastHandoff?.endsWith('ticket=rechecked'));
    assert.deepEqual(downloads, [[1, 2, 3], [1, 2, 3], [2, 3]]);
  }, {
    onTicket: ids => ids.includes(1) ? { status: 404, json: { error: 'PHOTO_NOT_FOUND' } } : { json: { ticket: 'rechecked' } },
    onPhotoCheck: id => id === 2 && failed ? { status: 503, json: {} }
      : { json: { photos: id === 1 ? [] : [album[id - 1]] } },
  });
});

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

test('分享在出票前过期会取消请求并阻止下载交接', async () => {
  const ticket = Promise.withResolvers();
  const requested = Promise.withResolvers();
  try {
    await scenario(async page => {
      await page.evaluate(() => {
        window.handoffs = [];
        HTMLAnchorElement.prototype.click = function () { window.handoffs.push(this.href); };
      });
      await page.getByRole('button', { name: '全选已加载', exact: true }).click();
      await page.getByRole('button', { name: '下载', exact: true }).click();
      await requested.promise;
      const failed = page.waitForEvent('requestfailed', { predicate: req => req.url().endsWith('/download-ticket') });
      await page.evaluate(() => {
        const now = Date.now();
        Date.now = () => now + 120000;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.getByRole('heading', { name: '分享链接已失效', exact: true }).waitFor();
      await failed;
      ticket.resolve('late-ticket');
      assert.deepEqual(await page.evaluate(() => window.handoffs), []);
    }, { remainingSeconds: 60, onTicket: async () => { requested.resolve(); return { json: { ticket: await ticket.promise } }; } });
  } finally { ticket.resolve('late-ticket'); }
});

for (const [code, message, folder] of [
  ['REVOKED', '分享者已撤销链接。', true],
  ['EXPIRED', '分享链接已过期。', false],
]) {
  test(`网络故障可重试，出票确认 ${code} 后停止显示分享`, async () => {
    let attempts = 0;
    await scenario(async (page, downloads) => {
      await page.getByRole('button', { name: '全选已加载', exact: true }).click();
      const download = page.getByRole('button', { name: '下载', exact: true });
      await download.click();
      await page.getByRole('alert').getByText(folder ? /暂时无法下载，请重试/ : /网络连接失败，请稍后重试/).waitFor();
      await page.getByText('已选 100 项', { exact: true }).waitFor();
      await download.click();
      await page.getByText(message, { exact: true }).waitFor();
      assert.equal(await page.getByRole('checkbox').count(), 0);
      assert.equal(await download.count(), 0);
      assert.equal(await page.getByRole('button', { name: '拍照找我' }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '加载更多照片' }).count(), 0);
      if (folder) {
        await page.goBack();
        await page.getByText(message, { exact: true }).waitFor();
        assert.equal(await page.getByRole('region', { name: '共享文件夹内容' }).count(), 0);
      }
      assert.equal(downloads.length, 2);
    }, { folder, onTicket: () => {
      if (++attempts === 1) return folder ? { status: 503, json: {} } : null;
      return { status: 410, json: { error: code } };
    } });
  });
}

test('完整保留超限全选，改到 1000 项后按原顺序出票', async () => {
  await scenario(async (page, downloads) => {
    const more = page.getByRole('button', { name: '加载更多照片', exact: true });
    for (const count of [400, 600, 800, 1000, 1001]) {
      await more.click();
      await page.waitForFunction(count => document.querySelectorAll('.share-photo').length === count, count);
    }
    await page.getByRole('button', { name: '全选', exact: true }).click();
    await page.getByText('已选 1001 项', { exact: true }).waitFor();
    const alert = page.getByRole('alert').getByText(/一次最多下载 1000 项/);
    await alert.waitFor();
    const download = page.getByRole('button', { name: '下载', exact: true });
    assert.equal(await download.isDisabled(), true);
    assert.deepEqual(downloads, []);
    await page.getByRole('checkbox', { name: '选择第 1 张照片', exact: true }).click();
    await page.getByText('已选 1000 项', { exact: true }).waitFor();
    assert.equal(await alert.count(), 0);
    await page.evaluate(() => {
      HTMLAnchorElement.prototype.click = function () { window.lastHandoff = this.href; };
    });
    await download.click();
    await page.waitForFunction(() => window.lastHandoff?.endsWith('/api/share/test/download?ticket=at-limit'));
    assert.deepEqual(downloads, [Array.from({ length: 1000 }, (_, i) => i + 2)]);
  }, { largeAlbum: true, onTicket: () => ({ json: { ticket: 'at-limit' } }) });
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
    await page.getByRole('alert').getByText(/部分作品没有可下载的原图或高清版/).waitFor();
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
