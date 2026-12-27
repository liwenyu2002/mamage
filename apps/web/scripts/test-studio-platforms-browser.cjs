// Exercise the real compiled routes with the same offline session and network
// boundaries used by the studio performance tests. Generation is unavailable.
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');
const field = (page, name) => page.getByRole('textbox', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const label = (page, name) => page.getByRole('checkbox', { name, exact: true });

const scenarios = [];
for (const width of [1440, 390]) {
  const scenario = (route, exercise) => scenarios.push({ name: route + width, route,
    seed: { 'mamage-viewer-appearance': { dark: width === 390 } }, async run(p, check) {
    await p.setViewportSize({ width, height: 860 });
    await p.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    await p.locator('.news-writer[data-stage="opening"]').waitFor();
    assert.equal(await p.evaluate(() => document.documentElement.dataset.glassTheme === 'dark'), width === 390);
    const entry = await p.evaluate(() => ({
      fits: document.documentElement.scrollWidth <= innerWidth + 1,
      primary: document.querySelector('.studio-opening-actions .mamage-button-primary')?.textContent.trim(),
      secondary: document.querySelector('.news-generate-button.mamage-button-default:not(.mamage-button-primary)')?.textContent.trim(),
    }));
    assert.equal(entry.fits, true, route + ' entry overflow');
    assert.equal(await p.locator('.ProseMirror').count(), 0, 'No rich editor before typing');
    if (['news', 'brief'].includes(route)) {
      assert.ok(await button(p, '直接写稿').isEnabled());
      assert.equal(entry.primary, '直接写稿', route + ' empty draft prioritizes writing');
      assert.equal(entry.secondary, '生成初稿', route + ' empty draft keeps generation secondary');
    } else assert.equal(await button(p, '直接写稿').count(), 0, 'Social editors open directly');
    if (width === 1440 && ['news', 'brief'].includes(route)) {
      const sourceName = route === 'news' ? '采访记录' : '补充原始材料';
      assert.equal(await field(p, sourceName).count(), 1, route + ' material field accessible name');
    }
    await check('opening', 'materials', 'writer', { restart: true });
    await exercise(p);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), route + ' editor overflow');
  }});
  scenario('news', async p => {
    assert.equal(await field(p, '新闻导语').count(), 1, 'A reporter can start with the lead');
    await field(p, '新闻标题').fill('代表大会召开');
    await field(p, '新闻导语').fill('7月8日，代表在会场审议工作报告。');
    await button(p, '继续编辑正文').click();
    assert.equal(await field(p, '稿件标题').inputValue(), '代表大会召开');
    assert.match(await p.locator('.news-edit-document').innerText(), /7月8日，代表在会场审议工作报告/);
    await p.reload();
    assert.equal(await field(p, '稿件标题').inputValue(), '代表大会召开');
    assert.match(await p.locator('.news-edit-document').innerText(), /7月8日/);
    await button(p, '图说').click();
    await button(p, '在文末插图').click();
    await p.getByRole('dialog').filter({ hasText: '选择活动照片' }).waitFor();
    await p.keyboard.press('Escape');
    await p.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.match(await p.locator('.news-edit-document').innerText(), /7月8日/);
  });
  scenario('brief', async p => {
    assert.equal(await field(p, '事项 1').count(), 1, 'The first thing in a brief is a work item');
    await field(p, '事项 1').fill('新生杯 | 羽毛球');
    await field(p, '进展与结果 1').fill('完成 12 场');
    await button(p, '添加事项').click();
    assert.ok(await field(p, '事项 2').evaluate(el => document.activeElement === el));
    await field(p, '事项 2').fill('篮球');
    await field(p, '下一步 2').fill('核对决赛成绩');
    const remove = button(p, '移除事项 1');
    assert.ok(await remove.evaluate(button => {
      const box = button.getBoundingClientRect();
      const last = button.parentElement.querySelector('label:last-of-type input').getBoundingClientRect();
      return box.width >= 44 && box.height >= 44 && (box.left >= last.right + 7 || box.bottom <= last.top);
    }), 'The removal control must stay clear of the last cell');
    await remove.click();
    await field(p, '事项 1').fill('篮球决赛');
    await button(p, '撤销移除').click();
    assert.equal(await field(p, '事项 1').inputValue(), '新生杯 | 羽毛球');
    assert.equal(await field(p, '事项 2').inputValue(), '篮球决赛');
    await button(p, '继续编辑正文').click();
    await p.getByRole('tab', { name: '预览', exact: true }).click();
    const rows = p.locator('.news-article-preview table tbody tr');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(await rows.nth(1).locator('td').first().textContent(), '篮球决赛');
    assert.deepEqual(await rows.first().locator('td').allTextContents(), ['新生杯 | 羽毛球', '完成 12 场', '']);
    assert.equal(await rows.nth(1).locator('td').last().innerText(), '核对决赛成绩');
  });
  for (const [route, body] of [['weibo', '微博正文'], ['xiaohongshu', '笔记正文']]) {
    scenario(route, async p => {
      assert.equal(await field(p, body).count(), 1, route + ' can be written on arrival');
      assert.equal(await field(p, '笔记标题').count(), Number(route === 'xiaohongshu'));
      assert.ok(await button(p, '从图库选图').isVisible());
      const expand = button(p, '展开素材与生成');
      await expand.waitFor();
      assert.equal(await expand.getAttribute('aria-expanded'), 'false');
      await expand.click();
      assert.ok(await field(p, '内容要点').isEditable());
      await button(p, '收起材料').click();
      assert.equal(await field(p, '内容要点').count(), 0);
      if (route === 'xiaohongshu') await field(p, '笔记标题').fill('校园初雪');
      await field(p, body).focus();
      await p.keyboard.insertText('你的镜头里，');
      await p.keyboard.insertText('校园的第一场雪是什么样？');
      const text = '你的镜头里，校园的第一场雪是什么样？';
      assert.equal(await field(p, body).inputValue(), text);
      await p.reload();
      await p.waitForFunction(([body, text]) => document.querySelector('textarea[aria-label="' + body + '"]')?.value === text, [body, text]);
      if (route === 'xiaohongshu') assert.equal(await field(p, '笔记标题').inputValue(), '校园初雪');
    });
  }
}
scenarios.push({ name: 'targets', route: 'news', seed: {}, async run(p, check) {
  await button(p, '导入文稿').waitFor();
  await check('targets', 'materials', 'writer');
  const chooser = p.getByText('同时生成其他平台', { exact: true });
  assert.equal(await chooser.isVisible(), true, 'Other output channels must not be hidden in advanced options');
  await chooser.click();
  const brief = label(p, '工作简报');
  assert.equal(await brief.isChecked(), false);
  await brief.check();
  assert.ok(await p.getByText(/本次出稿.*工作简报/).isVisible());
  await chooser.click();
  assert.ok(await p.getByText(/本次出稿.*工作简报/).isVisible(), 'The current target must remain visible');
  await p.reload();
  await chooser.click();
  assert.equal(await brief.isChecked(), true);
  await brief.uncheck();
  assert.equal(await p.getByText(/本次出稿.*工作简报/).count(), 0);
}});
scenarios.push({ name: 'briefPaste', route: 'brief', seed: {}, async run(p, check) {
  const first = field(p, '事项 1');
  await first.waitFor();
  await check('opening', 'materials', 'writer');
  const header = ['事项', '进展与结果', '下一步'];
  const pasted = [
    ['志愿服务 | 迎新', '12 人次，完成 12.50%', '**核对** `名单`'],
    ['"青马班"走访', '0', '~~待办~~ _复核_ https://example.org/a_b?x=1&y=2'],
  ];
  const paste = async rows => {
    await first.focus();
    const handled = await first.evaluate((input, text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      return !input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    }, rows.map(row => row.join('\t')).join('\r\n') + '\r\n');
    assert.ok(handled, 'TSV paste must prevent native single-field insertion');
  };
  const values = () => p.locator('.studio-brief-row input').evaluateAll(inputs => inputs.map(input => input.value));
  assert.equal(await first.inputValue(), '');
  await paste([header, ...pasted]);
  assert.deepEqual(await values(), pasted.flat(), 'Skip the spreadsheet header exactly once');
  await paste([['误贴', '99', '不要覆盖'], ['误贴第二行', '100', '取消']]);
  await p.locator('.studio-brief [role="alert"]').filter({ hasText: '目标区域已有内容' }).waitFor();
  assert.deepEqual(await values(), pasted.flat(), 'Reject the entire paste when occupied');

  const added = ['校媒培训', '新增 3 场', '收齐 <反馈> & [附件]'];
  await field(p, '下一步 2').focus();
  for (const [j, value] of added.entries()) {
    await p.keyboard.press('Enter');
    assert.ok(await field(p, header[j] + ' 3').evaluate(input => input === document.activeElement));
    await p.keyboard.insertText(value);
  }
  const expected = [header, ...pasted, added];
  await button(p, '从进展表取材').click();
  assert.equal(await field(p, '补充原始材料').inputValue(), expected.map(row => row.join(' ｜ ')).join('\n'));
  await button(p, '继续编辑正文').click();
  const verify = async selector => {
    const table = p.locator(selector);
    await table.waitFor({ state: 'attached' });
    assert.deepEqual(await table.evaluate(el => Array.from(el.rows, row => Array.from(row.cells, cell => cell.textContent))), expected);
  };
  await verify('.news-brief-preview table');
  await p.getByRole('tab', { name: '预览', exact: true }).click();
  await verify('.news-article-preview table');
  const fillsPaper = () => p.locator('.news-article-preview table').evaluate(table => {
    const paper = table.closest('article');
    const css = getComputedStyle(paper);
    const available = paper.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    return Math.abs(table.rows[0].getBoundingClientRect().width - available) <= 2;
  });
  assert.equal(await fillsPaper(), true, 'Short tables should fill the manuscript column');
  await p.setViewportSize({ width: 320, height: 740 });
  await verify('.news-article-preview table');
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await p.reload();
  await verify('.news-brief-preview table');
}});
{
  const key = 'mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu';
  const caption = '原第 2 张 · 现场合影';
  const draft = { activeChannelKey: 'xiaohongshu', selectedChannels: ['xiaohongshu'],
    channelContent: { xiaohongshu: {
      manual: true, title: '校园开放日', markdownText: '欢迎来校。',
      photos: [{ id: 22, url: '/studio-pixel.png', manuscriptCaption: caption }],
      extra: { plainBody: true, hashtags: ['开放日'], deliveryPhotoIds: [11, 22] },
    } },
  };
  scenarios.push({ name: 'missingCover', route: 'xiaohongshu', seed: { [key]: draft }, async run(p, check) {
    const body = field(p, '笔记正文');
    const edited = '🎓 欢迎来校，东门签到。';
    const warning = p.getByRole('region', { name: '待核对配图' });
    const confirm = p.getByRole('dialog', { name: '确认更新配图？', exact: true });
    const actions = async blocked => {
      for (const name of ['下载图文包', '转到其他平台']) {
        assert.equal(await button(p, name).isDisabled(), blocked, name);
      }
    };
    const missing = async () => {
      await warning.waitFor();
      assert.match(await warning.getByRole('alert').innerText(), /原第 1 张配图缺失.*原封面缺失/);
      const slots = warning.locator('ol[aria-label="原配图顺序"] > li');
      assert.equal(await slots.count(), 2);
      assert.match(await slots.first().textContent(), /缺图.*1 封面/);
      assert.equal(await slots.first().locator('img').count(), 0);
      assert.equal(await slots.nth(1).getByRole('img', { name: caption }).count(), 1);
      assert.equal(await button(p, '封面图').count(), 0);
      await actions(true);
    };
    const accepted = async () => {
      await p.locator('.news-note-cover-label').getByText('封面', { exact: true }).waitFor();
      assert.equal(await warning.count(), 0);
      assert.equal(await p.locator('.news-note-pages .news-note-caption').textContent(), '图题 · ' + caption);
      assert.equal(await body.inputValue(), edited);
      await actions(false);
    };
    const saved = order => p.waitForFunction(([key, text, ids]) => {
      const note = JSON.parse(localStorage.getItem(key))?.channelContent?.xiaohongshu;
      return note?.markdownText === text && JSON.stringify(note.extra?.deliveryPhotoIds) === JSON.stringify(ids);
    }, [key, edited, order]);

    await missing();
    await body.fill(edited);
    await p.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: { writeText: async value => { window.copiedNote = value; } } });
    });
    await button(p, '复制正文+话题').click();
    assert.equal(await p.evaluate(() => window.copiedNote), edited + '\n\n#开放日');
    await saved([11, 22]);
    await p.getByRole('tab', { name: '预览', exact: true }).click();
    await p.getByRole('tabpanel', { name: '稿件预览' }).getByText(/原封面缺失/).waitFor();
    assert.equal(await p.locator('.news-note-preview .news-note-main-photo').count(), 0);
    await actions(true);
    await p.getByRole('tab', { name: '编辑', exact: true }).click();
    await button(warning, '使用剩余 1 张').click();
    await confirm.getByText(/原第 2 张将作为封面/).waitFor();
    await button(confirm, '取消').click();
    await missing();
    await button(warning, '使用剩余 1 张').click();
    await button(confirm, '确认使用').click();
    await accepted();
    await saved([22]);
    await check('confirmed', 'materials', 'writer', { restart: true });

    await p.reload();
    await accepted();
    // A fresh tab must recheck the retained photo before restoring an older
    // delivery order. A missing cover ID alone is not a readable photo.
    const station = new URL('/api/photos/station-items', p.url()).href;
    await p.route(station, route => route.fulfill({ json: { items: [{ id: 22, url: '/studio-pixel.png' }] } }), { times: 1 });
    const [request] = await Promise.all([p.waitForRequest(station), button(p, '撤销编辑').click()]);
    assert.equal(request.method(), 'POST');
    assert.equal(request.headers()['x-mamage-unit-id'], '11');
    assert.deepEqual(request.postDataJSON(), { photoIds: [22], projection: 'editor' });
    await missing();
    await saved([11, 22]);
    await check('undo', 'materials', 'writer', { restart: true });
    await p.reload();
    await missing();
    assert.equal(await body.inputValue(), edited);
    await check('reopened', 'materials', 'writer');
  }});
}
for (const route of ['xiaohongshu', 'weibo']) {
  const photos = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, url: '/studio-pixel.png' }));
  const content = { manual: true, title: '校园开放日', markdownText: '东门签到。', photos,
    extra: { plainBody: true, deliveryPhotoIds: photos.map(photo => photo.id) } };
  const key = 'mamage.aiNewsWriter.draft.v2:7:11:' + route;
  const seed = { [key]: { activeChannelKey: route, selectedChannels: [route], channelContent: { [route]: content } } };
  scenarios.push({ name: route + 'PhonePhotos', route, seed, async run(p, check) {
    await p.setViewportSize({ width: 390, height: 844 });
    const actions = p.locator('.news-note-reorder');
    await actions.waitFor();
    for (const width of [390, 320, 430]) {
      await p.setViewportSize({ width, height: 844 });
      const { summary, controls, fits } = await actions.evaluate(row => ({
        summary: document.querySelector('.news-source-summary')?.getBoundingClientRect().height,
        controls: Array.from(row.children, item => {
          const { width, height } = item.getBoundingClientRect();
          return [width, height];
        }),
        fits: row.scrollWidth <= row.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1,
      }));
      assert.ok(summary > 0 && summary <= 60, route + ' ' + width + ' 素材条高度 ' + summary);
      assert.ok(controls.length === 5 && controls.every(([w,h]) => w >= 40 && h >= 40), JSON.stringify(controls));
      assert.ok(fits, '窄屏调整图序不能横向溢出');
    }
    await button(p, '图片后移').click();
    assert.equal(await p.getByLabel('移动到指定图位').inputValue(), '1');
    await check('order', 'materials', 'writer');
  }});
}
runCases(scenarios).catch(error => { console.error(error); process.exitCode = 1; });
