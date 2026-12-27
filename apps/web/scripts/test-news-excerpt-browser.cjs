// node apps/web/scripts/test-news-excerpt-browser.cjs [dist] [xiaohongshuExcerpt|weiboExcerpt]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const first = '　　报名截至 7 月 6 日。';
const second = '现场设咨询台。';
const original = { label: '新闻稿', title: '校园开放日', body: first + '\n\n\n' + second + '\n\n旧版提醒。' };
const update = '　　报名延至 7 月 9 日。';
const edited = '记得携带学生证。　\n\n\n';

const cases = ['xiaohongshu', 'weibo'].map(route => {
  const note = route === 'xiaohongshu';
  const draft = {
    activeChannelKey: route, selectedChannels: [route],
    formValues: { sourceMaterial: update + '\n\n由东门入校。' },
    channelContent: { [route]: {
      manual: true, title: note ? '开放日指南' : '', markdownText: original.body, original,
      extra: { plainBody: true, hashtags: ['校园开放日'], deliveryPhotoIds: [] },
    } },
  };
  return {
    name: route + 'Excerpt', route, seed: { ['mamage.aiNewsWriter.draft.v2:7:11:' + route]: draft },
    async run(page, check) {
      if (!note) await page.setViewportSize({ width: 390, height: 844 });
      const body = page.getByRole('textbox', { name: note ? '笔记正文' : '微博正文', exact: true });
      const open = button(page, '从原稿选段');
      const dialog = page.getByRole('dialog', { name: '从原稿选段', exact: true });
      const paragraph = text => dialog.getByRole('checkbox', { name: text.trim(), exact: true });
      const action = name => button(dialog, name);
      const finish = async (name, expected) => {
        await action(name).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.equal(await body.inputValue(), expected, route + ' ' + name);
      };

      await open.waitFor();
      await body.fill(edited);
      await open.click();
      await dialog.locator('summary').press('Enter');
      assert.equal(await dialog.getByRole('region', { name: '当前正文' }).textContent(), edited);
      await paragraph(first).press('Space');
      assert.ok(await paragraph(first).isChecked());
      await action('当前材料').click();
      assert.ok(await action('追加到末尾').isDisabled());
      await paragraph(update).check();
      await finish('取消', edited);

      await open.click();
      assert.ok(await action('替换正文').isDisabled());
      assert.equal(await paragraph(first).isChecked(), false);
      await paragraph(first).check();
      await action('当前材料').click();
      assert.equal(await paragraph(update).isChecked(), false);
      await paragraph(update).check();
      await action('转入时原稿').click();
      assert.ok(await paragraph(first).isChecked());
      await action('当前材料').click();
      assert.ok(await paragraph(update).isChecked());
      await finish('追加到末尾', edited + update);

      await open.click();
      await paragraph(second).check();
      await paragraph(first).check();
      await action('只看已选').click();
      await finish('替换正文', first + '\n\n\n' + second);
      await button(page, '移除话题 校园开放日').waitFor();
      if (note) assert.equal(await page.getByRole('textbox', { name: '笔记标题', exact: true }).inputValue(), '开放日指南');
      await button(page, '撤销编辑').click();
      assert.equal(await body.inputValue(), edited + update);
      await button(page, '撤销编辑').click();
      assert.equal(await body.inputValue(), edited);
      await check('excerpt', 'materials', 'writer');
    },
  };
});

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
