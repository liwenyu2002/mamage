const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://wechat-content-conflicts.fixture';
const workflow = 'mamage.wechat.workflow.v1:7:1';
const active = workflow + ':active-article';
const state = workflow + ':article:fixture';
const contentPrefix = 'mamage.aiNewsWriter.draft.v2:7:1:article:';
const content = contentPrefix + 'fixture';
const layout = 'wechat-composer-draft.v2:7:1:ai:article:fixture';
const previous = layout + ':previous';
const writer = (title, markdownText, localDraftRevision) => ({
  localDraftRevision, activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
  channelContent: { wechat_article: { title, markdownText, manual: true } },
});
const canvas = html => ({ doc: [{ uid: 'p', kind: 'para', html }] });
const pending = (baseRevision) => ({
  mode: 'ai', stage: 'content', pendingContent: { baseRevision, restoreId: 'old-restore',
    article: { title: '待回写旧稿', markdown: '旧排版正文。', photos: [], extra: { workspaceRestoreId: 'old-restore' } } },
});
let browser, html, assets;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-content-conflicts-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'wechat-content-conflicts-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import {createAppRoot} from './createAppRoot';
        import WechatWorkspace from './WechatWorkspace';
        import './global.css';
        import './ui/liquidGlassKit.css';
        const app = createAppRoot();
        window.openWorkspace = (id = 7) => app.render(<WechatWorkspace key={id} currentUser={{ id }} workspaceId={1}/>);
      ` : null,
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const sheets = output.filter(file => file.fileName.endsWith('.css')).map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  html = `<!doctype html><meta charset="utf-8">${sheets}<div id="root"></div>
    <div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div>
    <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>`;
  assets = new Map(output.map(asset => ['/' + asset.fileName, asset]));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function fixture(t, intercept) {
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  t.after(() => context.close());
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = assets.get(url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'text/javascript' : 'text/css', body: file.code || file.source });
    if (url.pathname.startsWith('/api/')) return intercept?.(route, url) || route.fulfill({ json: { items: [] } });
    return route.fulfill({ contentType: 'text/html', body: html });
  });
  return async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(origin + '/function/wechat-composer');
    await page.waitForFunction(() => window.openWorkspace);
    return page;
  };
}

const save = (page, values) => page.evaluate(values => {
  for (const [key, value] of Object.entries(values)) localStorage.setItem(key, JSON.stringify(value));
}, values);
const read = (page, key) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const openWorkspace = page => page.evaluate(() => window.openWorkspace());
const dialog = page => page.getByRole('dialog', { name: '删除草稿', exact: true });
const selectDelete = async page => {
  await page.locator('.wxc-manager-card').filter({ hasText: '待删除内容' }).getByRole('button', { name: '删除草稿' }).click();
  await dialog(page).waitFor();
};
const confirmDelete = page => dialog(page).getByRole('button', { name: '删除', exact: true }).click();
const title = page => page.getByRole('textbox', { name: '稿件标题', exact: true });

const published = { kind: 'material', title: '去年报道', text: '去年的现场记录。', platformName: '公众号',
  url: 'https://example.test/last-year' };
const style = { ...published, kind: 'style', title: '参考范文', text: '只借写法的段落。' };
const excerpt = { ...published, kind: 'layout', title: '排版来源', text: '校友回忆原文。', uids: ['append'] };
const sourcedDraft = { ...writer('本次校庆', '采访记录。', 'first'), formValues: { sourceMaterial: published.text },
  publicationClips: [published, style], referenceArticle: style.text };
const sourcedLayout = { title: '本次校庆', sourceDocument: { title: '本次校庆', markdown: '采访记录。', contentOrder: ['p'] },
  doc: [...canvas('采访记录。').doc, { uid: 'append', kind: 'para', html: excerpt.text }], layoutClips: [excerpt] };

test('排版改写、回写、再次试排与刷新保留本机出处和待选生成稿，备份不带私有选段', async t => {
  const backups = [];
  const job = { channelKey: 'wechat_article', jobId: 52, status: 'succeeded' };
  const tab = await fixture(t, (route, url) => {
    if (url.pathname === '/api/ai/news/batches/51') {
      return route.fulfill({ json: { batchId: 51, status: 'succeeded', jobs: [job] } });
    }
    if (url.pathname === '/api/wechat-compositions' && route.request().method() === 'POST') {
      backups.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { id: backups.length } });
    }
  });
  const a = await tab();
  const offer = { jobId: 52, keepOriginal: true, title: '生成稿', cleaned: '待对照的另一版。', result: {} };
  await save(a, { [active]: 'fixture', [state]: { mode: 'ai', stage: 'styled' }, [layout]: sourcedLayout,
    [content]: { ...sourcedDraft, batchId: 51, batchStatus: 'succeeded', channelJobs: { wechat_article: job },
      processedJobIds: [52], pendingResults: { wechat_article: offer } } });
  await a.evaluate(() => localStorage.setItem('mamage_jwt_token', 'fixture-7'));
  await openWorkspace(a);
  const button = name => a.getByRole('button', { name, exact: true });
  const sources = button('已发稿出处（1）');
  await sources.waitFor();
  const last = a.locator('.wxc-canvas-region .cve-para').last();
  await last.fill('核实后的校友回忆。');
  await last.press('Tab');
  await button('文字回写内容稿').click();
  await button('查看生成稿').waitFor();
  await a.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent.wechat_article.markdownText
    .includes('核实后的校友回忆。'), content);
  const saved = await read(a, content);
  assert.deepEqual(saved.publicationClips, sourcedDraft.publicationClips);
  assert.equal(saved.referenceArticle, style.text);
  assert.equal(saved.batchId, 51);
  assert.deepEqual(saved.processedJobIds, [52]);
  assert.deepEqual(saved.pendingResults.wechat_article, offer);
  assert.deepEqual((await read(a, previous)).layoutClips, [excerpt]);
  await button('保存内容稿备份').click();
  await a.locator('.mamage-toast.is-success').filter({ hasText: '内容稿已备份' }).waitFor();
  await button('确认内容，选择样式').click();
  await button('整篇试排').click();
  await button('使用此排版').click();
  await sources.waitFor();
  await button('保存排版稿备份').click();
  await a.locator('.mamage-toast.is-success').filter({ hasText: '排版稿已备份' }).waitFor();
  assert.deepEqual(backups.map(item => item.draftKind), ['content', 'layout']);
  for (const body of backups) {
    const data = JSON.stringify(body);
    for (const value of ['layoutClips', 'publicationClips', 'referenceArticle', published.url, style.text, excerpt.text]) {
      assert.ok(!data.includes(value), value);
    }
  }
  await a.reload();
  await a.waitForFunction(() => window.openWorkspace);
  await openWorkspace(a);
  await sources.click();
  const sourceDialog = a.getByRole('dialog', { name: '已发稿出处' });
  await sourceDialog.getByText(excerpt.text).waitFor();
  await sourceDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await a.getByRole('navigation', { name: '公众号制作进度' }).getByRole('button', { name: /内容草稿/ }).click();
  await button('查看生成稿').waitFor();
});

test('跨页冲突时将旧回写另存副本，保留旧稿材料和文风出处，不污染新版', async t => {
  const tab = await fixture(t);
  const a = await tab(), b = await tab();
  await save(a, { [active]: 'fixture', [state]: { mode: 'ai', stage: 'styled', layoutDirty: true },
    [layout]: sourcedLayout, [content]: sourcedDraft });
  await openWorkspace(a);
  await a.getByRole('button', { name: '已发稿出处（1）' }).waitFor();
  const newer = writer('另一个页面的新稿', '仅新版正文。', 'second');
  await save(b, { [content]: newer });
  await a.getByRole('button', { name: '文字回写内容稿' }).click();
  await a.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pendingContent?.article, state);
  await a.reload();
  await a.waitForFunction(() => window.openWorkspace);
  await openWorkspace(a);
  await a.getByRole('button', { name: '将旧稿恢复为副本' }).click();
  await a.waitForFunction(({ active, contentPrefix }) => {
    const id = JSON.parse(localStorage.getItem(active));
    return id !== 'fixture' && localStorage.getItem(contentPrefix + id);
  }, { active, contentPrefix });
  const copy = await read(a, contentPrefix + await read(a, active));
  assert.deepEqual(copy.publicationClips, sourcedDraft.publicationClips);
  assert.equal(copy.referenceArticle, style.text);
  assert.equal(copy.formValues.sourceMaterial, published.text);
  assert.ok(copy.channelContent.wechat_article.markdownText.includes(excerpt.text));
  assert.deepEqual(await read(b, content), newer);
});

test('恢复另一篇内容稿备份后不沿用旧材料出处和范文', async t => {
  const other = { id: 12, title: '另一篇报道', draftKind: 'content', isBackup: true,
    sourceDocument: { title: '另一篇报道', markdown: '另一篇正文。', formValues: { sourceMaterial: '新采访。' } } };
  const tab = await fixture(t, (route, url) => {
    if (url.pathname === '/api/wechat-compositions') return route.fulfill({ json: { items: [other] } });
    if (url.pathname === '/api/wechat-compositions/12') return route.fulfill({ json: other });
  });
  const a = await tab();
  await save(a, { [active]: 'fixture', [state]: { mode: 'ai', stage: 'content' }, [content]: sourcedDraft });
  await openWorkspace(a);
  await title(a).waitFor();
  await a.getByRole('button', { name: '查看备份' }).click();
  await a.getByRole('button', { name: '恢复内容稿', exact: true }).click();
  await a.getByRole('button', { name: '确认恢复' }).click();
  await a.waitForFunction(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.title === '另一篇报道', content);
  const saved = await read(a, content);
  assert.equal(saved.formValues.sourceMaterial, '新采访。');
  assert.equal(saved.referenceArticle, '');
  assert.deepEqual(saved.publicationClips || [], []);
  assert.equal(saved.channelContent.wechat_article.history[0].markdownText, '采访记录。');
});

test('删除确认保护另一标签页刚保存的排版和新增备份，重选后才清理', async t => {
  const tab = await fixture(t);
  const a = await tab(), b = await tab();
  const original = writer('待删除内容', '旧内容正文。', 'old');
  await save(a, { [content]: original, [layout]: canvas('旧排版') });
  await openWorkspace(a);
  await selectDelete(a);
  await save(b, { [layout]: canvas('新排版'), [previous]: canvas('新增备份') });
  await confirmDelete(a);
  await a.getByText('此稿件或本机备份已在另一个页面更新，未删除本机稿件').waitFor();
  assert.deepEqual(await read(a, content), original);
  assert.deepEqual(await read(a, layout), canvas('新排版'));
  assert.deepEqual(await read(a, previous), canvas('新增备份'));

  await selectDelete(a);
  await confirmDelete(a);
  await a.waitForFunction(keys => keys.every(key => localStorage.getItem(key) === null), [content, layout, previous]);
});

test('等待服务器删除时本机备份发生变化，保留整组本机稿件', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const tab = await fixture(t, (route, url) => {
    if (route.request().method() !== 'DELETE' || !url.pathname.endsWith('/42')) return;
    started.resolve();
    return release.promise.then(() => route.fulfill({ status: 204 }));
  });
  const a = await tab(), b = await tab();
  const original = { ...writer('待删除内容', '旧内容正文。', 'old'), batchId: 42 };
  await save(a, { [content]: original, [layout]: canvas('排版'), [previous]: canvas('旧备份') });
  await openWorkspace(a);
  await selectDelete(a);
  await confirmDelete(a);
  await started.promise;
  await save(b, { [previous]: canvas('新备份') });
  release.resolve();
  await a.getByText('此稿件或本机备份已在另一个页面更新，未删除本机稿件').waitFor();
  assert.deepEqual(await read(a, content), original);
  assert.deepEqual(await read(a, layout), canvas('排版'));
  assert.deepEqual(await read(a, previous), canvas('新备份'));
});

for (const baseRevision of ['old-version', undefined]) {
  test(`刷新拒绝${baseRevision ? '版本不匹配的' : '缺少版本的旧'}回写，并允许另存恢复`, async t => {
    const tab = await fixture(t);
    const a = await tab(), b = await tab();
    await save(a, { [active]: 'fixture', [state]: pending(baseRevision) });
    await save(b, { [content]: writer('本机新版', '新版正文。', 'new-version') });
    await a.reload();
    await a.waitForFunction(() => window.openWorkspace);
    await openWorkspace(a);
    await a.getByRole('alert').filter({ hasText: '内容稿已有更新或旧回写缺少版本记录' }).waitFor();
    assert.equal(await title(a).inputValue(), '本机新版');
    await title(a).fill('在新版上改标题');
    await a.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent.wechat_article.title === '在新版上改标题', content);
    assert.equal((await read(a, content)).channelContent.wechat_article.markdownText, '新版正文。');
    await a.getByRole('button', { name: '将旧稿恢复为副本' }).click();
    await a.waitForFunction(key => JSON.parse(localStorage.getItem(key)) !== 'fixture', active);
    const copyKey = contentPrefix + await read(a, active);
    await a.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent.wechat_article.markdownText === '旧排版正文。', copyKey);
    assert.equal((await read(a, content)).channelContent.wechat_article.markdownText, '新版正文。');
  });
}

test('刷新后仍可继续基于同一版本的未完成回写', async t => {
  const tab = await fixture(t);
  const a = await tab();
  await save(a, { [active]: 'fixture', [state]: pending('expected'), [content]: writer('当前稿', '待回写的现有正文。', 'expected') });
  await openWorkspace(a);
  await a.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent.wechat_article.markdownText === '旧排版正文。', content);
  assert.equal((await read(a, content)).channelContent.wechat_article.extra.workspaceRestoreId, 'old-restore');
  await a.waitForFunction(key => !JSON.parse(localStorage.getItem(key))?.pendingContent, state);
});

test('打开载入确认后另一个标签页保存时，旧正文不会应用到编辑器', async t => {
  const tab = await fixture(t);
  const a = await tab(), b = await tab();
  await save(a, { [active]: 'fixture', [state]: { mode: 'ai', stage: 'content' },
    [content]: writer('A 打开的内容稿', 'A 的正文。', 'opened'),
    ['wechat-composer-import.v2:7:1']: { title: '旧来稿', markdown: '另一份旧正文。', photos: [] } });
  await openWorkspace(a);
  const importDialog = a.getByRole('dialog', { name: '载入这份内容稿？' });
  await importDialog.waitFor();
  await title(a).waitFor({ state: 'attached' });
  await save(b, { [content]: writer('B 保存的新版', 'B 的新版正文。', 'newer') });
  await importDialog.getByRole('button', { name: '载入内容稿', exact: true }).click();
  await a.getByRole('alert').filter({ hasText: '内容稿已有更新或旧回写缺少版本记录' }).waitFor();
  assert.equal(await title(a).inputValue(), 'A 打开的内容稿');
  assert.equal((await read(b, content)).channelContent.wechat_article.markdownText, 'B 的新版正文。');
});


test('备份写入后丢回执时，原请求跨刷新重放，改稿、切账号和再次备份另建记录', { timeout: 25000 }, async t => {
  const stored = new Map(), posts = [];
  const dropped = new Set();
  const tab = await fixture(t, (route, url) => {
    const req = route.request();
    if (url.pathname !== '/api/wechat-compositions' || req.method() !== 'POST') return;
    const body = req.postDataJSON(), account = req.headers().authorization;
    const slot = account + ':' + body.draftKind;
    const key = slot + ':' + (body.clientRequestId || 'missing-' + posts.length);
    posts.push({ account, body });
    const previous = stored.get(key);
    if (previous) {
      if (JSON.stringify(previous.body) !== JSON.stringify(body)) {
        return route.fulfill({ status: 409, json: { error: 'CREATE_REQUEST_CHANGED', receipt: { id: previous.id } } });
      }
      return route.fulfill({ status: 201, json: { id: previous.id } });
    }
    const id = stored.size + 1;
    stored.set(key, { id, body });
    if (account === 'Bearer fixture-7' && !dropped.has(slot)) {
      dropped.add(slot);
      return route.abort('connectionreset');
    }
    return route.fulfill({ status: 201, json: { id } });
  });
  const a = await tab();
  const other = key => key.replace(':7:1', ':8:1');
  const original = writer('备份原标题', '用于备份的两段正文。\n\n第二段。', 'backup-original');
  const seed = { [active]: 'fixture', [state]: { mode: 'ai', stage: 'content' },
    [content]: original, [layout]: { ...canvas('独立排版正文。'), title: '排版稿标题' } };
  await save(a, { ...seed, ...Object.fromEntries(Object.entries(seed).map(([key, value]) => [other(key), value])) });
  const show = async (page, account) => {
    await page.waitForFunction(() => window.openWorkspace);
    await page.evaluate(id => {
      localStorage.setItem('mamage_jwt_token', 'fixture-' + id);
      window.openWorkspace(id);
    }, account);
  };
  const backup = async (page, label, lost = false) => {
    const completed = page.waitForRequest(req => req.method() === 'POST' &&
      new URL(req.url()).pathname === '/api/wechat-compositions');
    await page.getByRole('button', { name: '保存' + label + '备份', exact: true }).click();
    await completed;
    const notice = lost ? page.locator('.mamage-toast.is-error').filter({ hasText: 'Failed to fetch' })
      : page.locator('.mamage-toast.is-success').filter({ hasText: label + '已备份' });
    await notice.waitFor();
    return posts.at(-1);
  };

  await show(a, 7);
  const first = await backup(a, '内容稿', true);
  assert.match(first.body.clientRequestId, /^[a-zA-Z0-9_-]{1,64}$/);
  const b = await tab();
  await show(b, 8);
  const otherAccount = await backup(b, '内容稿');
  assert.equal(otherAccount.account, 'Bearer fixture-8');
  assert.notEqual(otherAccount.body.clientRequestId, first.body.clientRequestId);

  await a.reload();
  await show(a, 7);
  await title(a).fill('备份修改版');
  const changed = await backup(a, '内容稿');
  assert.equal(changed.body.title, '备份修改版');
  assert.notEqual(changed.body.clientRequestId, first.body.clientRequestId);
  await title(a).fill('备份原标题');
  const resumed = await backup(a, '内容稿');
  assert.deepEqual(resumed, first, '旧版本仍用提交时的名称、正文节点与请求号核对回执');
  const repeated = await backup(a, '内容稿');
  assert.notEqual(repeated.body.clientRequestId, first.body.clientRequestId);

  await a.getByRole('navigation', { name: '公众号制作进度' }).getByRole('button', { name: /排版稿/ }).click();
  const layoutFirst = await backup(a, '排版稿', true);
  assert.notEqual(layoutFirst.body.clientRequestId, first.body.clientRequestId);
  await a.reload();
  await show(a, 7);
  const resumedLayout = await backup(a, '排版稿');
  assert.deepEqual(resumedLayout, layoutFirst);
  assert.equal(posts.length, 7);
  assert.equal(stored.size, 5);
});
