const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, root } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

const legacyKey = 'mamage.aiNewsWriter.draft.v2:71:82';
const news = 'press_release', brief = 'report_brief';
const generated = (channel = news) => ({
  title: channel === news ? '模型新闻稿' : '模型工作简报',
  markdown: channel === news ? '# 模型新闻稿\n\n生成的新闻正文。' : '# 模型工作简报\n\n生成的简报正文。',
  references: [],
});
const deferred = () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
};

async function verify(page, base) {
  const seed = {
    formValues: { sourceMaterial: '历史材料' },
    activeChannelKey: news, selectedChannels: [news, brief],
    channelContent: {
      [news]: { title: '种子新闻稿', markdownText: '# 种子新闻稿\n\n新闻正文。' },
      [brief]: { title: '种子工作简报', markdownText: '# 种子工作简报\n\n简报正文。' },
    },
  };
  await page.addInitScript(({ key, seed }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key: legacyKey, seed });
  const posts = [], polls = [], errors = [];
  const retryReceipt = deferred();
  let retries = 0, retried = false;
  const batches = {
    101: { channel: news, submit: deferred(), done: deferred() },
    102: { channel: brief, submit: deferred(), done: deferred() },
  };
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.endsWith('/generate/batch')) {
      const payload = route.request().postDataJSON();
      posts.push(payload);
      const id = payload.channels[0] === news ? 101 : 102;
      await batches[id].submit.wait;
      return route.fulfill({ status: 202, json: { batchId: id, jobs: [{ jobId: id, channelKey: batches[id].channel }] } });
    }
    if (url.pathname.endsWith('/jobs/102/retry')) {
      retries++;
      await retryReceipt.wait;
      retried = true;
      return route.fulfill({ json: { jobId: 102, status: 'pending' } });
    }
    const id = Number(url.pathname.match(/\/batches\/(\d+)$/)?.[1]);
    if (id) {
      polls.push(id);
      const { channel, done } = batches[id];
      await done.wait;
      const failed = id === 102 && !retried;
      const status = failed ? 'failed' : 'succeeded';
      await route.fulfill({ json: { batchId: id, status,
        jobs: [{ jobId: id, channelKey: channel, status, result: failed ? null : generated(channel) }] } });
      return;
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });

  const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
  const material = page.getByRole('textbox', { name: '写作材料', exact: true });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const showMaterial = async () => {
    if (!await material.isVisible()) await click('补充材料 / 重新生成');
  };
  const post = () => page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/generate/batch'));
  const poll = id => page.waitForRequest(req => req.url().endsWith('/batches/' + id));
  const expectTitle = value => page.getByRole('textbox', { name: '稿件标题', exact: true }).filter({ hasText: value }).waitFor({ timeout: 5000 });

  await page.goto(base);
  await expectTitle('种子新闻稿');
  await showMaterial();
  await material.fill('为新闻稿补录的采访');
  let submitted = post();
  await click('重新生成');
  await submitted;
  await click('打开工作简报');
  await expectTitle('种子工作简报');
  await showMaterial();
  assert.equal(await material.inputValue(), '历史材料', '切换稿件后，写作材料仍属于工作简报');
  assert.equal(await page.getByRole('button', { name: '重新生成', exact: true }).isEnabled(), true, '另一篇可独立提交');
  await material.fill('为工作简报核对的材料');
  submitted = post();
  await click('重新生成');
  await submitted;
  await click('打开新闻稿');
  await expectTitle('种子新闻稿');
  await showMaterial();
  await page.getByRole('button', { name: '正在提交', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '正在提交', exact: true }).isDisabled(), true, '原提交等待回执期间禁止重复派发');
  await title.fill('编辑核实后的新闻标题');
  let polling = poll(101);
  batches[101].submit.release();
  await polling;
  await click('打开工作简报');
  await expectTitle('种子工作简报');
  await title.fill('编辑核实后的工作简报');
  await page.getByRole('textbox', { name: '正文段落 1', exact: true }).fill('确认补记的工作简报正文。');
  await click('离开写稿');
  batches[102].submit.release();
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').batchId === 102, legacyKey + ':' + brief);
  batches[101].done.release();
  batches[102].done.release();

  await click('打开新闻稿');
  await page.getByRole('button', { name: '采用生成结果', exact: true }).waitFor();
  await expectTitle('编辑核实后的新闻标题');
  await click('采用生成结果');
  await click('打开工作简报');
  const retry = page.getByRole('button', { name: '重试', exact: true });
  await retry.waitFor();
  const retryRequest = page.waitForRequest(req => req.url().endsWith('/jobs/102/retry'));
  await retry.evaluate(button => { button.click(); button.click(); });
  await retryRequest;
  await click('打开新闻稿');
  await expectTitle('模型新闻稿');
  await click('打开工作简报');
  await showMaterial();
  assert.equal(await page.getByRole('button', { name: '正在提交', exact: true }).isDisabled(), true);
  polling = poll(102);
  retryReceipt.release();
  await polling;
  await page.getByRole('button', { name: '采用生成结果', exact: true }).waitFor();
  await expectTitle('编辑核实后的工作简报');
  await click('保留我的修改');
  await click('打开新闻稿');
  await expectTitle('模型新闻稿');
  await click('撤销编辑');
  await expectTitle('编辑核实后的新闻标题');
  await click('打开工作简报');
  await expectTitle('编辑核实后的工作简报');
  assert.equal(await page.getByRole('textbox', { name: '正文段落 1', exact: true }).innerText(), '确认补记的工作简报正文。');
  await showMaterial();
  assert.equal(await material.inputValue(), '为工作简报核对的材料');
  assert.equal(await page.getByRole('button', { name: '采用生成结果', exact: true }).count(), 0);
  await page.reload();
  await expectTitle('编辑核实后的新闻标题');
  assert.equal(await page.getByRole('button', { name: '采用生成结果', exact: true }).count(), 0);
  assert.deepEqual(posts.map(payload => [payload.channels, payload.form.sourceMaterial]), [
    [[news], '为新闻稿补录的采访'], [[brief], '为工作简报核对的材料'],
  ]);
  assert.equal(retries, 1, '连续点击重试只派发一次');
  assert.deepEqual(polls, [101, 101, 102, 102], '只恢复尚未完成的轮询');
  assert.deepEqual(errors, []);
}

async function verifyActivityAndReview(page, base) {
  const pressKey = legacyKey + ':' + news;
  const url = 'https://example.invalid/report';
  const photo = { id: 13, url: '/api/image/fixture.jpg' };
  await page.addInitScript(({ key, draft }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(draft));
  }, { key: legacyKey, draft: {
    formValues: { sourceMaterial: '共用旧材料' }, selectedPhotos: [photo],
    channelContent: {
      [news]: { title: '新闻稿', markdownText: '新闻正文' },
      [brief]: { title: '工作简报', markdownText: '简报正文' },
    },
  } });
  const checks = [];
  const stale = deferred();
  await page.route('**/*', async route => {
    const target = new URL(route.request().url());
    if (target.origin !== base) return route.abort();
    if (target.pathname === '/api/activity-assets/events/17/material') {
      assert.equal(target.searchParams.get('assetId'), '19');
      return route.fulfill({ json: { title: '离线活动报道', url, text: '存档报道摘要\n' + url, hasOriginal: false } });
    }
    if (target.pathname === '/api/ai/news/check') {
      const payload = route.request().postDataJSON();
      checks.push(payload);
      assert.equal(route.request().headers()['x-mamage-unit-id'], '82');
      if (checks.length === 1) {
        await stale.wait;
        try { await route.fulfill({ status: 500, json: { message: '已离开的新闻稿核对失败' } }); }
        catch (error) { if (!/canceled|closed|Invalid InterceptionId/i.test(error.message)) throw error; }
        return;
      }
      if (checks.length === 2) return route.fulfill({ status: 500, json: { message: '当前简报核对失败' } });
      return route.fulfill({ json: { issues: [{ message: '简报需核实名称' }] } });
    }
    if (target.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });

  const click = name => page.getByRole('button', { name, exact: true }).click();
  const material = page.getByRole('textbox', { name: '写作材料', exact: true });
  await page.goto(base + '/?activity');
  await click('追加到写作材料');
  assert.equal(await material.inputValue(), '共用旧材料\n\n存档报道摘要\n' + url);
  const reviewStarted = page.waitForRequest(req => req.url().endsWith('/api/ai/news/check'));
  await click('核对当前稿');
  const previousReview = await reviewStarted;
  const cancelled = page.waitForEvent('requestfailed', { predicate: req => req === previousReview });
  await click('打开工作简报');
  await cancelled;
  await click('补充材料 / 重新生成');
  assert.equal(await material.inputValue(), '共用旧材料');
  assert.equal(await page.getByText('1 张', { exact: true }).count(), 1, '旧草稿图片跟随所属渠道恢复');
  await click('核对当前稿');
  await page.getByText('当前简报核对失败', { exact: true }).waitFor();
  stale.release();
  await click('核对当前稿');
  await page.getByText('简报需核实名称', { exact: true }).waitFor();
  assert.equal(await page.getByText('已离开的新闻稿核对失败', { exact: true }).count(), 0);
  assert.deepEqual(checks.map(payload => [payload.title, payload.photoIds, payload.form.activitySources]), [
    ['新闻稿', [13], [{ eventId: 17, assetId: 19, url }]],
    ['工作简报', [13], undefined],
    ['工作简报', [13], undefined],
  ]);

  await click('打开新闻稿');
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  if (await dialog.isVisible()) await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await click('补充材料 / 重新生成');
  assert.match(await material.inputValue(), /存档报道摘要/);
  const saved = await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    draft.formValues.sourceMaterial = '另一页刚写入的材料';
    localStorage.setItem(key, JSON.stringify(draft));
    return draft;
  }, pressKey);
  await click('清空草稿');
  await page.getByRole('dialog').getByRole('button', { name: '清空草稿', exact: true }).click();
  await page.getByText('草稿已在其他页面更新，当前内容已保留', { exact: true }).waitFor();
  assert.match(await material.inputValue(), /存档报道摘要/);
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), pressKey), saved);
  assert.deepEqual(saved.formValues.activitySources, [{ eventId: 17, assetId: 19, url }]);
}

async function verifyPartialBatch(page, base) {
  const channelJobs = [{ jobId: 301, channelKey: news }, { jobId: 302, channelKey: brief }];
  let retried = false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/generate/batch') {
      assert.deepEqual(route.request().postDataJSON().channels, [news, brief]);
      return route.fulfill({ status: 202, json: { batchId: 300, jobs: channelJobs } });
    }
    if (url.pathname === '/api/ai/news/jobs/301/retry') {
      retried = true;
      return route.fulfill({ json: { jobId: 301, status: 'pending' } });
    }
    if (url.pathname === '/api/ai/news/batches/300') {
      return route.fulfill({ json: { batchId: 300, status: retried ? 'succeeded' : 'partial', jobs: channelJobs.map(job =>
        !retried && job.channelKey === news ? { ...job, status: 'failed', error: '模拟主渠道失败' }
          : { ...job, status: 'succeeded', result: generated(job.channelKey) }) } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });

  const result = page.getByRole('region', { name: '稿件', exact: true });
  const briefButton = result.getByRole('button', { name: '工作简报', exact: true });
  const newsButton = result.getByRole('button', { name: '新闻稿', exact: true });
  const title = result.getByRole('textbox', { name: '稿件标题', exact: true });
  await page.goto(base);
  await page.getByRole('textbox', { name: '写作材料', exact: true }).fill('离线模拟活动材料');
  await page.getByText('更多设置', { exact: false }).click();
  await page.getByText('写作设置', { exact: false }).click();
  await page.getByText('同时生成其他平台', { exact: true }).click();
  await page.getByRole('checkbox', { name: '工作简报', exact: true }).check();
  await page.getByRole('button', { name: '生成初稿', exact: true }).click();
  await page.getByText('模拟主渠道失败', { exact: true }).waitFor();
  await briefButton.click();
  await title.filter({ hasText: '模型工作简报' }).waitFor();
  assert.equal(await briefButton.count(), 0, '已打开唯一成功稿件时无需再显示单个切换项');

  await page.reload();
  await title.filter({ hasText: '模型工作简报' }).waitFor();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await newsButton.click();
  await title.filter({ hasText: '模型新闻稿' }).waitFor();
  await briefButton.click();
  await title.filter({ hasText: '模型工作简报' }).waitFor();
}

async function main() {
  const dist = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-news-writer-switch-'));
  let server, browser;
  try {
    const config = require('../webpack.config')({}, { mode: 'development' });
    await new Promise((resolve, reject) => require('webpack')({ ...config, context: root, entry: './scripts/fixtures/news-writer-switch.jsx',
      devtool: false, output: { ...config.output, path: dist }, optimization: { splitChunks: false } }, (error, stats) =>
      error || stats.hasErrors() ? reject(error || Error(stats.toString({ all: false, errors: true }))) : resolve()));
    server = createServer({ distDirectory: dist });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(7000);
    await verify(page, `http://127.0.0.1:${server.address().port}`);
    const activityPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    activityPage.setDefaultTimeout(7000);
    await verifyActivityAndReview(activityPage, `http://127.0.0.1:${server.address().port}`);
    const partialPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    partialPage.setDefaultTimeout(7000);
    await verifyPartialBatch(partialPage, `http://127.0.0.1:${server.address().port}`);
    console.log('通过：稿件切换与重试、草稿冲突、活动资料与核对、矩阵部分成功后的结果切换');
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(dist, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
