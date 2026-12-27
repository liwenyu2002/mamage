// node apps/web/scripts/test-studio-interactions-browser.cjs [dist] [scenario ...]
const assert = require('node:assert/strict');
const { runCases, wx, saved, long } = require('./test-studio-entry-budget.cjs');

const button = (p, name) => p.getByRole('button', { name, exact: true });
const editor = p => p.locator('.news-edit-document.ProseMirror[contenteditable=true]');
const content = 'wechat-writing writer pm news-article-editor';
const seed = saved('content', long);
const cases = [];

cases.push({ name: 'warmTransfer', route: wx, seed, async run(p, check) {
  await editor(p).waitFor();
  await check('writing', 'content', content);
  await button(p, '转到其他平台').click();
  const target = button(p.getByRole('dialog', { name: '选一个编辑台' }), '微博');
  await target.waitFor();
  // An already mounted writer must not show a second route loading screen.
  const loading = await p.evaluateHandle(() => {
    let seen = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector('.mamage-route-loading')) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); return seen; };
  });
  await target.click();
  const accept = button(p.getByRole('dialog', { name: '取用公众号推文稿件' }), '直接编辑');
  await accept.waitFor();
  assert.equal(await loading.evaluate(stop => stop()), false, 'Warm transfer showed the route loader');
  await accept.click();
  const body = p.getByRole('textbox', { name: '微博正文' });
  assert.ok((await body.inputValue()).includes('长稿最后一句。'));
  await body.press('End');
  await p.keyboard.insertText('转稿补记');
  assert.ok((await body.inputValue()).includes('转稿补记'));
  await check('accepted', 'transfer', content, { delta: 0 });
} });

cases.push({ name: 'closedSource', route: wx, seed, async run(p, check) {
  const source = p.locator('details.news-source-editor');
  const toggle = source.locator('summary');
  const markdown = source.getByRole('textbox', { name: '稿件正文' });
  const last = editor(p).locator('.news-edit-paragraph').last();
  const append = async value => {
    await last.click();
    await p.keyboard.press('ArrowRight');
    await p.keyboard.press('End');
    assert.ok(await last.evaluate(node => {
      const selection = window.getSelection();
      return selection.isCollapsed && selection.anchorNode === node.lastChild && selection.anchorOffset === node.textContent.length;
    }), 'Expected the caret at the end of the last paragraph');
    await p.keyboard.insertText(value);
  };
  await append('正文补记');
  assert.equal(await source.locator('textarea').count(), 0, 'Collapsed source still mirrors the document');
  await toggle.click();
  const edited = long + '正文补记';
  assert.ok(await markdown.inputValue() === edited);
  await markdown.fill(edited + '源码补记');
  await last.filter({ hasText: '源码补记' }).waitFor();
  await toggle.click();
  await source.locator('textarea').waitFor({ state: 'detached' });
  await append('再次修改');
  await toggle.click();
  const expected = edited + '源码补记再次修改';
  assert.ok(await markdown.inputValue() === expected);
  await append('同步');
  await p.waitForFunction(value => document.querySelector('.news-source-editor textarea')?.value === value, expected + '同步');
  await p.getByRole('tab', { name: '预览', exact: true }).click();
  await p.locator('.news-article-preview').filter({ hasText: '再次修改同步' }).waitFor();
  await p.getByRole('tab', { name: '编辑', exact: true }).click();
  await last.waitFor();
  assert.equal(await source.locator('textarea').count(), 0);
  await toggle.click();
  assert.ok(await markdown.inputValue() === expected + '同步');
  await check('reopened', 'content', content);
} });

cases.push({ name: 'writingSettings', route: wx, seed, async run(p, check) {
  await editor(p).waitFor();
  await check('ready', 'content', content);
  const materials = button(p, '补充材料 / 重新生成');
  await materials.click();
  await p.locator('.news-more-options > summary').click();
  await p.locator('.news-writing-settings > summary').click();
  const choose = async (name, option) => {
    const control = p.getByRole('combobox', { name, exact: true });
    await control.click();
    await p.getByRole('option', { name: option, exact: true }).click();
    return control;
  };
  const type = await choose('文章类型', '活动报道');
  const length = await choose('篇幅', '500-800 字');
  await button(p, '收起材料').click();
  const last = editor(p).locator('.news-edit-paragraph').last();
  await last.click();
  await p.keyboard.press('End');
  const rewrites = await p.evaluateHandle(() => {
    let count = 0;
    const observer = new MutationObserver(rows => { count += rows.length; });
    document.querySelectorAll('.news-content-template textarea, .news-settings-grid textarea')
      .forEach(el => observer.observe(el, { childList: true, characterData: true, subtree: true }));
    return () => { observer.disconnect(); return count; };
  });
  await p.keyboard.insertText('现场补记');
  await last.filter({ hasText: '现场补记' }).waitFor();
  await check('typed', 'content', content, { delta: 0 });
  assert.equal(await rewrites.evaluate(stop => stop()), 0, 'Typing rewrote the hidden settings');
  await materials.click();
  assert.match(await type.innerText(), /活动报道/);
  assert.match(await length.innerText(), /500-800/);
} });

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
