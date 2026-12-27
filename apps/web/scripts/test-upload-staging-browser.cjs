const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const png = (width, height) => sharp({ create: { width, height, channels: 4,
  background: { r: 18, g: 50, b: 150, alpha: 0.25 } } }).png().toBuffer();
const gif = Buffer.from('R0lGODlhAgACAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFDwAAACwAAAAAAgACAAACAoxTACH5BAUPAAAALAAAAAACAAIAgExpcQAA/wICjFMAOw==', 'base64');
let web;

before(async () => { web = await openOfflineWeb(chromium, fixtureDist('MAMAGE_UPLOAD_STAGING_DIST')); });
after(async () => { await web?.close(); });

async function fixture(t, { mobile = false, failPreview = false } = {}) {
  const context = await web.browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile, isMobile: mobile, serviceWorkers: 'block', reducedMotion: 'reduce',
  });
  const requests = [], errors = [];
  const project = { id: 9001, name: '相册夹具', unitId: 1, adminId: 7, timelineEnabled: true,
    timelineSections: [{ id: 21, name: '开幕' }, { id: 22, name: '闭幕' }], images: [] };
  let created;
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.addInitScript(({ failPreview }) => {
    localStorage.setItem('mamage_jwt_token', 'upload-staging-fixture');
    localStorage.setItem('mamage-folder-style:v1:7', 'glass');
    window.__MAMAGE_DISABLE_DIRECT_UPLOAD__ = true;
    const slices = new WeakSet();
    const slice = Blob.prototype.slice;
    const arrayBuffer = Blob.prototype.arrayBuffer;
    const bitmap = window.createImageBitmap.bind(window);
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    const revoke = URL.revokeObjectURL;
    const probe = window.uploadFixture = { held: false, blocked: 0, bitmaps: [], revoked: [], failPreview };
    let resume;
    probe.hold = () => { probe.held = true; probe.blocked = 0; };
    probe.release = () => { probe.held = false; resume?.(); };
    Blob.prototype.slice = function (...args) {
      const chunk = slice.apply(this, args);
      if (this instanceof File && this.name === 'same.png') slices.add(chunk);
      return chunk;
    };
    Blob.prototype.arrayBuffer = async function () {
      if (probe.held && (slices.has(this) || this instanceof File && this.name === 'same.png')) {
        if (!probe.blocked) probe.wait = new Promise(resolve => { resume = resolve; });
        probe.blocked++;
        await probe.wait;
      }
      return arrayBuffer.call(this);
    };
    window.createImageBitmap = async (file, ...options) => {
      const image = await bitmap(file, ...options);
      if (file instanceof File) probe.bitmaps.push({ name: file.name, width: image.width, height: image.height });
      return image;
    };
    HTMLCanvasElement.prototype.toBlob = function (callback, ...options) {
      if (probe.failPreview) { probe.failPreview = false; callback(null); return; }
      return toBlob.call(this, callback, ...options);
    };
    URL.revokeObjectURL = url => { probe.revoked.push(url); revoke(url); };
  }, { failPreview });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== web.base) return route.abort();
    const p = url.pathname;
    if (!p.startsWith('/api/')) return route.continue();
    const json = data => route.fulfill({ json: data });
    if (p === '/api/users/me') return json({ id: 7, name: '上传夹具', organization_id: 2, role: 'admin',
      activeUnitId: 1, workspaceEnabled: true, unitRole: 'manager',
      permissions: ['projects.view', 'projects.create', 'photos.view', 'upload.photo'] });
    if (p === '/api/workspaces') return json({ enabled: true, activeUnitId: 1, units: [{ id: 1, name: '小组', role: 'manager' }] });
    if (p === '/api/album-desktop') return json({ albums: [project], groups: [], sharedAlbums: [], sharedFolders: [], canOrganize: true,
      preferences: { pins: [], colors: {}, recentItems: [] }, workspaceRevision: 1, userRevision: 1,
      scope: { userId: 7, organizationId: 2, unitId: 1 } });
    if (p === '/api/projects/list') return json({ list: [project], total: 1 });
    if (p === '/api/projects/9001') return json(project);
    if (p === '/api/projects/9100') return json(created);
    if (p === '/api/projects' && req.method() === 'POST') {
      requests.push({ type: 'create' });
      created = { id: 9100, name: req.postDataJSON().projectName, unitId: 1, images: [] };
      return json(created);
    }
    if (p === '/api/upload/photo' && req.method() === 'POST') {
      const form = await new Response(req.postDataBuffer(), { headers: { 'Content-Type': req.headers()['content-type'] } }).formData();
      const file = form.get('file');
      const album = Number(form.get('projectId'));
      requests.push({ type: 'upload', name: file.name, album, section: form.get('timelineSectionId'),
        hash: hash(Buffer.from(await file.arrayBuffer())) });
      return json({ id: 100 + requests.length, title: file.name, type: 'normal', projectId: album, unitId: 1,
        url: '/local-upload.jpg', thumbUrl: '/local-upload.jpg', aiStatus: 'skipped' });
    }
    if (req.method() !== 'GET') {
      errors.push(req.method() + ' ' + p);
      return route.abort();
    }
    return json({});
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  page.on('pageerror', error => errors.push(error.message));
  const press = button => mobile ? button.tap() : button.click();
  return { page, press, requests };
}

const asFile = (name, type, bytes) => ({ name, type, base64: bytes.toString('base64') });
async function pick(input, ...files) {
  await input.evaluate((node, selected) => {
    const transfer = new DataTransfer();
    for (const { name, type, base64 } of selected) {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      transfer.items.add(new File([bytes], name, { type, lastModified: 1700000000000 }));
    }
    node.files = transfer.files;
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }, files);
}

for (const [surface, mobile] of [['详情', true], ['新建', false]]) {
  test(`${surface}暂存比对期间阻止提交，取消后迟到结果不重开，重选上传原文件`, async t => {
    const { page, press, requests } = await fixture(t, { mobile });
    const create = surface === '新建';
    await page.goto(web.base + (create ? '/' : '/?projectId=9001'));
    const trigger = page.getByRole('button', { name: create ? '新建相册或文件夹' : '上传照片或视频', exact: true });
    const modal = page.getByRole('dialog', { name: create ? '新建' : '上传照片与视频', exact: true });
    const confirm = modal.getByRole('button', { name: create ? '创建' : '确认上传', exact: true });
    const checking = modal.getByRole('status').filter({ hasText: '正在检查所选文件' });
    const same = modal.getByRole('group', { name: 'same.png', exact: true });
    const input = create ? modal.locator('input[type=file]') : page.locator('#project-file-input');
    const bytes = await png(72, 72);
    const first = Buffer.concat([bytes, Buffer.from([1])]);
    const second = Buffer.concat([bytes, Buffer.from([2])]);
    const file = source => asFile('same.png', 'image/png', source);
    const open = async () => {
      await press(trigger);
      await modal.waitFor();
      if (create) await modal.getByPlaceholder(/相册名称/).fill('新相册夹具');
      else await press(modal.getByRole('radio', { name: '闭幕', exact: true }));
      await pick(input, file(first));
      await same.locator('img').evaluate(node => node.decode());
    };
    const startComparison = async () => {
      await page.evaluate(() => uploadFixture.hold());
      await pick(input, file(second), file(first));
      await page.waitForFunction(() => uploadFixture.blocked > 0);
      await checking.waitFor();
      assert.ok(await confirm.isDisabled());
      await confirm.evaluate(node => node.click());
      assert.deepEqual(requests, []);
    };
    await open();
    await startComparison();
    await press(modal.getByRole('button', { name: '取消', exact: true }));
    await modal.waitFor({ state: 'hidden' });
    await page.evaluate(async () => {
      uploadFixture.release();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await modal.count(), 0);
    assert.deepEqual(requests, []);

    await open();
    await startComparison();
    await page.evaluate(() => uploadFixture.release());
    await checking.waitFor({ state: 'hidden' });
    await same.nth(1).waitFor();
    assert.equal(await same.count(), 2, '仅跳过字节完全相同的一份');
    await confirm.evaluate(node => { node.click(); node.click(); });
    await modal.waitFor({ state: 'hidden' });
    assert.equal(requests.filter(row => row.type === 'create').length, create ? 1 : 0);
    const uploads = requests.filter(row => row.type === 'upload');
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads.map(item => item.hash).sort(), [hash(first), hash(second)].sort());
    assert.ok(uploads.every(item => item.album === (create ? 9100 : 9001) && item.section === (create ? null : '22')));
  });
}

test('失败可重试且保留环节，大图在位图解码时缩小，GIF 保留动画', async t => {
  const { page, press, requests } = await fixture(t, { mobile: true, failPreview: true });
  await page.goto(web.base + '/?projectId=9001');
  await press(page.getByRole('button', { name: '上传照片或视频', exact: true }));
  const modal = page.getByRole('dialog', { name: '上传照片与视频' });
  const input = page.locator('#project-file-input');
  const large = modal.getByRole('group', { name: 'large.png', exact: true });
  const largeBytes = await png(4000, 3000);
  await pick(input, asFile('large.png', 'image/png', largeBytes));
  const retry = large.getByRole('button', { name: '重试预览', exact: true });
  await retry.waitFor();
  await large.getByRole('combobox').selectOption('22');
  await press(retry);
  const preview = await large.locator('img').evaluate(async image => {
    await image.decode();
    const context = new OffscreenCanvas(1, 1).getContext('2d');
    context.drawImage(image, 0, 0, 1, 1);
    return { size: [image.naturalWidth, image.naturalHeight], alpha: context.getImageData(0, 0, 1, 1).data[3] };
  });
  assert.deepEqual(preview, { size: [384, 288], alpha: 64 });
  assert.deepEqual(await page.evaluate(() => uploadFixture.bitmaps), Array.from({ length: 2 },
    () => ({ name: 'large.png', width: 384, height: 288 })));
  assert.equal(await large.getByRole('combobox').inputValue(), '22');

  const jpeg = await sharp(await png(600, 400)).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  await pick(input, asFile('oriented.jpg', 'image/jpeg', jpeg), asFile('moving.gif', 'image/gif', gif));
  assert.deepEqual(await modal.getByRole('group', { name: 'oriented.jpg' }).locator('img').evaluate(async image => {
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }), [256, 384]);
  const animation = await modal.getByRole('group', { name: 'moving.gif' }).locator('img').evaluate(async image => {
    const url = image.src;
    const blob = await (await fetch(url)).blob();
    const decoder = new ImageDecoder({ type: blob.type, data: await blob.arrayBuffer() });
    try {
      await decoder.tracks.ready;
      return { url, type: blob.type, frames: decoder.tracks.selectedTrack.frameCount };
    } finally { decoder.close(); }
  });
  assert.equal(animation.type, 'image/gif');
  assert.equal(animation.frames, 2);
  await press(modal.getByRole('button', { name: '确认上传', exact: true }));
  await modal.waitFor({ state: 'hidden' });
  await page.waitForFunction(url => uploadFixture.revoked.includes(url), animation.url);
  assert.deepEqual(Object.fromEntries(requests.map(upload => [upload.name, upload.hash])), {
    'large.png': hash(largeBytes), 'oriented.jpg': hash(jpeg), 'moving.gif': hash(gif),
  });
});
