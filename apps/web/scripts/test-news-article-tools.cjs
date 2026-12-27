const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createRequire, registerHooks } = require('node:module');
const JSZip = require('jszip');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.resolve(root, '../server/package.json'))('playwright');

test('供图署名保留原文位置，流程说明和征集通知仍是正文', () => {
  const { articleCredits, leadBody } = require('../src/utils/newsArticleReview.js');
  for (const [line, label] of [
    ['文字：王芳　供 图：李明　编辑：王老师', '供 图：李明'],
    ['**供　图：校团委**', '**供　图：校团委**'],
    ['图1 活动现场（摄 影：李明）', '（摄 影：李明）'],
  ]) {
    const parts = articleCredits(line).filter(part => part.photo);
    assert.equal(parts.length, 1, line);
    assert.equal(parts[0].value, label);
    assert.equal(line.slice(parts[0].offset, parts[0].offset + label.length), label);
  }
  for (const line of ['供图 规范与流程', '摄影 参赛作品征集通知', '供图 工作指南', '供图 社团开展主题活动']) {
    assert.deepEqual(articleCredits(line), [], line);
    assert.equal(leadBody(line), line);
  }
});

function resolveArticleImports(t) {
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(/^\.\/\w+$/.test(name) && context.parentURL?.includes('/src/utils/') ? name + '.js' : name, context);
    },
  });
  t.after(() => hooks.deregister());
}

test('新闻稿交付保留单行中文脚注原文和相邻的图片、参考链接定义', t => {
  resolveArticleImports(t);
  const { renderDraftArticle } = require('../src/utils/newsArticle.js');
  const note = '[^1]: 成绩复核后公布。';
  const source = ['赛后[^1]，详见[公告][来源]。', '[![交棒][图]][来源]',
    note + '\n[图]: /a.png\n[来源]: https://campus.invalid/results', '~~~\n' + note + '\n~~~'].join('\n\n');
  const html = renderDraftArticle(source);
  assert.ok(html.includes('赛后[^1]') && html.includes('<p>' + note + '</p>'), html);
  assert.match(html, /<pre><code>\[\^1\]: 成绩复核后公布。/);
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map(m => m[1]), Array(2).fill('https://campus.invalid/results'));
  assert.match(html, /<img src="\/a.png" alt="交棒"/);
  assert.match(renderDraftArticle('[详情][^页]\n\n[^页]: https://campus.invalid/成绩'), /href="https:\/\/campus.invalid\//);
});

test('供图署名在表格、加粗和旧稿段落中只保留手写行，普通表格不抑制自动署名', t => {
  resolveArticleImports(t);
  const { newsPhotoSupplyLine } = require('../src/utils/newsArticle.js');
  const photos = [{ id: 7, url: '/a.png', photographerName: '高校图库' }];
  const table = row => '| 分工 | 署名 |\n| --- | --- |\n' + row;
  for (const src of ['PHOTO:7', '/a.png']) {
    const auto = text => newsPhotoSupplyLine(`![会场](${src})\n\n${text}`, photos);
    for (const text of ['供 图：李明', '**供　图：李明。**', '<p>供&nbsp;图：李明</p>', '摄 影 | 李明',
      table('| 图片 | **供图：李明** |'), table('| 供图 | 李明 |'), table('| **摄 影** | 校融媒体中心 |'),
      table('| 编辑 | 王芳<br>供图：李明 |'), '供图 校融媒体中心', '摄影 李明、王芳']) {
      assert.equal(auto(text), '', text);
    }
    for (const text of ['**供图 规范与流程**', '<p>供图 规范与流程</p>', '摄影 参赛作品征集通知',
      table('| 供图 | 待确认 |'), table('| 摄影 |  |'), table('| 现场 | 供图流程说明 |'),
      table('| 活动 | 介绍摄影：李明的作品 |'), table('| 示例 | `供图：李明` |'),
      '| 工作 | 进度 |\n|---|---|\n| 供图 | 已完成 |', '~~~\n' + table('| 供图 | 李明 |') + '\n~~~']) {
      assert.equal(auto(text), '供图：高校图库', text);
    }
  }
});

test('简报单元格保留字面符号，网址不生成额外链接', () => {
  const { marked } = require('marked');
  const { BRIEF_COLUMNS, briefTableMarkdown, readBriefCell } = require('../src/utils/briefTable.js');
  const values = ['**走访** `记录` ~~完成~~ _待核_', 'https://www.example.org/a_b?x=1&y=2|甲', 'A\\|B &#42; <图> [通知](/1)'];
  const markdown = briefTableMarkdown([BRIEF_COLUMNS, values]);
  const [table] = marked.lexer(markdown, { gfm: true });
  assert.equal(table.type, 'table');
  assert.deepEqual(table.rows[0].map(cell => cell.tokens.map(token => token.type)), [['text'], ['text'], ['text']]);
  assert.deepEqual(table.rows[0].map(cell => readBriefCell(cell.text)), values);
});

test('简报粘贴保留普通双引号，拒绝引号内换行或分列且不覆盖旧值', () => {
  const { pasteBriefCells } = require('../src/utils/briefTable.js');
  const rows = [['旧值', '']];
  assert.deepEqual(pasteBriefCells('"青马班"开班\t"优秀"\r\n', rows, 0, 0).rows, [['"青马班"开班', '"优秀"']]);
  for (const text of ['"上行\r\n下行"', '甲\t"含""引用""\n乙\t下行"', '"甲\t乙"', '"未闭合\n']) {
    assert.match(pasteBriefCells(text, rows, 0, 0).error, /单行/);
  }
  assert.deepEqual(rows, [['旧值', '']]);
});

test('简报仅转义修改的格，保留原有格式、链接和对齐', () => {
  const { briefTableMarkdown, readBriefCell } = require('../src/utils/briefTable.js');
  const raw = [['**事项**', '进展'], ['[通知](/1) `A\\|B`', '原稿']];
  const rows = raw.map(row => row.map(readBriefCell));
  const result = briefTableMarkdown([rows[0], [rows[1][0], '**新稿**']], { raw, rows, rules: [':---', '---:'] });
  assert.equal(result, '| **事项** | 进展 |\n| :--- | ---: |\n| [通知](/1) `A\\|B` | &#42;&#42;新稿&#42;&#42; |');
});

test('简报粘贴百行周报，正文输入复用表格，修改原文不重复解析整表', async t => {
  const { EditorState } = require('prosemirror-state');
  const { marked } = await import('marked');
  // Resolve the editor's extensionless imports for this Node-only test.
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(/^\.\/\w+$/.test(name) && context.parentURL?.includes('/src/utils/') ? name + '.js' : name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { editorDocument, editorMarkdown } = require('../src/utils/newsEditorModel.js');
  const { articleToolTransaction, articleToolItems, decorateBriefTable } = require('../src/utils/newsArticleTools.js');
  const { BRIEF_COLUMNS, pasteBriefCells, briefTableMarkdown } = require('../src/utils/briefTable.js');
  const weekly = Array.from({ length: 100 }, (_, i) => [`第${i + 1}组`, `${i} 人次`, '周五  回访']);
  weekly[0] = ['  校园走访  ', '0', ''];
  weekly[1] = ['　讲座　', '12.50%', '  '];
  const text = weekly.map(row => row.join('\t')).join('\r\n') + '\r\n';
  const { rows } = pasteBriefCells(text, [BRIEF_COLUMNS, ['', '', '']], 1, 0);
  assert.deepEqual(rows, [BRIEF_COLUMNS, ...weekly]);
  const state = EditorState.create({ doc: editorDocument('# 周报') });
  const lexer = t.mock.method(marked, 'lexer');
  const saved = state.apply(articleToolTransaction(state, { markdown: briefTableMarkdown(rows) }));
  const review = s => {
    s.doc.forEach((node, pos) => decorateBriefTable([], s, node, pos));
    return articleToolItems(s.doc, 'tables')[0];
  };
  const { table, from } = review(saved);
  assert.deepEqual(table.rows, rows);
  assert.equal(review(saved.apply(saved.tr.insertText('下周安排'))).table, table);
  const at = from + saved.doc.nodeAt(from - 1).textContent.indexOf('第51组');
  const edited = saved.apply(saved.tr.insertText('补录', at));
  assert.equal(review(edited).table.rows[51][0], '补录第51组');
  assert.equal(lexer.mock.calls.filter(call => call.arguments[0].includes('第100组')).length, 1);
  const reopened = EditorState.create({ doc: editorDocument(editorMarkdown(saved.doc).markdown) });
  assert.deepEqual(review(reopened).table.rows, rows);
});

// An isolated editor with the writer's actual history. No server, credentials or application config.
async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-tools-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'news-tools-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import NewsArticleEditor from './NewsArticleEditor';
          import { recordNewsEdit, stepNewsEdit } from './utils/newsWriterState';
          import { exportNewsDocx } from './utils/newsWordExport';
          import { renderNewsPreviewHtml } from './utils/newsArticlePreview';
          import { newsPlainText } from './utils/newsPlainText';
          import { briefTableMarkdown } from './utils/briefTable';
          import './ui/glass.css';
          import './newsWriter.css';
          const root = createRoot(document.querySelector('main'));
          const photos = [];
          function Editor({ platform, text }) {
            const [draft, set] = React.useState({markdownText: text});
            window.draft = draft;
            window.restore = markdownText => set({markdownText});
            window.toWord = async () => {
              const html = renderNewsPreviewHtml(draft.markdownText, '', [], []);
              const blob = await exportNewsDocx({title:'校内简报', html});
              return Array.from(new Uint8Array(await blob.arrayBuffer()));
            };
            return <NewsArticleEditor platform={platform} photos={photos} markdown={draft.markdownText}
              onChange={(markdownText, options) => set(prev => recordNewsEdit(prev, {...prev, markdownText}, options))}
              onSelectionChange={range => { if (range) window.selections++; }}
              onUndo={() => set(prev => stepNewsEdit(prev, 'undo'))}
              onRedo={() => set(prev => stepNewsEdit(prev, 'redo'))} />;
          }
          let instance = 0;
          window.mount = ([platform, text]) => {
            window.selections = 0;
            root.render(<Editor key={++instance} platform={platform} text={text}/>);
          };
          window.serialize = briefTableMarkdown;
          window.plainText = newsPlainText;
        `;
      },
    }],
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + output.filter(asset => asset.fileName.endsWith('.css')).map(asset => '<link rel="stylesheet" href="/' + asset.fileName + '">').join('')
    + '<main class="news-writer"></main><script type="module" src="/' + output.find(asset => asset.isEntry).fileName + '"></script>';
  return { html, assets: new Map(output.map(asset => ['/' + asset.fileName, asset])) };
}

test('新闻稿核对与简报编辑', async t => {
  const { html, assets } = await bundle();
  const browser = await chromium.launch({ args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ hasTouch: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const origin = 'http://article-tools.invalid';
  await page.route('**/*', route => {
    const url = new URL(route.request().url()), asset = assets.get(url.pathname);
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'application/javascript' : 'text/css',
      body: asset.code || asset.source });
    return route.abort();
  });
  await page.goto(origin);
  const mount = async (platform, text) => {
    await page.evaluate(args => window.mount(args), [platform, text]);
    await page.waitForFunction(value => window.draft?.markdownText === value, text);
  };
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByRole('textbox', { name, exact: true });
  const list = page.locator('.news-article-tool-list button');
  const selected = () => page.evaluate(() => getSelection().toString());
  const markdown = () => page.evaluate(() => window.draft.markdownText);
  const mod = await page.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control');
  const grid = page.locator('.news-brief-preview table');
  const original = '# 简报\n\n## 项目进展\n\n共服务12人次，增长12.5%。\n\n二、培训\n\n培训12人次。[通知](/notice/999)\n\n'
    + '| 事项 | 人数 |\n| --- | ---: |\n| 实践 | 0 |\n\n后续安排。';

  await t.test('导语、署名、空图说与定位后的撤销', async () => {
    const lead = '7月8日，学校在报告厅举行交流会。';
    const text = '# 新闻稿\n\n供稿：校团委\n\n![](/photo.jpg)\n\n' + lead + '\n\n摄影：李老师\n\n初审：甲  \n终审：乙';
    await mount('press_release', text);
    await button('核对导语').click();
    await list.filter({ hasText: lead }).click();
    assert.equal(await selected(), lead);
    await button('核对导语').click();
    await button('核对日期 · 7月8日').click();
    assert.equal(await selected(), '7月8日');
    await button('署名').click();
    await list.filter({ hasText: '终审：乙' }).click();
    assert.equal(await selected(), '终审：乙');
    assert.equal(await markdown(), text);
    await button('图说').click();
    await list.filter({ hasText: '补写图说' }).tap();
    const ime = await page.context().newCDPSession(page);
    for (const text of ['huodong', '活动现场']) {
      await ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    }
    await ime.send('Input.insertText', { text: '活动现场' });
    await ime.detach();
    await page.waitForFunction(() => window.draft.markdownText.includes('活动现场'));
    assert.match(await markdown(), /!\[活动现场\]\(\/photo.jpg\)/);
    await page.keyboard.press(mod + '+z');
    assert.equal(await markdown(), text);
    await page.keyboard.press(mod + '+Shift+z');
    await field('图片说明').waitFor();
    assert.equal(await field('图片说明').innerText(), '活动现场');
    assert.equal(await page.evaluate(() => window.selections), 0);
  });

  await t.test('缺署名时直接在文末补写，保留末图与图说，支持撤销', async () => {
    const text = '# 简讯\n\n会议结束后集体合影。\n\n![活动合影](/photo.jpg)';
    await mount('press_release', text);
    await button('署名').tap();
    const input = field('补写署名');
    await input.fill('   ');
    assert.ok(await button('添加到文末').isDisabled());
    await input.fill('供稿｜校团委');
    await input.press('Enter');
    await page.waitForFunction(() => window.draft.markdownText.endsWith('供稿｜校团委'));
    assert.equal(await markdown(), text + '\n\n供稿｜校团委');
    await button('署名').tap();
    await list.filter({ hasText: '供稿｜校团委' }).tap();
    assert.equal(await selected(), '供稿｜校团委');
    await page.keyboard.press(mod + '+z');
    assert.equal(await markdown(), text);
    await mount('press_release', '现场记录\n\n```\n这里还在核实');
    const before = await markdown();
    await button('署名').tap();
    await input.fill('供稿｜校团委');
    await button('添加到文末').tap();
    await page.getByRole('alert').waitFor();
    assert.equal(await markdown(), before);
    assert.equal(await input.inputValue(), '供稿｜校团委');
  });

  await t.test('分节、同值定位与中文输入', async () => {
    await mount('report_brief', original);
    await grid.waitFor();
    await button('进展数据').click();
    assert.equal(await list.count(), 4);
    await list.filter({ hasText: '培训' }).click();
    assert.equal(await selected(), '12人次');
    await page.keyboard.insertText('16人次');
    assert.equal(await markdown(), original.replace('培训12', '培训16'));
    await button('分节').click();
    await list.filter({ hasText: '二、培训' }).click();
    assert.equal(await selected(), '二、培训');
    await button('分节').focus();
    await page.keyboard.press('Enter');
    const input = field('新增分节标题');
    await input.fill('后续工作');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await page.locator('h2').count(), 1);
    await input.press('Enter');
    await page.keyboard.insertText('跟进材料。');
    assert.ok((await markdown()).endsWith('## 后续工作\n\n跟进材料。'));
    await page.keyboard.press(mod + '+z');
    await page.keyboard.press(mod + '+z');
    assert.equal(await markdown(), original.replace('培训12', '培训16'));
  });

  await t.test('窄屏表格编辑、来源保护与 Word 原生表格', async () => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.evaluate(() => document.documentElement.dataset.glassTheme = 'dark');
    await button('编辑表格').tap();
    await field('第 1 行第 2 列').fill('32');
    await button('保存表格').tap();
    await grid.waitFor();
    assert.equal(await grid.locator('td').last().textContent(), '32');
    assert.ok((await markdown()).includes('| --- | ---: |\n| 实践 | 32 |\n\n后续安排。'));
    await button('表格').tap();
    await button('插入进展表').tap();
    const item = '志愿者 | 研修 **记录** `讲座` ~~完成~~ _待核_';
    const note = '<补充> & [附件] https://www.example.org/a_b?x=1&y=2';
    await field('第 1 行第 1 列').fill(item);
    await field('第 1 行第 2 列').fill('0');
    await field('第 1 行第 3 列').fill(note);
    await button('插入表格').tap();
    await grid.nth(1).waitFor();
    const saved = await markdown();
    assert.ok(saved.includes('志愿者 \\| 研修'));
    await page.keyboard.press(mod + '+z');
    assert.equal(await grid.count(), 1);
    await page.keyboard.press(mod + '+Shift+z');
    assert.equal(await markdown(), saved);
    await page.reload();
    await mount('report_brief', saved);
    await grid.nth(1).waitFor();
    assert.deepEqual(await grid.nth(1).locator('td').allTextContents(), [item, '0', note]);
    assert.ok((await page.evaluate(() => window.plainText(window.draft.markdownText))).endsWith([item, '0', note].join(' ｜ ')));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const zip = await JSZip.loadAsync(Buffer.from(await page.evaluate(() => window.toWord())));
    const xml = await zip.file('word/document.xml').async('string');
    assert.equal((xml.match(/<w:tbl>/g) || []).length, 2);
    assert.ok(xml.includes(item));
    assert.ok(xml.includes('https://www.example.org/a_b?x=1&amp;y=2'));
    await button('编辑表格').last().click();
    await field('第 1 行第 2 列').fill('100');
    await page.evaluate(() => window.restore('外部新稿'));
    await button('保存表格').click();
    await page.getByRole('alert').waitFor();
    assert.equal(await markdown(), '外部新稿');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  });

  await t.test('轻量首屏单表还原、粘贴多行、定位数据、保留不规则表格', async () => {
    const first = await page.evaluate(() => window.serialize([['事项', '进展与结果', '下一步'], ['走访', 0, '核对']]));
    await page.evaluate(value => window.restore(value), first);
    await grid.waitFor();
    assert.equal(await grid.locator('td').nth(1).textContent(), '0');
    await button('编辑表格').focus();
    await page.keyboard.press('Enter');
    await field('第 1 行第 1 列').evaluate(input => {
      const data = new DataTransfer();
      data.setData('text/plain', '走访\t21人次\t核对\r\n交流\t12人次\t反馈\r\n');
      input.dispatchEvent(new ClipboardEvent('paste', {bubbles:true, cancelable:true, clipboardData:data}));
    });
    await button('保存表格').click();
    assert.deepEqual(await grid.locator('td').allTextContents(), ['走访', '21人次', '核对', '交流', '12人次', '反馈']);
    const edited = await markdown();
    await page.keyboard.press(mod + '+z');
    assert.equal(await markdown(), first);
    await page.keyboard.press(mod + '+Shift+z');
    assert.equal(await markdown(), edited);
    await button('进展数据').click();
    await list.filter({hasText:'交流'}).click();
    assert.equal(await selected(), '12人次');
    await page.keyboard.insertText('45人次');
    assert.match(await markdown(), /交流 \| 45人次/);
    await page.keyboard.press(mod + '+z');
    await button('表格').click();
    await grid.waitFor();
    assert.equal(await grid.locator('td').nth(4).textContent(), '12人次');
    await button('查看原文').click();
    await page.locator('.news-brief-source').waitFor();
    assert.equal(await markdown(), edited);
    const ragged = '| 事项 | 进度 |\n| --- | --- |\n| 甲 | 乙 | 多出的一列 |';
    await page.evaluate(value => window.restore(value), ragged);
    await grid.waitFor({state:'detached'});
    await list.filter({hasText:'查看表格原文'}).click();
    assert.equal(await markdown(), ragged);
  });

  await t.test('不向未闭合的代码块插入简报结构', async () => {
    const fence = '# 简报\n\n~~~\n未闭合';
    await page.evaluate(value => window.restore(value), fence);
    await button('分节').click();
    await field('新增分节标题').fill('新进展');
    await button('在文末加节').click();
    await page.getByRole('alert').waitFor();
    assert.equal(await markdown(), fence);
  });

  await t.test('公众号和缺省平台不挂载工具', async () => {
    for (const platform of ['wechat_article', null]) {
      await mount(platform, original);
      await page.locator('.news-edit-paragraph').filter({ hasText: '实践' }).waitFor();
      assert.equal(await page.locator('.news-article-tools,.news-brief-preview').count(), 0);
    }
  });
  assert.deepEqual(errors, []);
});
