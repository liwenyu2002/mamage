const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const field = (p, name) => p.getByRole('textbox', { name, exact: true });
const button = (p, name) => p.getByRole('button', { name, exact: true });
const incoming = '学校举办校园开放日';
const edited = '师生志愿者服务校园开放日';
const paragraphs = ['7月8日，学校举办开放日活动。', '来自12个学院的志愿者参与现场服务。'];
const keep = '保留当前标题', replace = '使用来稿标题', cancel = '取消';
const original = ['校团委已完成志愿者培训。', '各学院将于周五提交排班表。'];
const item = ['迎新 | 志愿服务', '已培训 32 人', '核对 **排班**'];

async function paste(p, target, text) {
  await target.focus();
  await target.selectText();
  const native = await target.evaluate((input, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    return input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  // Synthetic paste has no native insertion. Only emulate it if the app did not consume the event.
  if (native) await p.keyboard.insertText(text);
  return native;
}

const cases = [];
cases.push({ name: 'briefClearOpening', route: 'brief', seed: {}, async run(p, check) {
  await field(p, '事项 1').fill(item[0]);
  await button(p, '添加事项').click();
  await field(p, '事项 2').fill('上期排班');
  await button(p, '移除事项 2').click();
  await button(p, '撤销移除').waitFor();
  await button(p, '清空草稿').click();
  const dialog = p.getByRole('dialog', { name: '清空当前草稿？', exact: true });
  await button(dialog, '清空草稿').click();
  await dialog.waitFor({ state: 'hidden' });

  const summary = '本周完成场地验收。';
  await field(p, '工作概况').fill(summary);
  assert.equal(await field(p, '事项 1').inputValue(), '');
  assert.equal(await button(p, '撤销移除').count(), 0);
  await check('cleared', 'materials', 'writer');
  await p.reload({ waitUntil: 'domcontentloaded' });
  await p.getByRole('tab', { name: '预览', exact: true }).click();
  const preview = p.locator('.news-article-preview');
  await preview.getByText(summary, { exact: true }).waitFor();
  assert.equal(await preview.locator('table').count(), 0, '工作概况不能把已清空的事项写回本机草稿');
} });
const routes = ['news', 'brief'];
for (const route of routes) {
  const news = route === 'news';
  cases.push({ name: route + 'MobileHeadline', route, seed: {}, async run(p, check) {
    await p.setViewportSize({ width: 390, height: 844 });
    const title = field(p, news ? '新闻标题' : '简报标题');
    const entry = field(p, news ? '新闻导语' : '工作概况');
    const text = '共青团北京中关村学院第一次代表大会胜利召开';
    await title.fill(text);
    await entry.focus();
    assert.ok(await title.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
      'After leaving the title, the editor can still read the full headline');
    const height = (await title.boundingBox()).height;
    await title.fill('团代会');
    assert.ok((await title.boundingBox()).height < height, 'An edited short title returns to one line');
    await paste(p, title, '团代会\n现场回顾');
    assert.equal(await title.inputValue(), '团代会 现场回顾');
    await title.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.ok(await title.evaluate(el => el === document.activeElement));
    await title.press('Enter');
    assert.ok(await entry.evaluate(el => el === document.activeElement), 'Enter continues to the introduction');
    assert.equal(await entry.inputValue(), '');
    await check('mobile', 'materials', 'writer');
  } });
  cases.push({ name: route + 'HeadlineOutline', route, seed: {}, async run(p, check) {
    const title = field(p, news ? '新闻标题' : '简报标题');
    const entry = field(p, news ? '新闻导语' : '工作概况');
    const topic = '#校园开放日#';
    const code = '```md\n# 第一节\n## 现场服务\n```';
    const opening = [paragraphs[0] + topic, code];
    const outline = [...opening, '# 第一节', '## 现场服务', paragraphs[1]];
    const body = [...opening, '## 第一节', '### 现场服务', paragraphs[1]].join('\n\n');
    // An editor can also type the headline first and paste just the body.
    const expected = news ? incoming : edited;
    if (!news) await title.fill(edited);
    const notes = topic + '\n\n' + code;
    assert.equal(await paste(p, entry, notes), true, 'Hashtags and fenced headings should use native paste');
    assert.equal(await entry.inputValue(), notes);
    assert.equal(await title.inputValue(), news ? '' : edited);
    const lines = news ? ['# ' + incoming, ...outline] : outline;
    await paste(p, entry, lines.join('\n\n').replace(/\n/g, '\r\n'));
    assert.equal(await title.inputValue(), expected);
    assert.equal(await entry.inputValue(), body);
    await check('pasted', 'materials', 'writer');
    await button(p, '继续编辑正文').click();
    const headline = field(p, '稿件标题');
    const last = p.locator('.news-edit-document .news-edit-paragraph').last();
    assert.equal(await headline.inputValue(), expected);
    await last.click();
    await p.keyboard.press('End');
    const update = '服务持续至当晚。';
    await p.keyboard.insertText(update);
    await last.filter({ hasText: update }).waitFor();
    assert.equal(await headline.inputValue(), expected);
    await button(p, '撤销编辑').click();
    await last.filter({ hasText: update }).waitFor({ state: 'detached' });
    assert.equal(await last.textContent(), paragraphs[1]);
    assert.equal(await headline.inputValue(), expected);
    // The title and the whole pasted outline should undo as a single edit.
    await button(p, '撤销编辑').click();
    assert.equal(await headline.inputValue(), news ? '' : edited);
    assert.deepEqual(await p.locator('.news-edit-document .news-edit-paragraph').allTextContents(), [topic, code]);
    await button(p, '重做编辑').click();
    assert.equal(await headline.inputValue(), expected);
    assert.equal(await last.textContent(), paragraphs[1]);
    await button(p, '重做编辑').click();
    await last.filter({ hasText: update }).waitFor();
    const channel = news ? 'press_release' : 'report_brief';
    await p.waitForFunction(([key, marker]) => {
      const saved = JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:7:11:' + key));
      return saved?.channelContent?.[key]?.markdownText?.endsWith(marker);
    }, [channel, update]);
    await p.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await headline.inputValue(), expected);
    await p.getByRole('tab', { name: '预览', exact: true }).click();
    const preview = p.locator('.news-article-preview');
    await preview.getByText(paragraphs[1] + update, { exact: true }).waitFor();
    assert.deepEqual(await preview.locator('h1').allTextContents(), [expected]);
    assert.deepEqual(await preview.locator('h2').allTextContents(), ['第一节']);
    assert.deepEqual(await preview.locator('h3').allTextContents(), ['现场服务']);
    assert.equal((await preview.locator('pre code').textContent()).trim(), '# 第一节\n## 现场服务');
    assert.ok((await preview.innerText()).includes(topic));
  } });

  const variants = [
    { name: 'Empty' },
    { name: 'Same', current: incoming, width: 390 },
    { name: 'Keep', current: edited, choice: keep, expected: edited, width: 390 },
    { name: 'Replace', current: edited, choice: replace, width: 390 },
    { name: 'Cancel', current: edited, choice: cancel, expected: edited, width: 390, withItem: route === 'brief' },
    { name: 'Plain', expected: '' },
  ];
  if (route === 'brief') variants.push({ name: 'WithItem', withItem: true });
  for (const { name, current = '', choice, expected = incoming, width = 1366, withItem } of variants) {
    cases.push({ name: route + 'Headline' + name, route, seed: {}, async run(p, check) {
      await p.setViewportSize({ width, height: 844 });
      const title = field(p, news ? '新闻标题' : '简报标题');
      const entry = field(p, news ? '新闻导语' : '工作概况');
      await entry.waitFor();
      await check('opening', 'materials', 'writer');
      assert.equal(await title.inputValue(), '');
      if (current) await title.fill(current);
      if (withItem) {
        await field(p, '事项 1').fill(item[0]);
        await field(p, '进展与结果 1').fill(item[1]);
        await field(p, '下一步 1').fill(item[2]);
      }
      if (choice === cancel || withItem) await entry.fill(original.join('\n\n'));
      const sections = choice === keep ? ['# 第一节'] : [];
      const lines = name === 'Plain' ? paragraphs : ['# ' + incoming, ...sections, ...paragraphs];
      await paste(p, entry, lines.join('\r\n\r\n'));

      const dialog = p.getByRole('dialog').filter({ has: button(p, keep) });
      if (choice) {
        await button(dialog, replace).waitFor();
        await button(dialog, keep).waitFor();
        const comparison = await dialog.innerText();
        assert.ok(comparison.includes(current) && comparison.includes(incoming));
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Title choice overflow');
        await button(dialog, choice).click();
        await dialog.waitFor({ state: 'hidden' });
      } else {
        assert.equal(await dialog.count(), 0);
      }
      const body = choice === cancel ? original : paragraphs;
      assert.equal(await title.inputValue(), expected);
      // Chromium can retain the clipboard's CRLF on the native insertion path.
      const lead = choice === keep ? ['## 第一节', ...body] : body;
      assert.equal((await entry.inputValue()).replace(/\r\n/g, '\n'), lead.join('\n\n'));
      if (withItem) assert.deepEqual(await p.locator('.studio-brief-row input').evaluateAll(inputs => inputs.map(el => el.value)), item);
      await button(p, '继续编辑正文').click();
      await p.locator('.news-edit-document').waitFor();
      assert.equal(await field(p, '稿件标题').evaluate(el => el.value ?? el.textContent), expected);
      await p.getByRole('tab', { name: '预览', exact: true }).click();
      const preview = p.locator('.news-article-preview');
      await preview.locator('p').first().waitFor();
      assert.deepEqual(await preview.locator('h1').allTextContents(), expected ? [expected] : []);
      if (choice === keep) assert.deepEqual(await preview.locator('h2').allTextContents(), ['第一节']);
      assert.deepEqual(await preview.locator('p').allTextContents(), body);
      if (withItem) assert.deepEqual(await preview.locator('table tbody td').allTextContents(), item);
    } });
  }
}
// The shared runner takes individual case names after the dist path.
const requested = process.argv.slice(3);
if (requested.some(arg => routes.includes(arg))) {
  process.argv.splice(3, requested.length, ...requested.flatMap(arg =>
    routes.includes(arg) ? cases.filter(test => test.route === arg).map(test => test.name) : [arg]));
}
runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
