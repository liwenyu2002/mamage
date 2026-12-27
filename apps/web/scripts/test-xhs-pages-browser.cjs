// node apps/web/scripts/test-xhs-pages-browser.cjs [dist]
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const JSZip = require('jszip');
const sharp = createRequire(path.resolve(__dirname, '../../server/package.json'))('sharp');
const { runCases } = require('./test-studio-entry-budget.cjs');

const key = 'mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu';
const title = '周末校园观鸟';
const body = '周六早上七点，图书馆东门集合。\n请带好水和望远镜。';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function poster(name, color) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="480">
    <rect width="360" height="480" fill="${color}"/>
    <circle cx="180" cy="170" r="95" fill="#ffe591"/>
    <path d="M0 340L100 210L180 290L260 175L360 340Z" fill="#143d38"/>
    <path d="M48 390H312M48 420H195" stroke="white" stroke-width="12"/>
  </svg>`;
  return { name, mimeType: 'image/png', buffer: await sharp(Buffer.from(svg)).png().toBuffer() };
}

async function transferImage(target, file, action, textType) {
  return target.evaluate((el, { name, bytes, action, textType }) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
    const options = { bubbles: true, cancelable: true };
    if (action === 'paste') {
      if (textType) data.setData(textType, textType === 'text/html' ? '<p>投稿说明</p>' : '投稿说明');
      const event = new ClipboardEvent('paste', { ...options, clipboardData: data });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }
    const drag = type => new DragEvent(type, { ...options, dataTransfer: data });
    el.dispatchEvent(drag('dragenter'));
    if (el.dispatchEvent(drag('dragover'))) return false;
    return !el.dispatchEvent(drag('drop'));
  }, { name: file.name, bytes: Array.from(file.buffer), action, textType });
}

async function checkArchive(page, expected) {
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, '下载图文包').click()]);
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  const zip = await JSZip.loadAsync(Buffer.concat(chunks), { checkCRC32: true });
  await file.delete();
  for (const name of ['标题.txt', '正文.txt']) assert.equal(await zip.file(name).async('string'), '');
  const names = expected.map((_, i) => i ? `图片/${String(i + 1).padStart(2, '0')}.png` : '图片/01_封面.png');
  assert.deepEqual(zip.file(/^图片\//).map(entry => entry.name).sort(), names);
  for (const [i, source] of expected.entries()) {
    const image = sharp(await zip.file(names[i]).async('nodebuffer'));
    const { format, width, height } = await image.metadata();
    assert.equal(format, 'png');
    if (source === 'card') {
      assert.deepEqual([width, height], [1080, 1440]);
      // Check visible contrast after compositing, so transparent pixels cannot pass as text.
      const pixels = await image.flatten({ background: 'white' }).greyscale().raw().toBuffer();
      let edges = 0;
      for (let x = 1; x < pixels.length; x++) {
        if (x % width && Math.abs(pixels[x] - pixels[x - 1]) > 40) edges++;
      }
      assert.ok(edges > 200, names[i] + ' 应有清晰可见的内容');
    } else {
      assert.deepEqual([width, height], [360, 480]);
      const original = await sharp(source.buffer).ensureAlpha().raw().toBuffer();
      assert.ok((await image.ensureAlpha().raw().toBuffer()).equals(original), names[i] + ' 应为 ' + source.name);
    }
  }
}

async function saved(page, order, expectedCard = [title, body, []]) {
  await page.waitForFunction(({ key, order }) => {
    const note = JSON.parse(localStorage.getItem(key))?.channelContent?.xiaohongshu;
    const pages = note?.extra?.xhsPages ?? [];
    return pages.length === order.length && pages.every((item, i) =>
      (item.kind === 'local' ? item.name : item.kind) === order[i]);
  }, { key, order });
  if (!order.length) return;
  const note = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu, key);
  assert.deepEqual(note.photos ?? [], []);
  assert.deepEqual(note.extra.deliveryPhotoIds ?? [], []);
  if (order.includes('card')) {
    const card = note.extra.xhsPages.find(item => item.kind === 'card');
    assert.deepEqual([card.title, card.body, card.photoIds], expectedCard);
  }
}

async function fits(scope) {
  assert.ok(await scope.evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.documentElement.scrollWidth <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1 &&
      box.left >= -1 && box.right <= innerWidth + 1;
  }), '320px 下页面和当前编辑区不得横向溢出');
}

async function run(page, check) {
  const unexpected = [];
  page.on('pageerror', error => unexpected.push(error.message));
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith('/api/')) return;
    // Allow the app shell's download job list, but no album reads or API writes.
    if (request.method() !== 'GET' || (/^\/api\/(photos|projects|image)(\/|$)/.test(pathname) &&
      pathname !== '/api/photos/zip-direct')) unexpected.push([request.method(), pathname]);
  });
  await page.setViewportSize({ width: 320, height: 844 });
  const editor = page.locator('.news-note-editor');
  const download = button(page, '下载图文包');
  const cover = button(page, '封面图');
  const third = button(page, '选中第 3 张');
  const singlePage = async (kind, name = kind) => {
    await editor.locator(`.news-note-main-photo[data-page="${kind}"]`).waitFor();
    const label = editor.locator('.news-note-cover-label strong');
    await label.waitFor();
    assert.equal((await label.innerText()).trim(), '封面');
    assert.equal(await editor.locator('.news-note-main-photo:visible').count(), 1);
    assert.equal(await editor.locator('.news-note-thumbnails:visible').count(), 0, '单页不重复显示缩略图');
    assert.equal(await cover.count(), 0);
    assert.equal(await button(editor, '已是封面').count(), 0);
    await saved(page, [name]);
  };
  await button(page, '文字做图').waitFor();
  await check('opening', 'materials', 'writer', { idle: true });
  assert.ok(await download.isDisabled());
  await button(page, '文字做图').click();
  const dialog = page.getByRole('dialog', { name: '设计配图', exact: true });
  await dialog.getByLabel('图上标题', { exact: true }).fill(title);
  await dialog.getByLabel('图上正文', { exact: true }).fill(body);
  await fits(dialog);
  const sheet = dialog.locator('.xhs-card-sheet canvas');
  await sheet.waitFor();
  const small = await sheet.boundingBox();
  await button(dialog, '放大预览').click();
  await button(dialog, '缩小预览').waitFor();
  assert.ok((await sheet.boundingBox()).width > small.width * 1.4);
  await fits(dialog);
  await page.keyboard.press('Escape');
  await button(dialog, '放大预览').waitFor();
  assert.equal(await dialog.getByLabel('图上正文', { exact: true }).inputValue(), body);
  await button(dialog, '加入笔记').click();
  await dialog.waitFor({ state: 'hidden' });
  await singlePage('card');
  for (const name of ['笔记标题', '笔记正文']) {
    assert.equal(await editor.getByRole('textbox', { name, exact: true }).inputValue(), '');
  }
  await checkArchive(page, ['card']);
  assert.deepEqual(unexpected, []);

  await button(page, '撤销编辑').click();
  await editor.locator('.news-note-main-photo').waitFor({ state: 'hidden' });
  assert.ok(await download.isDisabled());
  await saved(page, []);
  await button(page, '重做编辑').click();
  await singlePage('card');
  await page.reload();
  await singlePage('card');
  await fits(editor);
  await button(editor, '从图卡取字').click();
  assert.equal(await editor.getByLabel('笔记标题', { exact: true }).inputValue(), title);
  assert.equal(await editor.getByLabel('笔记正文', { exact: true }).inputValue(), body);
  assert.equal(await button(editor, '从图卡取字').count(), 0);
  await button(editor, '文字做图').click();
  assert.equal(await dialog.getByLabel('图上正文', { exact: true }).inputValue(), '');
  await button(dialog, '用笔记正文').click();
  assert.equal(await dialog.getByLabel('图上正文', { exact: true }).inputValue(), body);
  await dialog.getByLabel('图上标题', { exact: true }).fill(title);
  await button(dialog, '只放标题').click();
  assert.equal(await dialog.getByLabel('图上正文', { exact: true }).inputValue(), '');
  assert.equal(await dialog.getByLabel('图上标题', { exact: true }).inputValue(), title);
  await button(dialog, '用笔记正文').click();
  assert.equal(await dialog.getByLabel('图上正文', { exact: true }).inputValue(), body);
  await button(dialog, '取消').click();
  await button(page, '撤销编辑').click();
  for (const name of ['笔记标题', '笔记正文']) {
    assert.equal(await editor.getByRole('textbox', { name, exact: true }).inputValue(), '');
  }
  await singlePage('card');

  const a = await poster('清晨.png', '#256baf');
  const b = await poster('日落.png', '#bd4935');
  const input = page.locator('input[type=file][aria-label="选择本机图片"]');
  await input.setInputFiles(a);
  await saved(page, ['card', a.name]);
  await input.setInputFiles(b);
  await saved(page, ['card', a.name, b.name]);
  await page.reload();
  await third.click();
  await button(page, '设为封面').click();
  await saved(page, [b.name, 'card', a.name]);
  await cover.click();
  await button(page, '图片后移').click();
  await saved(page, ['card', b.name, a.name]);
  await button(page, '选中第 2 张').click();
  await button(page, '图片前移').click();
  await saved(page, [b.name, 'card', a.name]);
  await third.click();
  await button(page, '移除当前配图').click();
  await saved(page, [b.name, 'card']);
  await button(page, '撤销编辑').click();
  await saved(page, [b.name, 'card', a.name]);
  await page.reload();
  await third.waitFor();
  await fits(editor);
  await checkArchive(page, [b, 'card', a]);

  // Return to a single local cover and verify its original pixels survive a reload.
  await third.click();
  await button(page, '移除当前配图').click();
  await saved(page, [b.name, 'card']);
  await button(page, '选中第 2 张').click();
  await button(page, '移除当前配图').click();
  await singlePage('local', b.name);
  await page.reload();
  await singlePage('local', b.name);
  await checkArchive(page, [b]);
  const transfer = button(page, '转到其他平台');
  assert.ok(await transfer.isDisabled());
  assert.match(await transfer.getAttribute('title'), /本机图片/);
  const noteBody = editor.getByLabel('笔记正文', { exact: true });
  const draft = '周末将有两场活动。';
  await noteBody.fill(draft);
  assert.ok(await transfer.isEnabled());

  // Start without any pages, then restore the same local cover for the reflow check.
  await button(page, '移除当前配图').click();
  await editor.locator('.news-note-main-photo').waitFor({ state: 'hidden' });
  await saved(page, []);
  await noteBody.focus();
  const mixed = { ...a, name: '图文投稿.png' };
  for (const type of ['text/plain', 'text/html']) {
    assert.equal(await transferImage(noteBody, mixed, 'paste', type), false, type + ' 应保留默认粘贴');
    assert.equal(await editor.locator('.news-note-main-photo:visible').count(), 0);
  }
  assert.equal(await transferImage(noteBody, b, 'paste'), true, '纯图粘贴应阻止默认行为');
  await singlePage('local', b.name);
  assert.equal(await noteBody.inputValue(), draft);
  assert.ok(await noteBody.evaluate(el => el === document.activeElement), '粘贴截图后正文应保持焦点');

  const images = page.locator('.news-note-images');
  await images.waitFor();
  assert.ok(await transferImage(images, a, 'drop'), '发布配图应接受文件拖放');
  const second = button(page, '选中第 2 张');
  await second.waitFor();
  await saved(page, [b.name, a.name]);
  await second.click();
  await button(page, '移除当前配图').click();
  await second.waitFor({ state: 'detached' });
  await singlePage('local', b.name);

  // A local cover must stay put when the automatic pages behind it reflow.
  const agenda = Array.from({ length: 28 }, (_, i) =>
    `第 ${i + 1} 组，活动开始前十分钟在图书馆门口集合，请按照分组顺序入场。`).join('\n');
  await button(page, '文字做图').click();
  const copy = dialog.getByLabel('图上正文', { exact: true });
  await copy.fill(agenda);
  await dialog.locator('.xhs-card-pager').waitFor();
  await button(dialog, '加入笔记').click();
  await third.click();
  await button(page, '编辑图卡').click();
  assert.equal(await copy.inputValue(), agenda);
  assert.match(await dialog.locator('.xhs-card-pager span').innerText(), /^2 \/ /);
  await copy.fill('改在图书馆东门集合。');
  await button(dialog, '保存修改').click();
  await third.waitFor({ state: 'detached' });
  await page.waitForFunction(key => {
    const pages = JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu.extra.xhsPages;
    return pages.length === 2 && pages[0].kind === 'local' && pages[1].body === '改在图书馆东门集合。';
  }, key);
  await button(page, '撤销编辑').click();
  await third.click();
  await button(page, '编辑图卡').click();
  assert.equal(await copy.inputValue(), agenda);
  await button(dialog, '保存修改').click();
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await button(page, '重做编辑').isEnabled(), '原样保存多页图卡不能清空重做记录');
  await button(page, '重做编辑').click();
  await third.waitFor({ state: 'detached' });
  await saved(page, [b.name, 'card'], ['', '改在图书馆东门集合。', []]);
  assert.deepEqual(unexpected, []);
}

runCases([{ name: 'xhsPages', route: 'xiaohongshu', seed: {}, run }])
  .catch(error => { console.error(error); process.exitCode = 1; });
