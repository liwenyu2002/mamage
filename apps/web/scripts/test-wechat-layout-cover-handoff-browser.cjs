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
const coverPath = '/api/image/uploads/99.jpg';
const layoutKey = 'wechat-composer-draft.v2:7:11:ai:article:cover-fixture';
const chooseWide = '用大图封面原片作首图';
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

async function fixture(t, { ids = [12, 11], meta = { coverBig: coverPath + '?ma=old#mamage-photo=99' },
  recoverCover, sourcePhotos = [], bodyCover = false, validImages = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(7500);
  const png = validImages ? await createRequire(path.join(root, '../server/package.json'))('sharp')({
    create: { width: 240, height: 180, channels: 3, background: '#59829b' },
  }).png().toBuffer() : null;
  await page.addInitScript(({ ids, meta, title, paragraph, sourcePhotos, bodyCover, coverPath, layoutKey }) => {
    if (sessionStorage.getItem('cover-handoff-seeded')) return;
    sessionStorage.setItem('cover-handoff-seeded', '1');
    localStorage.setItem('mamage_jwt_token', 'synthetic-editor');
    localStorage.setItem('mamage.wechat.workflow.v1:7:11:active-article', JSON.stringify('cover-fixture'));
    localStorage.setItem('mamage.wechat.workflow.v1:7:11:article:cover-fixture', JSON.stringify({ mode: 'ai', stage: 'styled' }));
    localStorage.setItem(layoutKey, JSON.stringify({
      title, meta, dirty: true, v: 5,
      ...(sourcePhotos.length && { sourceDocument: { title, markdown: paragraph, photos: sourcePhotos } }),
      doc: [{ uid: 'paragraph', kind: 'para', html: paragraph }, ...ids.map(id => ({
        uid: 'img-' + id, kind: 'styled', type: 'imageCard', photoId: id,
        src: bodyCover && id === 99 ? coverPath + '?ma=old-body' : '/fixture/' + id + '.jpg', caption: '正文图题 ' + id,
      }))],
    }));
  }, { ids, meta, title, paragraph, sourcePhotos, bodyCover, coverPath, layoutKey });
  const checks = [], manifests = [];
  let archived;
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
    if (url.pathname === '/api/wechat-compositions') {
      if (req.method() === 'POST') {
        assert.equal(req.headers()['x-mamage-unit-id'], '11');
        archived = { ...req.postDataJSON(), id: 501, revision: 1, updatedAt: '2026-01-01T00:00:00Z' };
        return route.fulfill({ status: 201, json: { id: 501, revision: 1 } });
      }
      return route.fulfill({ json: { items: archived ? [archived] : [] } });
    }
    if (url.pathname === '/api/wechat-compositions/501' && archived) return route.fulfill({ json: archived });
    if (url.pathname === '/api/photos/station-items') {
      const { photoIds, projection } = req.postDataJSON();
      assert.equal(req.method(), 'POST');
      assert.equal(projection, 'editor');
      checks.push([photoIds, req.headers()['x-mamage-unit-id']]);
      const items = recoverCover ? recoverCover(photoIds) : photoIds.map(id => ({
        id, projectId: 71, url: `/api/image/uploads/${id}.jpg?ma=current`, type: 'image',
      }));
      return route.fulfill({ json: { items } });
    }
    if (url.pathname === '/api/photos/delivery-sources') {
      const photoIds = req.postDataJSON().photoIds;
      manifests.push([photoIds, req.headers()['x-mamage-unit-id']]);
      return route.fulfill({ json: { items: photoIds.map(id => ({
        id, url: '/api/image/uploads/' + id + '.jpg?ma=fixture&original=1',
      })) } });
    }
    const image = /^(?:\/api\/image\/uploads|\/fixture)\/(\d+)\.jpg$/.exec(url.pathname);
    if (image) return route.fulfill(png ? { contentType: 'image/png', body: png }
      : { contentType: 'image/jpeg', body: Buffer.from([255, 216, 255, Number(image[1])]) });
    if (url.pathname.startsWith('/api/') && req.method() === 'GET') return route.fulfill({ json: { list: [], items: [], total: 0 } });
    return route.abort();
  });
  await page.goto(origin + '/function/wechat-composer');
  await page.locator('.cve-para').getByText(paragraph, { exact: true }).waitFor();
  return { page, checks, manifests, archive: () => archived };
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
  let revoked = false;
  const { page, checks, manifests } = await fixture(t, { recoverCover: () => revoked ? [] : [
    { id: 99, projectId: 71, url: coverPath + '?ma=current' },
  ] });
  await chooseDestination(page, '小红书笔记');
  const choice = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
  await button(choice, chooseWide).click();
  const incoming = page.getByRole('dialog', { name: '取用公众号推文稿件' });
  await incoming.getByText('带入 3 张图库照片。').waitFor();
  revoked = true;
  await button(incoming, '直接编辑').click();
  await incoming.getByRole('alert').getByText('封面原片已不可用，请返回来源稿重新选择。').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu')), null);
  revoked = false;
  await button(incoming, '直接编辑').click();
  const download = page.waitForEvent('download');
  await button(page, '下载图文包').click();
  const archive = await JSZip.loadAsync(await fs.readFile(await (await download).path()));
  assert.deepEqual(checks, [[[99], '11'], [[99], '11'], [[99], '11']]);
  assert.deepEqual(manifests, [[[99], '11'], [[99], '11'], [[99, 12, 11], '11']]);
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
  await button(choice, chooseWide).click();
  await warning.waitFor();
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
  response = [{ id: coverId, projectId: 71, url: '/fixture/47.jpg', type: 'image' }];
  await button(choice, chooseWide).click();
  await warning.waitFor();
  assert.deepEqual(checks, [[[99], '11'], [[99], '11']]);
  await button(choice, '仅转正文').click();
  await page.getByRole('dialog', { name: '取用公众号推文稿件' }).getByText('带入 2 张图库照片。').waitFor();
});

test('正文已有 30 张或旧封面归属不明时，明确提示且无需尝试取图', async t => {
  const full = await fixture(t, { ids: Array.from({ length: 30 }, (_, index) => index + 1) });
  await chooseDestination(full.page, '小红书笔记');
  const limit = full.page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await limit.getByText('正文已有 30 张图，无法再加入封面。').waitFor();
  assert.equal(await button(limit, chooseWide).isEnabled(), false);
  await button(limit, '仅转正文').click();
  await full.page.getByText('带入 30 张图库照片。').waitFor();
  assert.deepEqual(full.checks, []);

  const old = await fixture(t, { meta: { coverBig: 'data:image/png;base64,b2xk' } });
  await chooseDestination(old.page, '小红书笔记');
  const confirm = old.page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await confirm.getByText('无法核对图库编号，请重新选择未裁剪的图库封面。').waitFor();
  assert.equal(await button(confirm, chooseWide).isEnabled(), false);
  assert.deepEqual(old.checks, []);
});

test('裁切封面身份随备份和重开保留，重新核对后带入首图的是原片', async t => {
  const { page, checks, manifests, archive } = await fixture(t, { ids: [12, 99], bodyCover: true, validImages: true,
    meta: { coverBig: coverPath + '?ma=old', coverBigPhotoId: '99',
      coverSmall: '/api/image/uploads/11.jpg?ma=old#mamage-photo=11' } });
  await button(page, '推文预览').click();
  const preview = page.getByRole('dialog', { name: '推文预览', exact: true });
  await button(preview, '推文信息').click();
  await button(preview, '裁剪大图封面').click();
  const editor = page.getByRole('dialog', { name: '图片编辑' });
  await editor.locator('.wie-cropbox').waitFor();
  await button(editor, '应用').click();
  await editor.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await button(page, '保存排版稿备份').click();
  await page.getByText('排版稿已备份', { exact: true }).waitFor();
  assert.match(archive().meta.coverBig, /^data:image\//);
  assert.equal(archive().meta.coverBigPhotoId, '99');
  assert.equal(archive().meta.coverSmallPhotoId, '11');
  assert.match(archive().meta.coverSmall, /\/11\.jpg/);
  await page.waitForFunction(({ key, crop }) => JSON.parse(localStorage.getItem(key))?.meta?.coverBig === crop,
    { key: layoutKey, crop: archive().meta.coverBig });
  await page.reload();
  await button(page, '查看备份').click();
  const backups = page.getByRole('dialog', { name: '稿件备份' });
  await button(backups, '排版稿').click();
  await button(backups, '恢复排版稿').click();
  await button(page.getByRole('dialog', { name: '恢复排版稿？', exact: true }), '确认恢复').click();
  await backups.waitFor({ state: 'hidden' });
  await chooseDestination(page, '小红书笔记');
  const choices = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  assert.deepEqual(checks, []);
  assert.ok(await button(choices, '用小图封面原片作首图').isEnabled());
  await button(choices, chooseWide).click();
  const incoming = page.getByRole('dialog', { name: '取用公众号推文稿件' });
  await button(incoming, '直接编辑').click();
  await incoming.waitFor({ state: 'hidden' });
  const note = await page.evaluate(() => JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu'))
    .channelContent.xiaohongshu);
  assert.deepEqual(note.extra.deliveryPhotoIds, [99, 12]);
  assert.equal(note.photos[0].caption, '正文图题 99');
  assert.equal(new URL(note.photos[0].url, origin).searchParams.get('original'), '1');
  assert.deepEqual(checks, [[[99], '11'], [[99], '11']]);
  assert.deepEqual(manifests.at(-1), [[99], '11']);
});

test('旧裁切封面需复核原册，两个 ID 冲突时不发取图请求', async t => {
  const { page, checks, manifests } = await fixture(t, { sourcePhotos: [{ id: 99, projectId: 71 }],
    meta: { coverBig: 'data:image/png;base64,Y3JvcA==', coverBigPhotoId: '99',
      coverSmall: '/fixture/11.jpg#mamage-photo=11', coverSmallPhotoId: '12' },
    recoverCover: () => [{ id: 99, projectId: 72, url: coverPath + '?ma=renewed' }] });
  await chooseDestination(page, '小红书笔记');
  const choices = page.getByRole('dialog', { name: '是否带入公众号独立封面？' });
  await choices.getByText('封面图库编号不一致，请重新选图。').waitFor();
  assert.equal(await button(choices, '用小图封面原片作首图').isEnabled(), false);
  assert.deepEqual(checks, []);
  await button(choices, chooseWide).click();
  await choices.getByText(/当前小组无法读取或核对这张封面/).waitFor();
  assert.deepEqual(checks, [[[99], '11']]);
  assert.deepEqual(manifests, []);
});
