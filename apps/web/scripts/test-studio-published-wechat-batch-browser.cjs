// node apps/web/scripts/test-studio-published-wechat-batch-browser.cjs [dist]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const draftKey = 'mamage.aiNewsWriter.draft.v2:7:11:';
const material = { id: 21, platform: 'wechat_article', title: '校园开放日回顾', publishedOn: '2026-05-18',
  url: 'https://example.invalid/articles/21', body: '去年，志愿者第一次带中学生走进天文台。' };
const style = { id: 22, platform: 'xiaohongshu', title: '星空观察手记', publishedOn: '2026-06-02',
  url: 'https://example.invalid/articles/22', body: '天刚擦黑，排在第一位的同学就踮起脚尖。' };
const notes = '本次采访确认，天文台将在周五晚增设一场观测。';
const sourceMaterial = [notes, material.title, material.body].join('\n\n');
const wechat = { title: '周五，一起去看星星', markdown: '这周五，天文台为大家加开一场夜间观测。', references: [] };
const news = { title: '校园开放日增设夜间观测', markdown: '学校天文台将于周五晚加开观测场次。', references: [] };
const jobs = [{ channelKey: 'press_release', jobId: 31 }, { channelKey: 'wechat_article', jobId: 32 }];

async function run(p, check) {
  const origin = new URL(p.url()).origin, submissions = [];
  await p.getByText(/暂未配置 AI 写作/).waitFor();
  await check('entry', 'materials', 'writer');
  await p.route(url => url.origin === origin && url.pathname.startsWith('/api/ai/news/'), route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.headers()['x-mamage-unit-id'] !== '11') return route.fallback();
    const send = json => route.fulfill({ json });
    if (req.method() === 'POST' && path.endsWith('/generate/batch')) {
      submissions.push(req.postDataJSON());
      return send({ batchId: 30, jobs });
    }
    if (req.method() !== 'GET') return route.fallback();
    if (path.endsWith('/capabilities')) return send({ generationAvailable: true, channels: jobs.map(j => ({ key: j.channelKey })) });
    if (path.endsWith('/publications')) return send({ items: [material, style], hasMore: false });
    const item = [material, style].find(item => path.endsWith('/publications/' + item.id));
    if (item) return send(item);
    if (path.endsWith('/batches/30')) return send({ batchId: 30, status: 'succeeded',
      jobs: jobs.map(job => ({ ...job, status: 'succeeded', result: job.channelKey === 'wechat_article' ? wechat : news })) });
    return route.fallback();
  });

  await button(p, '重试').click(); // Refresh the fixture's generation capability.
  await p.locator('#news-source-material').fill(notes);
  for (const [item, action] of [[material, '加入写作材料'], [style, '只借写法']]) {
    await button(p, '参考已发稿').click();
    const dialog = p.getByRole('dialog');
    await dialog.getByRole('button', { name: new RegExp(item.title) }).click();
    await button(dialog, action).click();
    await dialog.waitFor({ state: 'hidden' });
  }

  await p.getByText('同时生成其他平台', { exact: true }).click();
  await p.getByRole('checkbox', { name: '公众号推文', exact: true }).check();
  await button(p, '生成初稿').click();
  const tabs = p.getByRole('group', { name: '稿件渠道' });
  assert.equal(await button(tabs, '新闻稿').getAttribute('aria-pressed'), 'true');
  await button(tabs, '公众号推文').click();
  await button(p, '确认内容，选择样式').click();
  const incoming = p.getByRole('dialog', { name: '取用公众号稿件' });
  await incoming.getByText(wechat.title, { exact: true }).waitFor();
  assert.ok((await incoming.innerText()).includes(wechat.markdown));
  const read = key => p.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const original = await read(draftKey + 'press_release');
  assert.deepEqual(original.publicationClips.map(clip => clip.kind), ['material', 'style']);

  await button(incoming, '直接编辑').click();
  await p.getByRole('heading', { name: '公众号内容稿' }).waitFor();
  const id = await read('mamage.wechat.workflow.v1:7:11:active-article');
  assert.ok(id);
  const key = draftKey + 'article:' + id;
  await p.waitForFunction(k => JSON.parse(localStorage.getItem(k))?.channelContent?.wechat_article?.markdownText, key);
  const saved = await read(key);
  assert.ok(saved.channelContent.wechat_article.markdownText.includes(wechat.markdown));
  assert.deepEqual(saved.publicationClips, original.publicationClips);
  assert.equal(saved.formValues.sourceMaterial, sourceMaterial);
  assert.equal(saved.referenceArticle, style.body);

  await button(p, '补充材料 / 重新生成').click();
  assert.equal(await p.locator('#news-source-material').inputValue(), sourceMaterial);
  await p.getByText(/更多设置/).click();
  await p.getByText(/写作设置/).click();
  assert.equal(await p.getByLabel('文风范文 · 可选').inputValue(), style.body);
  const references = p.getByRole('region', { name: '已发稿参考' });
  for (const item of [material, style]) {
    const clip = references.locator('details').filter({ hasText: item.title });
    await clip.getByText(item.title, { exact: true }).click();
    await clip.getByText(item.body).waitFor();
    await clip.getByText('发布于 ' + item.publishedOn).waitFor();
    assert.equal(await clip.getByRole('link', { name: '查看原文' }).getAttribute('href'), item.url);
  }

  // Includes two publication lookups and a batch generation before the handoff.
  await check('accepted', 'combined', 'writer pm news-article-editor wechat-writing', { delta: 155000 });
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].channels, ['press_release', 'wechat_article']);
  assert.equal(submissions[0].form.sourceMaterial, sourceMaterial);
  assert.equal(submissions[0].referenceArticle, style.body);
}

runCases([{ name: 'publishedWechatBatch', route: 'news', seed: {}, run }])
  .catch(error => { console.error(error); process.exitCode = 1; });
