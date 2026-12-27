// node apps/web/scripts/test-studio-related-drafts-browser.cjs [dist] [scenario ...]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const key = (channel, workspace = 11, user = 7) => `mamage.aiNewsWriter.draft.v2:${user}:${workspace}:${channel}`;
const button = (p, name) => p.getByRole('button', { name, exact: true });
const field = (p, name) => p.getByRole('textbox', { name, exact: true });
const dialog = p => p.getByRole('dialog', { name: '同批稿件', exact: true });
const read = (p, channel) => p.evaluate(k => JSON.parse(localStorage.getItem(k)), key(channel));
const note = (title, markdownText) => ({ title, markdownText, extra: { plainBody: true } });
const savedAt = Date.UTC(2026, 6, 8, 8, 30);

function draft(source, others = {}, time = savedAt) {
  const channelContent = { [source]: note('原稿标题', '原稿正文'), ...others };
  return { activeChannelKey: source, selectedChannels: Object.keys(channelContent), channelContent, savedAt: time };
}

async function savedNote(p, source, text) {
  await p.waitForFunction(([k, expected]) =>
    JSON.parse(localStorage.getItem(k))?.channelContent?.xiaohongshu?.markdownText === expected, [key(source), text]);
  return read(p, source);
}

async function selected(p, target, source) {
  const tabs = p.getByRole('group', { name: '稿件渠道', exact: true });
  assert.equal(await button(tabs, target).getAttribute('aria-pressed'), 'true', '应选中' + target);
  assert.equal(await button(tabs, source).getAttribute('aria-pressed'), 'false', '不应停留在' + source);
}

const cases = [];
cases.push({ name: 'relatedScope', route: 'weibo', seed: {
  [key('weibo')]: draft('weibo'),
  [key('press_release', 12)]: draft('press_release', { weibo: note('其他工作空间', '异组快讯') }),
  [key('report_brief', 11, 8)]: draft('report_brief', { weibo: note('其他账号', '他人快讯') }),
  [key('xiaohongshu')]: draft('xiaohongshu', { weibo: note('', '  ') }),
}, async run(p, check) {
  const trigger = button(p, '查找同批稿件');
  assert.equal(await trigger.getAttribute('aria-haspopup'), 'dialog');
  await trigger.press('Enter');
  const picker = dialog(p);
  await picker.waitFor();
  assert.equal(await picker.getAttribute('aria-modal'), 'true');
  assert.ok(await picker.evaluate(el => el.contains(document.activeElement)), '打开后焦点应进入弹窗');
  assert.match(await picker.getByRole('status').innerText(), /本机.*同一工作空间.*暂无.*微博/);
  assert.equal(await picker.getByRole('button', { name: /继续编辑/ }).count(), 0);
  assert.doesNotMatch(await picker.innerText(), /其他账号|其他工作空间/);
  await p.keyboard.press('Tab');
  assert.ok(await button(picker, '关闭').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Shift+Tab');
  assert.ok(await button(picker, '关闭').evaluate(el => el === document.activeElement), '空列表反向切换不应离开弹窗');
  await p.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(el => el === document.activeElement), 'Escape 后焦点应回到查找按钮');
  assert.equal(await field(p, '微博正文').inputValue(), '原稿正文');
  await check('empty', 'materials', 'writer');
} });

cases.push({ name: 'relatedEdit', route: 'xiaohongshu', seed: {
  [key('xiaohongshu')]: draft('xiaohongshu'),
  [key('press_release')]: draft('press_release', { xiaohongshu: note('校园开放日', '实验室参观记录') }),
  [key('report_brief')]: draft('report_brief', {
    xiaohongshu: note('社团招新' + 'CampusOpenDay'.repeat(12) + '报名指南', '社团活动记录'),
  }, savedAt + 60000),
  [key('weibo', 12)]: draft('weibo', { xiaohongshu: note('外组记录', '不可见') }),
}, async run(p, check) {
  const body = field(p, '笔记正文');
  const own = '独立笔记仍在修改';
  await body.fill(own);
  const independent = await savedNote(p, 'xiaohongshu', own);
  await p.setViewportSize({ width: 320, height: 640 });
  await button(p, '查找同批稿件').press('Enter');
  const picker = dialog(p);
  await picker.waitFor();
  const choices = picker.getByRole('button', { name: /继续编辑/ });
  assert.equal(await choices.count(), 2);
  const first = picker.getByRole('button', { name: /社团招新.*报名指南.*来自工作简报.*继续编辑/ });
  assert.match(await choices.first().innerText(), /社团招新/);
  const choice = picker.getByRole('button', { name: /校园开放日.*来自新闻稿.*\d\d:\d\d 保存.*继续编辑/ });
  assert.match(await choice.innerText(), /校园开放日[\s\S]*2026-07-\d\d \d\d:\d\d 保存/);
  assert.ok(await picker.evaluate(el => {
    const box = el.getBoundingClientRect();
    const nodes = [document.documentElement, el, ...el.querySelectorAll('.mamage-modal-body, ul, li, li button, strong')];
    return box.left >= -1 && box.right <= innerWidth + 1 &&
      nodes.every(node => node.scrollWidth <= node.clientWidth + 1);
  }), '320px 下长标题不应导致页面、弹窗或稿件行横向滚动');
  await check('choices', 'materials', 'writer');

  await p.keyboard.press('Tab');
  assert.ok(await button(picker, '关闭').evaluate(el => el === document.activeElement));
  await p.keyboard.press('Tab');
  assert.ok(await first.evaluate(el => el === document.activeElement), 'Tab 顺序应与列表一致');
  await p.keyboard.press('Tab');
  assert.ok(await choice.evaluate(el => el === document.activeElement));
  await p.keyboard.press('Enter');
  await p.waitForURL('**/function/news');
  await selected(p, '小红书笔记', '新闻稿');
  assert.equal(await field(p, '笔记标题').inputValue(), '校园开放日');
  assert.equal(await body.inputValue(), '实验室参观记录');
  assert.deepEqual(await read(p, 'xiaohongshu'), independent, '跳转不应覆盖独立笔记');
  const edited = '实验室参观记录，补充现场采访';
  await body.fill(edited);
  const source = await savedNote(p, 'press_release', edited);
  assert.equal(source.activeChannelKey, 'xiaohongshu');
  await check('saved', 'materials', 'writer', { delta: 0, restart: true });

  await p.reload();
  await selected(p, '小红书笔记', '新闻稿');
  assert.equal(await body.inputValue(), edited);
  assert.deepEqual(await read(p, 'xiaohongshu'), independent, '编辑同批稿不应覆盖独立笔记');
  assert.equal((await read(p, 'press_release')).channelContent.press_release.markdownText, '原稿正文');
  assert.equal((await read(p, 'report_brief')).channelContent.xiaohongshu.markdownText, '社团活动记录');
  await check('reload', 'materials', 'writer');
} });

// Revisit a real news history entry after the offline account or unit changes.
// Both scopes also have a Weibo tab, so replaying the old tab would be observable.
for (const [name, id, activeUnitId] of [['relatedHistoryUnit', 7, 12], ['relatedHistoryUser', 8, 11]]) {
  cases.push({ name, route: 'weibo', seed: {
    [key('press_release')]: draft('press_release', { weibo: note('旧组快讯', '旧组内部记录') }),
    [key('press_release', activeUnitId, id)]: draft('press_release', {
      press_release: note('本组新闻', '本组活动记录'), weibo: note('本组快讯', '另一条微博'),
    }),
  }, async run(p, check) {
    await button(p, '查找同批稿件').click();
    await dialog(p).getByRole('button', { name: /旧组快讯.*继续编辑/ }).click();
    await p.waitForURL('**/function/news');
    await selected(p, '微博', '新闻稿');
    assert.equal(await field(p, '微博正文').inputValue(), '旧组内部记录');
    assert.doesNotMatch(await p.evaluate(() => JSON.stringify(history.state)), /旧组快讯|旧组内部记录/);
    await check('original', 'materials', 'writer', { restart: true });

    const { origin } = new URL(p.url());
    await p.route(origin + '/api/users/me', route => route.fulfill({ json: {
      id, activeUnitId, name: '当前编辑', permissions: ['photos.view', 'projects.view', 'ai.generate'],
    } }));
    await p.route(origin + '/api/workspaces', route => route.fulfill({ json: {
      enabled: true, activeUnitId, units: [{ id: activeUnitId, name: '当前工作组' }],
    } }));
    await p.goto(origin + '/function/weibo');
    await field(p, '微博正文').waitFor();
    await check('changed', 'materials', 'writer', { restart: true });
    await p.goBack();
    await p.waitForURL('**/function/news');
    await selected(p, '新闻稿', '微博');
    assert.equal(await field(p, '稿件标题').inputValue(), '本组新闻');
    assert.equal(await p.locator('.news-edit-document .news-edit-paragraph').first().innerText(), '本组活动记录');
    await button(p.getByRole('group', { name: '稿件渠道' }), '微博').click();
    assert.equal(await field(p, '微博正文').inputValue(), '另一条微博');
    assert.equal((await read(p, 'press_release')).channelContent.weibo.markdownText, '旧组内部记录');
    await check('back', 'article', 'writer pm news-article-editor');
  } });
}

cases.push({ name: 'relatedReload', route: 'weibo', seed: {
  [key('xiaohongshu')]: draft('xiaohongshu', { weibo: note('运动会快讯', '接力赛刚刚结束') }),
}, async run(p, check) {
  await p.setViewportSize({ width: 390, height: 844 });
  await button(p, '查找同批稿件').click();
  await dialog(p).getByRole('button', { name: /运动会快讯.*来自小红书笔记.*继续编辑/ }).click();
  await p.waitForURL('**/function/xiaohongshu');
  await selected(p, '微博', '小红书笔记');
  assert.equal(await field(p, '微博正文').inputValue(), '接力赛刚刚结束');
  await check('opened', 'materials', 'writer', { restart: true });

  // Editing first would mask a skipped initial save of the requested tab.
  await p.reload();
  await selected(p, '微博', '小红书笔记');
  assert.equal(await field(p, '微博正文').inputValue(), '接力赛刚刚结束');
  assert.equal(await read(p, 'weibo'), null, '找回不应复制出独立稿');
  await check('reloadWithoutEdit', 'materials', 'writer', { restart: true });

  // The navigation intent must not override a later explicit tab choice.
  await button(p.getByRole('group', { name: '稿件渠道' }), '小红书笔记').click();
  await selected(p, '小红书笔记', '微博');
  await p.reload();
  await selected(p, '小红书笔记', '微博');
  assert.equal(await field(p, '笔记正文').inputValue(), '原稿正文');
  await check('laterChoice', 'materials', 'writer');
} });

for (const [route, home, label, social, name] of [
  ['news', 'press_release', '新闻稿', 'xiaohongshu', '小红书'],
  ['brief', 'report_brief', '工作简报', 'weibo', '微博'],
]) {
  const socialLabel = social === 'weibo' ? name : '小红书笔记';
  const pending = '待确认的校运会';
  cases.push({ name: 'relatedBack-' + route, route, seed: {
    [key(home)]: draft(home, { [social]: note('同批快讯', '接力赛结束') }),
  }, async run(p, check) {
    await field(p, '稿件标题').waitFor();
    await selected(p, label, socialLabel);
    await p.getByRole('button', { name: /切换编辑类型/ }).click();
    await p.getByRole('menuitemradio', { name, exact: true }).click();
    await p.waitForURL('**/function/' + social);
    await button(p, '查找同批稿件').click();
    await dialog(p).getByRole('button', { name: /同批快讯.*继续编辑/ }).click();
    await p.waitForURL('**/function/' + route);
    await field(p, '添加话题').fill(pending);
    await p.goBack();
    await p.waitForURL('**/function/' + social);
    assert.equal(await field(p, '添加话题').inputValue(), '');
    assert.equal((await read(p, home)).activeChannelKey, social);
    await p.goBack();
    await p.waitForURL('**/function/' + route);
    await selected(p, label, socialLabel);
    await p.goForward();
    await p.waitForURL('**/function/' + social);
    await field(p, '添加话题').waitFor();
    await p.goForward();
    await p.waitForURL('**/function/' + route);
    await selected(p, socialLabel, label);
    assert.equal(await field(p, '添加话题').inputValue(), pending);
    assert.ok(!await p.evaluate(text => JSON.stringify(history.state).includes(text), pending));
    await check('history', 'article', 'writer pm news-article-editor');
  } });

  cases.push({ name: 'topicOnly-' + social, route: social, seed: {
    [key(social)]: { activeChannelKey: social, selectedChannels: [social, home],
      topicDrafts: { [social]: pending }, channelContent: { [home]: note('同批报道', '赛场消息') } },
  }, async run(p, check) {
    const tabs = p.getByRole('group', { name: '稿件渠道', exact: true });
    const topic = field(p, '添加话题');
    await selected(p, socialLabel, label);
    assert.equal(await topic.inputValue(), pending);
    await button(tabs, label).click();
    await field(p, '稿件标题').waitFor();
    await button(tabs, socialLabel).click();
    assert.equal(await topic.inputValue(), pending);
    await button(p, '确认添加话题').click();
    await button(p, '移除话题 ' + pending).waitFor();
    await check('confirmed', 'article', 'writer pm news-article-editor');
  } });
}

cases.push({ name: 'topicOnlyTransfer', route: 'xiaohongshu', seed: {
  [key('xiaohongshu')]: draft('xiaohongshu'),
  [key('weibo')]: { topicDrafts: { weibo: '接力赛' }, channelContent: {} },
}, async run(p, check) {
  await button(p, '转到其他平台').click();
  await button(p.getByRole('dialog', { name: '选一个编辑台' }), '微博').click();
  await button(p.getByRole('dialog', { name: '取用小红书笔记稿件' }), '直接编辑').click();
  assert.equal(await field(p, '添加话题').inputValue(), '接力赛');
  assert.ok(await button(p, '复制全文').isDisabled());
  const saved = await read(p, 'weibo');
  assert.equal(saved.topicDrafts.weibo, '接力赛');
  assert.deepEqual(saved.channelContent.weibo.extra.hashtags, []);
  await check('accepted', 'materials', 'writer', { restart: true });
  await p.reload();
  assert.equal(await field(p, '添加话题').inputValue(), '接力赛');
  assert.ok((await field(p, '微博正文').inputValue()).includes('原稿正文'));
  await check('reloaded', 'materials', 'writer');
} });

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
