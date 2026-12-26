const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const { chromium } = createRequire(path.join(__dirname, '../../server/package.json'))('playwright');
const JSZip = require('jszip');

const root = path.resolve(__dirname, '..');
const origin = 'http://layout-cover-handoff.fixture';
const title = '离线公众号排版';
const paragraph = '现场段落必须随视频文案带过去。';
const coverId = 99;
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
let html, assets, browser;

before(async () => {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'src/index.jsx') } },
  });
  const styles = output.filter(item => item.fileName.endsWith('.css')).map(item => '<link rel="stylesheet" href="/' + item.fileName + '">');
  html = '<!doctype html><meta charset="utf-8">' + styles.join('') + '<div id="root"></div>' +
    '<div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div>' +
    '<script type="module" src="/' + output.find(item => item.isEntry).fileName + '"></script>';
  assets = new Map(output.map(item => ['/' + item.fileName, item]));
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(async () => { await browser?.close(); });

async function fixture(t, { ids = [12, 11], cover = '/fixture/99.jpg#mamage-photo=99', recoverCover } = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(7500);
  await page.addInitScript(({ ids, cover, title, paragraph }) => {
    if (sessionStorage.getItem('cover-handoff-seeded')) return;
    sessionStorage.setItem('cover-handoff-seeded', '1');
    localStorage.setItem('mamage_jwt_token', 'synthetic-editor');
    localStorage.setItem('mamage.wechat.workflow.v1:7:11:active-article', JSON.stringify('cover-fixture'));
    localStorage.setItem('mamage.wechat.workflow.v1:7:11:article:cover-fixture', JSON.stringify({ mode: 'ai', stage: 'styled' }));
    localStorage.setItem('wechat-composer-draft.v2:7:11:ai:article:cover-fixture', JSON.stringify({
      title, meta: { coverBig: cover }, dirty: true, v: 5,
      doc: [{ uid: 'paragraph', kind: 'para', html: paragraph }, ...ids.map(id => ({
        uid: 'img-' + id, kind: 'styled', type: 'imageCard', photoId: id,
        src: '/fixture/' + id + '.jpg', caption: '正文图题 ' + id,
      }))],
    }));
  }, { ids, cover, title, paragraph });
  const checks = [], manifests = [];
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
    const file = assets.get(url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'text/javascript' : 'text/css', body: file.code || file.source });
    if (url.pathname === '/api/users/me') return route.fulfill({ json: {
      id: 7, name: '离线编辑', activeUnitId: 11, permissions: ['photos.view', 'projects.view', 'ai.generate'],
    } });
    if (url.pathname === '/api/workspaces') return route.fulfill({ json: {
      enabled: true, activeUnitId: 11, units: [{ id: 11, name: '离线组' }],
    } });
    if (url.pathname === '/api/ai/news/capabilities') return route.fulfill({ json: { generationAvailable: false,
      channels: ['xiaohongshu', 'wechat_article'].map(key => ({ key })) } });
    if (url.pathname === '/api/photos' && url.searchParams.has('ids')) {
      checks.push([url.searchParams.get('ids'), req.headers()['x-mamage-unit-id']]);
      const list = recoverCover ? recoverCover() : [{ id: coverId, url: '/fixture/99.jpg?current=1', type: 'image' }];
      return route.fulfill({ json: { list } });
    }
    if (url.pathname === '/api/photos/delivery-sources') {
      const photoIds = req.postDataJSON().photoIds;
      manifests.push([photoIds, req.headers()['x-mamage-unit-id']]);
      return route.fulfill({ json: { items: photoIds.map(id => ({
        id, url: '/api/image/uploads/' + id + '.jpg?ma=fixture&original=1',
      })) } });
    }
    const image = /^(?:\/api\/image\/uploads|\/fixture)\/(\d+)\.jpg$/.exec(url.pathname);
    if (image) return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from([255, 216, 255, Number(image[1])]) });
    if (url.pathname.startsWith('/api/') && req.method() === 'GET') return route.fulfill({ json: { list: [], items: [], total: 0 } });
    return route.abort();
  });
  await page.goto(origin + '/function/wechat-composer');
  await page.locator('.cve-para').getByText(paragraph, { exact: true }).waitFor();
  return { page, checks, manifests };
}

async function chooseDestination(page, label) {
  await button(page, '转到其他平台').click();
  await button(page.getByRole('dialog', { name: '选一个编辑台' }), label).click();
}

test('公众号排版直接转视频时保留可选正文', async t => {
  const { page, checks } = await fixture(t);
  await chooseDestination(page, '视频发布文案');
  await page.waitForURL(origin + '/function/video');
  await button(page, '选段写视频文案').click();
  await button(page.getByRole('dialog', { name: '发布文案', exact: true }), '从来稿选段').click();
  await page.getByRole('checkbox', { name: paragraph, exact: true }).waitFor();
  assert.deepEqual(checks, []);
});

test('确认当前组可读的独立封面后，转小红书和 ZIP 均将其放在首位', async t => {
  const { page, checks, manifests } = await fixture(t);
  await chooseDestination(page, '小红书笔记');
  const choice = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
  await button(choice, '带入大图封面').click();
  const incoming = page.getByRole('dialog', { name: '取用公众号推文稿件' });
  await incoming.getByText('带入 3 张图库照片。').waitFor();
  await button(incoming, '直接编辑').click();
  const download = page.waitForEvent('download');
  await button(page, '下载图文包').click();
  const archive = await JSZip.loadAsync(await fs.readFile(await (await download).path()));
  assert.deepEqual(checks, [['99', '11']]);
  assert.deepEqual(manifests, [[[99, 12, 11], '11']]);
  assert.equal((await archive.file('图片/01_封面.jpg').async('uint8array'))[3], coverId);
  assert.equal(await archive.file('正文.txt').async('string'), paragraph);
  await page.reload();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu'))
    .channelContent.xiaohongshu.extra.deliveryPhotoIds), [99, 12, 11]);
});

test('封面撤权或 ID 与地址不符时留在源页，可选择仅转正文', async t => {
  let response = [];
  const { page, checks } = await fixture(t, { recoverCover: () => response });
  await chooseDestination(page, '小红书笔记');
  const choice = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  const warning = choice.getByText(/当前小组无法读取或核对这张封面/);
  await button(choice, '带入大图封面').click();
  await warning.waitFor();
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
  response = [{ id: coverId, url: '/fixture/47.jpg', type: 'image' }];
  await button(choice, '带入大图封面').click();
  await warning.waitFor();
  assert.deepEqual(checks, [['99', '11'], ['99', '11']]);
  await button(choice, '仅转正文').click();
  await page.getByRole('dialog', { name: '取用公众号推文稿件' }).getByText('带入 2 张图库照片。').waitFor();
});

test('正文已有 30 张或旧封面归属不明时，明确提示且无需尝试取图', async t => {
  const full = await fixture(t, { ids: Array.from({ length: 30 }, (_, index) => index + 1) });
  await chooseDestination(full.page, '小红书笔记');
  const limit = full.page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await limit.getByText('正文已有 30 张图，无法再加入封面。').waitFor();
  assert.equal(await button(limit, '带入大图封面').isEnabled(), false);
  await button(limit, '仅转正文').click();
  await full.page.getByText('带入 30 张图库照片。').waitFor();
  assert.deepEqual(full.checks, []);

  const old = await fixture(t, { cover: '/fixture/99.jpg' });
  await chooseDestination(old.page, '小红书笔记');
  const confirm = old.page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await confirm.getByText('无法核对图库编号，请重新选择未裁剪的图库封面。').waitFor();
  assert.equal(await button(confirm, '带入大图封面').isEnabled(), false);
  assert.deepEqual(old.checks, []);
});
