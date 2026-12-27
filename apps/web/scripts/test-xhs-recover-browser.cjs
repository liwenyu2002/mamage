// node apps/web/scripts/test-xhs-recover-browser.cjs [dist]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const route = 'xiaohongshu';
const key = 'mamage.aiNewsWriter.draft.v2:7:11:' + route;
const card = { kind: 'card', id: 'notice', theme: 'paper', title: '校园开放日', body: '请从东门入校。', photoIds: [11] };
const photo = { kind: 'photo', photoId: 22 };
const edited = '周六九点在东门集合。';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const download = page => button(page, '下载图文包');

function seed(xhsPages, deliveryPhotoIds) {
  const photos = deliveryPhotoIds.map(id => ({ id, url: '/studio-pixel.png', thumbUrl: '/studio-pixel.png?thumb' }));
  return { [key]: { activeChannelKey: route, selectedChannels: [route], channelContent: {
    [route]: { manual: true, markdownText: '', photos, extra: { plainBody: true, xhsPages, deliveryPhotoIds } },
  } } };
}

async function editWhileBlocked(page, message, original) {
  const warning = page.getByRole('region', { name: '待核对配图' });
  assert.match(await warning.getByRole('alert').innerText(), message);
  assert.ok(await download(page).isDisabled());
  await page.getByLabel('笔记正文', { exact: true }).fill(edited);
  const saved = await page.waitForFunction(([key, edited]) => {
    const note = JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu;
    return note.markdownText === edited && note.extra.xhsPages;
  }, [key, edited]);
  assert.deepEqual(await saved.jsonValue(), original, '修改正文不能重排或丢弃原图页');
  assert.ok(await download(page).isDisabled());
  await page.reload();
  assert.match(await warning.getByRole('alert').innerText(), message);
  assert.equal(await page.locator('.news-note-main-photo').count(), 0, '未确认前不能替换封面');
  assert.ok(await download(page).isDisabled());
  return warning;
}

async function addPoster(page) {
  const blank = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
  await page.getByLabel('选择本机图片').setInputFiles({
    name: '路线.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64'),
  });
}

async function missingSource(page) {
  // 通过编辑器写入临时浏览器的本机资源，再模拟草稿丢失封面底图。
  await addPoster(page);
  await page.waitForFunction(key =>
    JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu.extra.xhsPages[2]?.kind === 'local', key);
  const local = await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    const note = draft.channelContent.xiaohongshu;
    note.photos = note.photos.filter(p => p.id !== 11);
    localStorage.setItem(key, JSON.stringify(draft));
    return note.extra.xhsPages[2];
  }, key);
  await page.reload();
  const warning = await editWhileBlocked(page, /图库原图缺失/, [card, photo, local]);
  const dialog = page.getByRole('dialog', { name: '确认更新配图？' });
  await button(warning, '移除缺失原图').click();
  await button(dialog, '取消').click();
  assert.ok(await download(page).isDisabled());
  await button(warning, '移除缺失原图').click();
  await button(dialog, '移除缺失原图').click();
  const saved = await page.waitForFunction(key => {
    const note = JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu;
    return note.extra.deliveryPhotoIds.length === 1 && note;
  }, key);
  const note = await saved.jsonValue();
  assert.deepEqual(note.extra.xhsPages, [{ ...card, photoIds: [] }, photo, local]);
  assert.deepEqual(note.extra.deliveryPhotoIds, [22]);
  assert.deepEqual(note.photos.map(p => p.id), [22]);
  assert.equal(note.markdownText, edited);
  await page.reload();
  await page.locator('figure[data-page="card"] canvas').waitFor();
  assert.ok(await download(page).isEnabled());
  await button(page, '选中第 3 张').click();
  await page.locator('figure[data-page="local"] img').waitFor();
}

const invalid = [{ ...card, photoIds: ['22'] }, photo];
async function invalidCover(page) {
  await editWhileBlocked(page, /未能恢复图页顺序/, invalid);
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  await preview.getByText(/未能恢复图页顺序/).waitFor();
  assert.equal(await preview.locator('.news-note-main-photo').count(), 0);
  assert.ok(await download(page).isDisabled());
}

const missing = { kind: 'local', id: 'lost', name: '路线.png', mime: 'image/png', size: 128 };
async function missingLocal(page, check) {
  let downloads = 0;
  page.on('download', () => downloads++);
  await page.getByText(/第 1 页本机图片暂不可用/).waitFor();
  if (await download(page).isEnabled()) {
    await download(page).click();
    await page.getByText(/第 1 页.*本机找不到/).waitFor();
  }
  await check('missingLocal', 'pack', 'writer media-delivery');
  assert.equal(downloads, 0, '唯一的本机页缺失时不得导出空包');
}

async function interruptImport(page) {
  await button(page, '本机图片').waitFor();
  await page.evaluate(() => {
    const decode = window.createImageBitmap;
    window.createImageBitmap = async (...args) => {
      window.createImageBitmap = decode;
      await new Promise(resolve => { window.resumePoster = resolve; });
      return decode(...args);
    };
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (id) {
      const request = remove.call(this, id);
      if (this.name === 'images') {
        this.transaction.addEventListener('complete', () => { window.unusedPosterRemoved = true; });
      }
      return request;
    };
  });
  await addPoster(page);
  await page.waitForFunction(() => !!window.resumePoster);
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  await page.getByRole('tabpanel', { name: '稿件预览' }).waitFor();
  await page.evaluate(() => window.resumePoster());
  await page.waitForFunction(() => window.unusedPosterRemoved);
  await page.reload();
  await button(page, '编辑图卡').waitFor();
  assert.equal(await button(page, '选中第 2 张').count(), 0);
}

async function storageAfterClear(page) {
  await button(page, '编辑图卡').waitFor();
  await button(page, '清空草稿').click();
  await button(page.getByRole('dialog', { name: '清空当前草稿？' }), '清空草稿').click();
  await button(page, '文字做图').waitFor();
  // Fill the accounting keys, not the disk. Another editor's undo entry owns one.
  await page.evaluate(key => new Promise((resolve, reject) => {
    const open = indexedDB.open('mamage-xhs-local-images', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('images');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('images', 'readwrite');
      for (let i = 0; i < 6; i++) tx.objectStore('images').add(new Blob(), [7, 11, 'seed' + i, 16 * 1024 * 1024]);
      localStorage.setItem(key.replace('xiaohongshu', 'weibo'), JSON.stringify({
        channelContent: { xiaohongshu: { history: [{ extra: { xhsPages: [{ kind: 'local', id: 'seed0' }] } }] } },
      }));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  }), key);
  await addPoster(page);
  const full = page.getByRole('dialog', { name: '本机图片空间已满' });
  await button(full, '清理未使用的图片').click();
  await page.getByText('已清理 5 张，请重新添加').waitFor();
  await addPoster(page);
  await page.locator('figure[data-page="local"] img').waitFor();
}

const textOnly = seed([{ ...card, photoIds: [] }], []);
runCases([
  { name: 'interruptImport', route, seed: textOnly, run: interruptImport },
  { name: 'storageAfterClear', route, seed: textOnly, run: storageAfterClear },
  { name: 'missingSource', route, seed: seed([card, photo], [11, 22]), run: missingSource },
  { name: 'invalidCover', route, seed: seed(invalid, [22]), run: invalidCover },
  { name: 'missingLocal', route, seed: seed([missing], []), run: missingLocal },
]).catch(error => { console.error(error); process.exitCode = 1; });
