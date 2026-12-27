// node scripts/test-studio-publication-destinations-browser.cjs [dist] [scenario ...]
const assert = require('node:assert/strict');
const { runCases, wx, articleKey, saved } = require('./test-studio-entry-budget.cjs');

const endpoint = '/api/ai/news/publications';
const active = 'mamage.wechat.workflow.v1:7:11:active-article';
const articles = 'mamage.aiNewsWriter.draft.v2:7:11:article:';
const previous = saved('content', '上周的采访稿，仍在编辑。')[articleKey];
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const field = (scope, name) => scope.getByRole('textbox', { name, exact: true });

async function run(p, check, destination) {
  const wechat = destination === wx;
  const budget = wechat ? 'library' : 'video', allowed = wechat ? 'wechat-writing composer' : 'video-editor';
  const origin = new URL(p.url()).origin, records = [], calls = [];
  await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    calls.push([req.method(), path, req.headers()['x-mamage-unit-id']]);
    if (path === endpoint && req.method() === 'POST') {
      const item = { ...req.postDataJSON(), id: records.length + 41 };
      records.push(item);
      return route.fulfill({ status: 201, json: item });
    }
    if (req.method() !== 'GET') return route.abort();
    if (path === endpoint) {
      const items = records.map(item => ({ ...item, body: undefined, excerpt: item.body.slice(0, 12) }));
      return route.fulfill({ json: { items, hasMore: false } });
    }
    const item = records.find(row => path === endpoint + '/' + row.id);
    return item ? route.fulfill({ json: item }) : route.abort();
  });
  const expectCalls = (...expected) => assert.deepEqual(calls.splice(0), expected);
  const review = p.getByRole('dialog', { name: '取用已发稿', exact: true });
  const video = p.getByRole('dialog', { name: '发布文案', exact: true });
  const note = field(p, '笔记正文');
  async function send(title, paragraph) {
    await field(p, '笔记标题').fill(title);
    await note.fill('清早，我们在湖边集合。\n\n' + paragraph);
    await button(p, '参考已发稿').click();
    const dialog = p.getByRole('dialog');
    await button(dialog, '收录本稿').click();
    await button(dialog, '收录到工作空间').click();
    await button(dialog, '确认收录').click();
    await dialog.getByText('用这篇写其他平台').waitFor();
    await check(records.length === 1 ? 'saved' : 'savedAgain', 'materials', 'writer', { restart: true });
    expectCalls(['GET', endpoint, '11'], ['POST', endpoint, '11']);
    const read = ['GET', endpoint + '/' + records.at(-1).id, '11'];
    await button(dialog, wechat ? '公众号推文' : '抖音').click();
    // A real pointer must reach the selection even over the video copy dialog.
    await review.getByRole('checkbox', { name: paragraph, exact: true }).check();
    assert.equal(new URL(p.url()).pathname, '/function/' + destination);
    expectCalls(read);
    return read;
  }

  const drafts = () => p.evaluate(prefix => Object.keys(localStorage).filter(key => key.startsWith(prefix) ||
    key.startsWith('mamage_video_publication_v1:') || key === 'mamage_video_editor_project_v2:7:11'), articles);
  const readLocal = key => p.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  await send('校园观鸟第一课', '大家学会了调节望远镜。');
  await button(review, '关闭').click();
  await review.waitFor({ state: 'hidden' });
  await check('cancel', budget, allowed, { restart: true });
  assert.deepEqual(await drafts(), wechat ? [articleKey] : [], '取消不应创建空稿或工程');
  if (wechat) assert.equal(await readLocal(active), 'saved');
  await p.goBack();
  await note.waitFor();
  await p.goForward();
  await (wechat ? button(p, '新建推文') : field(video, '正文')).waitFor();
  await check('forward', budget, allowed, { delta: 0, restart: true });
  assert.equal(await review.count(), 0, '前进不应重放已取消的取用');
  expectCalls();

  await p.goBack();
  const title = '校园观鸟第二课', selected = '志愿者带着同学们辨认了三种候鸟。';
  const read = await send(title, selected);
  await button(review, wechat ? '加入写作材料' : '追加到文案').click();
  await review.waitFor({ state: 'hidden' });
  if (wechat) {
    const text = title + '\n\n' + selected;
    assert.equal(await p.locator('#news-source-material').inputValue(), text);
    const id = await readLocal(active);
    assert.ok(id && id !== 'saved');
    const key = articles + id;
    await p.waitForFunction(k => localStorage.getItem(k), key);
    assert.deepEqual((await drafts()).sort(), [articleKey, key].sort());
    assert.deepEqual(await readLocal(articleKey), previous);
    const draft = await readLocal(key);
    assert.equal(draft.formValues.sourceMaterial, text);
    assert.equal(draft.activeChannelKey, 'wechat_article');
    assert.ok(!draft.channelContent?.wechat_article?.markdownText);
    await check('article', 'materials', 'wechat-writing composer writer');
  } else {
    assert.equal(await video.getByRole('combobox', { name: '发布平台' }).inputValue(), 'douyin');
    assert.equal(await field(video, '正文').inputValue(), selected);
    await check('copy', 'video', 'video-editor', { idle: true });
    const revisions = (await drafts()).filter(key => key.includes(':revision:'));
    assert.equal(revisions.length, 1);
    const copy = await readLocal(revisions[0]);
    assert.equal(copy.platform, 'douyin');
    assert.equal(copy.draft.body, selected);
  }
  expectCalls(read);
}

runCases([
  { name: 'publicationWechat', route: 'xiaohongshu', seed: { [active]: 'saved', [articleKey]: previous },
    run: (p, check) => run(p, check, wx) },
  { name: 'publicationDouyin', route: 'xiaohongshu', seed: {}, run: (p, check) => run(p, check, 'video') },
]).catch(error => { console.error(error); process.exitCode = 1; });
