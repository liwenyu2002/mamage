const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const babel = require('@babel/core');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.resolve(root, '../server/package.json'))('playwright');
const origin = 'http://news-typing.fixture';
const typed = [...'逐字录入验证校园报道保存'];
const variants = [
  { channel: 'press_release', route: '/function/news', title: '校园新闻稿', key: 'mamage.aiNewsWriter.draft.v2:71:82:press_release' },
  { channel: 'wechat_article', route: '/function/wechat-composer', title: '校园公众号内容稿', key: 'mamage.aiNewsWriter.draft.v2:71:82' },
];

// Only the in-memory fixture bundle is instrumented. Work units are input sizes
// for full-document operations, and inclusive times can overlap across probes.
const probes = {
  'AiNewsWriter.jsx': { NewsWriter: '0' },
  'NewsArticleEditor.jsx': {
    NewsArticleEditor: '0', dispatchTransaction: 'Number(transaction.docChanged)',
    decorations: 'state.doc.childCount', hasEmptyBody: 'doc.childCount', updateMeta: 'doc.childCount',
  },
  'NewsBlockControls.jsx': {
    NewsBlockControls: '0', measure: 'editorRef.current?.state.doc.childCount ?? 0',
    gaps: "block.style !== 'photo' || block.groupStart ? index : 0",
  },
  'NewsDraftChat.jsx': { NewsDraftChat: '0' },
  'utils/newsEditorModel.js': {
    editorDocument: 'markdown?.length ?? 0', editorMarkdown: 'doc.childCount', editorPhotoGroups: 'doc.childCount',
  },
  'utils/newsArticle.js': { articleImageSources: 'markdown?.length ?? 0', withoutImageCaptions: 'markdown?.length ?? 0' },
  'utils/newsArticlePreview.js': { countVisibleChars: 'md?.length ?? 0', renderNewsPreviewHtml: 'markdown?.length ?? 0', renderNewsPreviewBody: 'markdown?.length ?? 0' },
  'utils/newsWriterState.js': { recordNewsEdit: '0' },
};

function instrument(source, filename, targets) {
  const { types: t, template } = babel;
  const result = babel.transformSync(source, {
    filename, babelrc: false, configFile: false, parserOpts: { plugins: ['jsx'] },
    plugins: [() => ({
      visitor: {
        Function(target) {
          const { node, parentPath } = target;
          const enclosingCall = parentPath.isCallExpression() && parentPath.node.arguments[0] === node
            && parentPath.parentPath.isVariableDeclarator() ? parentPath.parentPath.node.id.name : '';
          const name = node.id?.name || (parentPath.isVariableDeclarator() ? parentPath.node.id.name :
            parentPath.isObjectProperty() ? parentPath.node.key.name : enclosingCall);
          if (!Object.hasOwn(targets, name) || !t.isBlockStatement(node.body)) return;
          const hooks = t.memberExpression(t.identifier('window'), t.identifier('newsTypingProbe'));
          const units = template.expression.ast(targets[name]);
          if (name === 'gaps') {
            node.body.body.unshift(t.expressionStatement(t.callExpression(t.memberExpression(hooks, t.identifier('count')),
              [t.stringLiteral('gapPrefix'), units])));
            return;
          }
          const start = target.scope.generateUidIdentifier('measure');
          const enter = t.variableDeclaration('const', [t.variableDeclarator(start, t.callExpression(
            t.memberExpression(hooks, t.identifier('begin')), [t.stringLiteral(name), units],
          ))]);
          const finish = t.expressionStatement(t.callExpression(t.memberExpression(hooks, t.identifier('end')), [start]));
          node.body.body = [enter, t.tryStatement(t.blockStatement(node.body.body), null, t.blockStatement([finish]))];
        },
      },
    })],
  });
  return result.code;
}

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-article-typing-fixture.jsx');
  const src = path.join(root, 'src');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'news-article-typing-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import AiNewsWriter from './AiNewsWriter';
          import './global.css';
          const channel = location.pathname === '/function/news' ? 'press_release' : 'wechat_article';
          createAppRoot().render(<AiNewsWriter currentUser={{ id: 71, permissions: ['ai.generate'] }}
            workspaceId={82} initialChannelKey={channel} />);
        `;
      },
      transform(source, id) {
        const targets = probes[path.relative(src, id)];
        if (targets) return instrument(source, id, targets);
      },
    }],
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => '<link rel="stylesheet" href="/' + file.fileName + '">').join('');
  const entry = output.find(file => file.isEntry).fileName;
  return {
    html: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      styles + '<div id="root"></div><script type="module" src="/' + entry + '"></script>',
    assets: new Map(output.map(asset => ['/' + asset.fileName, asset])),
  };
}

async function setup(page, fixture, variant, paragraphs) {
  const { channel, key, title } = variant;
  const markdown = ['# ' + title, ...paragraphs].join('\n\n');
  await page.addInitScript(({ channel, key, title, markdown }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      channelContent: { [channel]: { manual: true, title, markdownText: markdown } },
      selectedChannels: [channel], activeChannelKey: channel,
    }));
    window.newsTypingProbe = {
      enabled: false, rows: {}, writes: [],
      count(name, units) {
        if (!this.enabled) return null;
        const row = this.rows[name] ??= { calls: 0, units: 0, milliseconds: 0 };
        row.calls++;
        row.units += units;
        return row;
      },
      begin(name, units) {
        const row = this.count(name, units);
        return row && { row, at: performance.now() };
      },
      end(sample) {
        if (sample) sample.row.milliseconds += performance.now() - sample.at;
      },
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name === key && window.newsTypingProbe.enabled) window.newsTypingProbe.writes.push(value.length);
      return setItem.call(this, name, value);
    };
  }, { channel, key, title, markdown });
  const apiRequests = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      errors.push('Unexpected request origin ' + url.origin);
      return route.abort();
    }
    if (url.pathname === variant.route) return route.fulfill({ contentType: 'text/html', body: fixture.html });
    const asset = fixture.assets.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'application/javascript' : 'text/css',
      body: asset.code || asset.source });
    apiRequests.push(url.pathname);
    if (url.pathname === '/api/ai/news/capabilities') return route.fulfill({ json: {
      generationAvailable: false, channels: variants.map(({ channel }) => ({ key: channel })),
    } });
    if (['/api/ai/news/recoverable-drafts', '/api/wechat-compositions/content-templates'].includes(url.pathname)) {
      return route.fulfill({ json: { items: [] } });
    }
    errors.push('Unexpected request ' + url.pathname);
    return route.fulfill({ json: {}, status: 404 });
  });
  return { apiRequests, errors, markdown };
}

async function measure(page, fixture, variant, count) {
  const paragraphs = Array.from({ length: count }, (_, i) =>
    `第${String(i + 1).padStart(3, '0')}段：学生在报告厅介绍实践项目，教师就调查过程和实施计划提出建议。会后，各小组汇总讨论记录并整理素材。`);
  const { apiRequests, errors, markdown } = await setup(page, fixture, variant, paragraphs);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
  await page.goto(origin + variant.route);
  const editor = page.locator('.ProseMirror.news-edit-document');
  const index = Math.floor(count / 2);
  const target = editor.getByRole('textbox', { name: '正文段落 ' + (index + 1), exact: true });
  const original = paragraphs[index];
  const finalText = original + typed.join('');
  await target.click();
  await target.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.waitForFunction(({ key, text }) => JSON.parse(localStorage.getItem(key) || '{}').channelContent &&
    document.querySelector('.ProseMirror')?.textContent.includes(text), { key: variant.key, text: original });
  await page.waitForLoadState('networkidle');
  assert.equal(await editor.locator('.news-edit-paragraph').count(), count);
  const apiBefore = apiRequests.length;
  const before = await metric();
  await editor.evaluate(element => {
    const changes = new Set(), rootChanges = new Set();
    const observer = new MutationObserver(records => records.forEach(({ target, type, attributeName }) => {
      const node = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
      const block = node?.closest('[data-news-index]');
      if (block) changes.add(block.dataset.newsIndex);
      else if (node === element) rootChanges.add(attributeName ?? type);
    }));
    observer.observe(element, { childList: true, characterData: true, attributes: true, subtree: true });
    window.newsTypingDom = { observer, changes, rootChanges, initial: [...element.children] };
    window.newsTypingProbe.enabled = true;
  });
  let expected = original;
  for (const character of typed) {
    await page.keyboard.insertText(character);
    expected += character;
    await target.evaluate((element, expected) => {
      const caret = document.getSelection()?.focusNode;
      if (!caret || !element.contains(caret) || element.textContent !== expected) {
        throw new Error('Typing failed to update the paragraph and retain its caret: ' + expected);
      }
    }, expected);
  }
  await page.waitForFunction(({ key, channel, expected }) => JSON.parse(localStorage.getItem(key) || '{}')
    .channelContent?.[channel]?.markdownText === expected,
  { key: variant.key, channel: variant.channel, expected: markdown.replace(original, finalText) });
  const after = await metric();
  const result = await editor.evaluate(element => {
    const probe = window.newsTypingProbe;
    probe.enabled = false;
    const { observer, initial, changes, rootChanges } = window.newsTypingDom;
    observer.disconnect();
    return {
      probes: Object.fromEntries(Object.entries(probe.rows).map(([name, row]) =>
        [name, { ...row, milliseconds: Number(row.milliseconds.toFixed(2)) }])),
      writes: probe.writes, changedBlocks: [...changes], rootChanges: [...rootChanges],
      unchangedNodesRetained: initial.filter((node, i) => node === element.children[i]).length,
    };
  });
  assert.equal(await target.textContent(), finalText);
  assert.equal(await editor.locator('.news-edit-paragraph').count(), count);
  assert.ok(result.unchangedNodesRetained >= count, 'editing one paragraph should retain untouched document nodes');
  assert.deepEqual(result.changedBlocks, [String(index + 1)]);
  assert.ok(result.writes.length >= 1, 'draft should reach local storage');
  assert.equal(result.probes.editorDocument?.calls ?? 0, 0, 'local typing should not reparse the document into ProseMirror');
  assert.equal(result.probes.renderNewsPreviewBody?.calls ?? 0, 0, 'closed preview should not build a detached document');
  assert.equal(result.probes.renderNewsPreviewHtml?.calls ?? 0, 0, 'closed preview should not render');
  assert.equal(apiRequests.length, apiBefore, 'typing should not call an API');
  assert.deepEqual(errors, []);

  await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
  assert.equal(await target.textContent(), original, 'adjacent typing remains one undo step');
  await page.getByRole('button', { name: '重做编辑', exact: true }).click();
  await page.waitForFunction(({ key, channel, expected }) => JSON.parse(localStorage.getItem(key) || '{}')
    .channelContent?.[channel]?.markdownText === expected,
  { key: variant.key, channel: variant.channel, expected: markdown.replace(original, finalText) });
  await page.reload();
  await target.waitFor();
  assert.equal(await target.textContent(), finalText, 'draft survives reload');
  assert.deepEqual(errors, []);
  return {
    channel: variant.channel, paragraphs: count, charactersTyped: typed.length,
    layouts: after.LayoutCount - before.LayoutCount, styleRecalculations: after.RecalcStyleCount - before.RecalcStyleCount,
    scriptMs: Math.round((after.ScriptDuration - before.ScriptDuration) * 1000), ...result,
  };
}

async function verifyCompactGutter(page, fixture, width) {
  const variant = variants[0];
  const paragraphs = ['这是第一段正文，用来检查窄屏菜单。', '这是第二段正文，用来检查插段与块移动。'];
  const { errors } = await setup(page, fixture, variant, paragraphs);
  await page.goto(origin + variant.route);
  const paper = page.locator('.news-article-editor');
  const body = paper.locator('.news-edit-document');
  const handle = paper.getByRole('button', { name: '编辑第 2 个内容块', exact: true });
  const insert = paper.getByRole('button', { name: '在第 3 个位置插入段落', exact: true });
  await handle.waitFor();
  const measured = await paper.evaluate(element => {
    const rect = node => {
      const { left, right, width } = node.getBoundingClientRect();
      return { left, right, width };
    };
    return { paper: rect(element), body: rect(element.querySelector('.news-edit-document')),
      handle: rect(element.querySelector('[data-news-block-handle="1"]')),
      insert: rect(element.querySelector('[data-news-insert-index="2"] button')),
      scrollWidth: document.documentElement.scrollWidth };
  });
  console.log(JSON.stringify({ width, compactGutter: measured }));
  assert.equal(measured.scrollWidth, width, 'the compact gutter must not scroll the page horizontally');
  assert.ok(measured.body.left - measured.paper.left <= 24, 'mobile paper should not reserve a wide inner gutter');
  assert.ok(measured.handle.left >= 4 && measured.handle.right <= measured.body.left,
    'the handle should stay in view and outside the editable text');
  assert.ok(measured.handle.width >= 32, 'the touch target should retain its width');
  assert.ok(measured.insert.left >= 4 && measured.insert.right <= measured.body.left,
    'the insertion button should remain reachable outside the text column');

  await handle.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('dialog', { name: '段落操作', exact: true });
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await handle.evaluate(element => document.activeElement === element));

  await handle.tap();
  await menu.getByRole('button', { name: '下移内容块 2', exact: true }).tap();
  assert.deepEqual(await body.locator('.news-edit-paragraph').allTextContents(), paragraphs.toReversed());
  await insert.tap();
  await page.keyboard.insertText('从窄屏插入的新段落。');
  assert.deepEqual(await body.locator('.news-edit-paragraph').allTextContents(),
    [paragraphs[1], '从窄屏插入的新段落。', paragraphs[0]]);
  assert.deepEqual(errors, []);
}

async function main() {
  const fixture = await bundle();
  const browser = await chromium.launch();
  try {
    for (const width of [320, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true,
        hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(7500);
        await verifyCompactGutter(page, fixture, width);
      } finally { await context.close(); }
    }
    for (const variant of variants) for (const count of [150, 300]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(7500);
        console.log(JSON.stringify(await measure(page, fixture, variant, count)));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
