// node apps/web/scripts/test-xhs-reference-browser.cjs [dist]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const key = 'mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu';
const cover = { kind: 'card', id: 'cover', theme: 'blue', title: '校园观鸟手记', body: '清晨的湖边', photoIds: [] };
const seed = { [key]: { activeChannelKey: 'xiaohongshu', selectedChannels: ['xiaohongshu'],
  channelContent: { xiaohongshu: { manual: true, markdownText: '', extra: { plainBody: true, xhsPages: [cover] } } } } };
const note = '今天第一次在湖边看见翠鸟，你们也见过吗？';
const paragraphs = ['上周的观鸟活动回顾', '沿湖慢走，留意低垂的树枝。', '上次报名已截止。', '远远观察，别惊动水鸟。'];
const selected = [paragraphs[1], paragraphs[3]].join('\n\n');
const revised = selected.replace('沿湖慢走', '沿东岸慢走');
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function run(page, check) {
  await page.setViewportSize({ width: 390, height: 844 });
  const origin = new URL(page.url()).origin, calls = [];
  await page.route(url => url.origin === origin && url.pathname === '/api/ai/news/publications', route => {
    calls.push(route.request().method());
    return route.fulfill({ json: { items: [], hasMore: false } });
  });

  const editor = page.getByRole('tabpanel', { name: '编辑稿件' });
  const body = editor.getByLabel('笔记正文', { exact: true });
  const material = page.locator('#news-source-material');
  const credit = page.getByRole('region', { name: '已发稿参考' });
  const design = page.getByRole('dialog', { name: '设计配图' });
  const copy = design.getByLabel('图上正文', { exact: true });
  const second = button(editor, '选中第 2 张');
  async function intact() {
    assert.equal(await body.inputValue(), note);
    assert.equal(await material.inputValue(), selected);
    await credit.getByText('写作材料 · 微博', { exact: true }).waitFor();
  }

  async function saved(text) {
    await page.waitForFunction(([key, text]) =>
      JSON.parse(localStorage.getItem(key))?.channelContent?.xiaohongshu?.extra?.xhsPages?.[1]?.body === text, [key, text]);
    const draft = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    const content = draft.channelContent.xiaohongshu;
    assert.equal(content.markdownText, note);
    assert.equal(draft.formValues.sourceMaterial, selected);
    assert.deepEqual(draft.publicationClips.map(({ kind, platform, text }) => [kind, platform, text]),
      [['material', 'weibo', selected]]);
    const pages = content.extra.xhsPages;
    assert.deepEqual(pages, [cover, { kind: 'card', id: pages[1].id, theme: cover.theme, title: '', body: text, photoIds: [] }]);
    await intact();
    return pages[1].id;
  }

  await body.fill(note);
  await check('entry', 'materials', 'writer', { restart: true });
  assert.deepEqual(calls, []);
  await button(page, '参考已发稿').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, '粘贴原稿').click();
  await dialog.getByLabel('来源平台').selectOption('weibo');
  await dialog.getByLabel('已发正文').fill(paragraphs.join('\n\n'));
  await button(dialog, '选段').click();
  // Skip the suggested title and select out of order. The card must follow the source.
  for (const index of [3, 1]) await dialog.getByRole('checkbox', { name: paragraphs[index], exact: true }).check();
  await button(dialog, '加入写作材料').click();
  await dialog.waitFor({ state: 'hidden' });
  await intact();

  await button(editor, '文字做图').click();
  await copy.fill('');
  await button(design, '从材料取字').click();
  assert.equal(await copy.inputValue(), selected);
  await button(design, '加入笔记').click();
  await design.waitFor({ state: 'hidden' });
  const cardId = await saved(selected);
  await check('add', 'materials', 'writer', { restart: true });

  await page.reload();
  await second.click();
  await intact();
  await page.getByRole('tab', { name: '预览', exact: true }).click();
  const preview = page.getByRole('tabpanel', { name: '稿件预览' });
  assert.equal(await preview.locator('article > p').textContent(), note);
  assert.equal(await preview.locator('figure[data-page="card"] figcaption').textContent(), '2 / 2');
  await page.getByRole('tab', { name: '编辑', exact: true }).click();
  assert.equal(await second.getAttribute('aria-pressed'), 'true');
  // Reloading a saved note only needs the viewer. Measure the optional designer separately.
  await check('restored', 'materials', 'writer', { idle: true, restart: true });
  await button(editor, '编辑图卡').click();
  assert.equal(await copy.inputValue(), selected);
  await copy.fill(revised);
  await button(design, '保存修改').click();
  await design.waitFor({ state: 'hidden' });
  assert.equal(await saved(revised), cardId);
  await button(page, '撤销编辑').click();
  assert.equal(await saved(selected), cardId);
  await second.click();
  await button(editor, '编辑图卡').click();
  assert.equal(await copy.inputValue(), selected);
  await copy.press('Escape');
  await design.waitFor({ state: 'hidden' });
  await check('undo', 'materials', 'writer', { delta: 7500 });
  assert.deepEqual(calls, ['GET']);

  // Shorten an imported manuscript, then bring back the exact delivery copy.
  async function replaceText(name, text) {
    await page.getByLabel('选择本地文稿').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    const intake = page.getByRole('dialog', { name: '导入文稿', exact: true });
    await button(intake, '替换本稿').click();
    await intake.waitFor({ state: 'hidden' });
  }
  const source = note + '\n\n' + paragraphs[1];
  await replaceText('观鸟手记.txt', source);
  assert.equal(await body.inputValue(), source);
  await body.fill(note);
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, '下载图文包').click()]);
  const zip = await require('jszip').loadAsync(await require('node:fs/promises').readFile(await file.path()));
  await file.delete();
  const delivered = await zip.file('正文.txt').async('string');
  assert.equal(delivered, note);
  await replaceText('正文.txt', delivered);
  await page.reload();
  await second.waitFor();
  assert.equal(await body.inputValue(), note);
  const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu, key);
  const restored = await read();
  assert.deepEqual(restored.extra.xhsPages.map(p => p.id), [cover.id, cardId]);
  await button(page, '撤销编辑').click();
  assert.equal(await body.inputValue(), source);
  await page.waitForFunction(([key, text]) =>
    JSON.parse(localStorage.getItem(key)).channelContent.xiaohongshu.markdownText === text, [key, source]);
  const undone = await read();
  assert.deepEqual(undone.extra.xhsPages, restored.extra.xhsPages);
  const original = { label: '观鸟手记.txt', title: '', body: source };
  assert.deepEqual(restored.original, original);
  assert.deepEqual(undone.original, original);
}

runCases([{ name: 'xhsReference', route: 'xiaohongshu', seed, run }])
  .catch(error => { console.error(error); process.exitCode = 1; });
