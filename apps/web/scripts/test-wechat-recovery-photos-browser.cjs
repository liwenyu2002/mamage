const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://wechat-recovery.fixture';
const ids = Array.from({ length: 30 }, (_, index) => 130 - index);
const createdAt = '2026-09-10T12:34:56.000Z';

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-recovery-photos-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'recovery-photos-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import { Toast } from './ui';
        import useWechatDraftRecovery from './useWechatDraftRecovery';
        const headers = { 'x-mamage-unit-id': '21', Authorization: 'Bearer fixture-only' };
        function Fixture() {
          const recovery = useWechatDraftRecovery('wechat-recovery-fixture', draft => {
            if (window.rejectRecovery) {
              Toast.error('无法保存新稿位置，请先释放本机空间');
              return false;
            }
            window.recovered = draft;
          }, null, headers);
          return recovery.drafts.map(item =>
            <button type="button" key={item.key} disabled={Boolean(recovery.busy)} onClick={() => recovery.open(item)}>{item.name}</button>);
        }
        createAppRoot().render(<Fixture />);
      ` : null,
    }],
  });
  return { html: `<!doctype html><meta charset="utf-8"><div id="root"></div>
    <div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>
    <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function verifyPhotoOnlyDraft(page) {
  const key = 'wechat-recovery-fixture:article:photos';
  const photos = [12, 10].map(id => ({ id, projectId: 71, url: `/old/${id}.jpg` }));
  const checks = [];
  await page.route(origin + '/api/photos/station-items', route => {
    checks.push(route.request().postDataJSON().photoIds);
    if (checks.length === 1) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { items: [10, 12].map(id => ({ id, projectId: 71, url: `/fresh/${id}.jpg` })) } });
  });
  await page.evaluate(({ key, photos }) => {
    localStorage.setItem(key, JSON.stringify({ selectedChannels: ['wechat_article'], selectedPhotos: photos }));
  }, { key, photos });
  await page.reload();
  const local = page.getByRole('button', { name: '无标题推文' });
  await local.click();
  await page.waitForFunction(() => window.recovered);
  assert.deepEqual(await page.evaluate(() => window.recovered.selectedPhotos), []);
  // Persist the recovery handoff and reopen the library before retrying.
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify(window.recovered));
    localStorage.setItem(key + '-empty', JSON.stringify({ ...window.recovered, photoRecovery: { retry: [] } }));
    localStorage.setItem(key + '-news', JSON.stringify({ ...window.recovered, selectedChannels: ['press_release'] }));
  }, key);
  await page.reload();
  await page.getByRole('button', { name: '恢复照片测试' }).waitFor();
  assert.equal(await local.count(), 1, '核对暂时失败后应保留纯配图稿，排除空稿和其他渠道');
  await local.click();
  await page.waitForFunction(() => window.recovered);
  assert.deepEqual(checks, [[12, 10], [12, 10]]);
  assert.deepEqual(await page.evaluate(() => window.recovered.selectedPhotos.map(photo => photo.url)),
    ['/fresh/12.jpg', '/fresh/10.jpg']);
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const scenario of ['local', 'partial', 'forbidden', 'retry']) {
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      const calls = [];
      await page.route('**/*', route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
        const asset = app.files.get(url.pathname);
        if (asset) return route.fulfill({ contentType: 'application/javascript', body: asset.code || asset.source });
        if (url.pathname === '/api/ai/news/recoverable-drafts') return route.fulfill({ json: { items: [
          { title: '恢复照片测试', batchId: 41, jobId: 42, createdAt, status: 'succeeded' },
        ] } });
        if (url.pathname === '/api/ai/news/batches/41') return route.fulfill({ json: {
          batchId: 41, createdAt, jobs: [{ channelKey: 'wechat_article', jobId: 42, status: 'succeeded' }],
          recovery: { form: { sourceMaterial: '保留原始文字' }, selectedPhotoIds: ids },
        } });
        if (url.pathname.startsWith('/api/photos')) {
          calls.push({ path: url.pathname, ids: url.searchParams.get('ids'), method: req.method(),
            unit: req.headers()['x-mamage-unit-id'], auth: req.headers().authorization });
          if (scenario === 'forbidden') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
          return route.fulfill({ json: { list: [...ids].reverse().filter(id => id !== 115).map(id => ({
            id, url: `/fixture/${id}.jpg`, createdAt, captureTime: '2026-09-09 10:11:12',
          })) } });
        }
        return route.abort();
      });
      await page.goto(origin);
      if (scenario === 'local') {
        await verifyPhotoOnlyDraft(page);
        await page.close();
        continue;
      }
      const recover = page.getByRole('button', { name: '恢复照片测试' });
      const warning = page.getByRole('status').getByText('部分照片暂不可读，稿件文字仍可恢复');
      if (scenario === 'retry') {
        await page.evaluate(() => { window.rejectRecovery = true; });
        await Promise.all([
          page.getByRole('alert').getByText('无法保存新稿位置，请先释放本机空间').waitFor(),
          recover.click(),
        ]);
        await page.waitForFunction(() => !document.querySelector('#root button').disabled);
        assert.equal(await warning.count(), 0);
        assert.equal(await page.evaluate(() => window.recovered), undefined);
        await page.evaluate(() => { window.rejectRecovery = false; });
      }
      await Promise.all([warning.waitFor(), recover.click()]);
      await page.waitForFunction(() => window.recovered);
      const request = { path: '/api/photos', ids: ids.join(','), method: 'GET', unit: '21', auth: 'Bearer fixture-only' };
      assert.deepEqual(calls, scenario === 'retry' ? [request, request] : [request]);
      const draft = await page.evaluate(() => window.recovered);
      assert.equal(draft.generationStartedAt, Date.parse(createdAt));
      assert.equal(draft.formValues.sourceMaterial, '保留原始文字');
      assert.deepEqual(draft.selectedPhotos.map(photo => photo.id), scenario === 'forbidden' ? [] : ids.filter(id => id !== 115));
      assert.ok(draft.selectedPhotos.every(photo => photo.createdAt === createdAt && photo.captureTime === '2026-09-09 10:11:12'));
      await page.close();
    }
    console.log('通过：纯配图草稿重开重试、30 张照片单次请求、原序与时间、部分或整批不可读、交接写失败后可重试');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
