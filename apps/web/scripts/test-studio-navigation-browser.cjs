// Same offline production build and API fixtures as the entry budgets.
const assert = require('node:assert/strict');
const { runCases, wx, saved, long, articleKey, denySave, expectProtected, inputArticle } = require('./test-studio-entry-budget.cjs');

const monitor = wx + '?view=monitor';
const tab = (p, name) => p.getByRole('tab', { name, exact: true });
const ready = p => p.getByText('尚未添加监控目标').waitFor();
const editor = p => p.locator('.news-edit-document.ProseMirror[contenteditable=true]');
const menu = p => p.getByRole('button', { name: /切换编辑类型/ }).click();
const mainNav = (p, name) => p.locator('nav.mamage-nav-links').getByText(name, { exact: true });
const restored = saved('content', long);
const editing = 'wechat-monitor wechat-writing writer pm news-article-editor';
const cases = [];

cases.push({ name: 'direct', route: 'weibo', seed: restored, async run(p, check) {
  await p.getByRole('textbox', { name: '微博正文', exact: true }).waitFor();
  await check('social', 'materials', 'writer', { idle: true });
  await menu(p);
  const shortcut = p.getByRole('menuitem', { name: '推文观察', exact: true });
  assert.equal(await p.getByRole('menuitemradio').count(), 6);
  await shortcut.press('Enter');
  await p.waitForURL('**/function/' + monitor);
  await ready(p);
  await check('monitor', 'transfer', 'writer wechat-monitor', { idle: true, delta: 14000 });
  await p.goBack();
  await p.getByRole('textbox', { name: '微博正文', exact: true }).waitFor();
  await p.goForward();
  await ready(p);
  await check('forward', 'transfer', 'writer wechat-monitor', { idle: true, delta: 0 });
} });

cases.push({ name: 'return', route: monitor, seed: restored, async run(p, check) {
  await ready(p);
  await check('cold', 'monitor', 'wechat-monitor', { idle: true });
  await mainNav(p, '关于').click();
  await p.waitForURL('**/about');
  await check('leave', 'monitor', 'wechat-monitor', { delta: 0, restart: true });
  await p.reload();
  await mainNav(p, '全媒体编辑台').click();
  await p.waitForURL('**/function/' + monitor);
  await ready(p);
  assert.equal(await editor(p).count(), 0);
  await check('resumed', 'monitor', 'wechat-monitor', { idle: true });
  await tab(p, '内容创作').click();
  await inputArticle(p, long);
  const value = await p.getByRole('textbox', { name: '稿件正文', exact: true }).inputValue();
  await mainNav(p, '关于').click();
  await p.waitForURL('**/about');
  await mainNav(p, '全媒体编辑台').click();
  await p.waitForURL('**/function/' + wx);
  await editor(p).waitFor();
  await p.locator('details.news-source-editor summary').click();
  assert.ok(await p.getByRole('textbox', { name: '稿件正文', exact: true }).inputValue() === value, 'navigation lost an edit');
  await check('writing', 'combined', editing, { idle: true });
} });

async function checkImmediate(p, check, resume) {
  await ready(p);
  await check('direct', 'monitor', 'wechat-monitor', { idle: true, restart: true });
  // A fresh writing URL must start the import by the first frame, even after a monitor visit.
  await p.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.wechat-view-tabs')) return;
      observer.disconnect();
      performance.mark('studio-tabs');
      requestAnimationFrame(() => performance.mark('studio-frame'));
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await p.goto(new URL('/function/' + wx, p.url()).href);
  if (resume) await inputArticle(p, long);
  else await p.getByRole('button', { name: '新建推文', exact: true }).click({ trial: true });
  const timing = await p.evaluate(() => ({
    tabs: performance.getEntriesByName('studio-tabs')[0].startTime,
    frame: performance.getEntriesByName('studio-frame')[0].startTime,
    writing: performance.getEntriesByType('resource').find(r => /\/bundle\.wechat-writing\..*\.js$/.test(r.name))?.startTime,
  }));
  assert.ok(timing.writing <= timing.frame, 'Delayed writing import ' + JSON.stringify(timing));
  if (resume) await check('input', 'content', 'wechat-writing writer pm news-article-editor', { idle: true });
  else await check('library', 'library', 'wechat-writing composer', { idle: true });
}

for (const resume of [false, true]) cases.push({
  name: resume ? 'immediate' : 'immediateNew', route: monitor, seed: resume ? restored : {},
  run: (p, check) => checkImmediate(p, check, resume),
});

cases.push({ name: 'quick', route: wx, seed: restored, async run(p, check) {
  await tab(p, '推文观察').click();
  await ready(p);
  await p.goBack();
  await inputArticle(p, long);
  await check('back', 'combined', editing, { idle: true });
} });

cases.push({ name: 'unsaved', route: monitor, seed: restored, async run(p, check) {
  await ready(p);
  await tab(p, '内容创作').click();
  await editor(p).waitFor();
  await denySave(p, articleKey);
  await inputArticle(p, long);
  await p.locator('.wechat-autosave.is-error').waitFor();
  const original = await editor(p).elementHandle();
  const verify = async () => {
    assert.ok(await original.evaluate(node => node.isConnected && node.innerText.includes('现场补记')));
    assert.equal(await p.evaluate(key => localStorage.getItem(key).includes('现场补记'), articleKey), false);
    await expectProtected(p);
  };
  await check('edit', 'combined', editing, { idle: true });
  const cancel = p.waitForEvent('dialog').then(d => d.dismiss());
  await Promise.all([cancel, p.goBack()]);
  await p.waitForURL('**/function/' + wx);
  await verify();
  await menu(p);
  const reject = p.waitForEvent('dialog').then(d => d.dismiss());
  await Promise.all([reject, p.getByRole('menuitemradio', { name: '微博', exact: true }).click()]);
  assert.equal(new URL(p.url()).pathname, '/function/' + wx);
  await verify();
  p.once('dialog', d => d.accept());
  await tab(p, '推文观察').click();
  await ready(p);
  p.once('dialog', d => d.accept());
  await p.goBack();
  await editor(p).waitFor();
  await verify();
  await check('retained', 'combined', editing, { delta: 0 });
} });

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
