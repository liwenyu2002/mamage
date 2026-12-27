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

const waitForPost = (page, pathname) => page.waitForResponse(response =>
  response.request().method() === 'POST' && new URL(response.url()).pathname === pathname);

async function clickWithNewUsageConfirmation(page, button, accept = true) {
  const prompt = page.waitForEvent('dialog').then(async dialog => {
    const message = dialog.message();
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    assert.match(message, /新任务会另计用量/);
  });
  await Promise.all([prompt, button.click()]);
}

async function verify(page, base) {
  const seed = {
    formValues: { sourceMaterial: '历史材料' },
    activeChannelKey: news, selectedChannels: [news, brief],
    channelContent: {
      [news]: { title: '种子新闻稿', markdownText: '# 种子新闻稿\n\n新闻正文。\n\n![原图库配图](/api/image/current.jpg)',
        photos: [{ id: 301, url: '/api/image/current.jpg' }] },
      [brief]: { title: '种子工作简报', markdownText: '# 种子工作简报\n\n简报正文。' },
    },
  };
  await page.addInitScript(({ key, seed }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key: legacyKey, seed });
  const posts = [], polls = [], verifications = [], errors = [];
  const comparisonReads = [];
  const historyReads = [];
  let comparing = false;
  const candidate = { ...generated(),
    markdown: generated().markdown + '\n\n![生成稿配图](/api/image/candidate.jpg)\n\n<img src="https://example.invalid/unrequested.jpg" alt="文内配图">',
    photos: [{ id: 302, url: '/api/image/candidate.jpg' }],
    references: [{ id: 40, revisionId: 7, title: '团代会会议记录' }],
  };
  const retryReceipt = deferred();
  let retries = 0, retried = false;
  const batches = {
    101: { channel: news, submit: deferred(), done: deferred() },
    102: { channel: brief, submit: deferred(), done: deferred() },
  };
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (comparing && (url.origin !== base || url.pathname.startsWith('/api/'))) comparisonReads.push(url.pathname);
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/photos/station-items') {
      historyReads.push([route.request().method(), route.request().postDataJSON()]);
      return route.fulfill({ json: { items: [{ id: 301, url: '/api/image/current.jpg' }] } });
    }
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
      const verifying = url.searchParams.get('verifySources') === '1';
      if (verifying) verifications.push([id, url.searchParams.get('progress'), url.searchParams.get('received')]);
      else polls.push(id);
      const { channel, done } = batches[id];
      await done.wait;
      const failed = id === 102 && !retried;
      const status = failed ? 'failed' : 'succeeded';
      await route.fulfill({ json: { batchId: id, status,
        jobs: [{ jobId: id, channelKey: channel, status, result: failed || url.searchParams.get('received') === String(id) ? null : id === 101 ? candidate : generated(channel) }] } });
      return;
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });

  const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
  const material = page.locator('#news-source-material');
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const showMaterial = async () => {
    if (!await material.isVisible()) await click('补充材料 / 重新生成');
  };
  const post = () => page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/generate/batch'));
  const poll = id => page.waitForRequest(req => new URL(req.url()).pathname.endsWith('/batches/' + id));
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
  const pressKey = legacyKey + ':' + news;
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').pendingResults?.press_release?.jobId === 101, pressKey);
  // 切回新闻稿后，先等编辑器的懒加载配图完成（本用例返回 404），再记录对照操作的请求。
  await page.waitForFunction(() => document.querySelector('.news-edit-photo img[src="/api/image/current.jpg"]')?.complete);
  const beforePreview = await page.evaluate(key => localStorage.getItem(key), pressKey);
  comparing = true;
  await click('查看生成稿');
  const dialog = page.getByRole('dialog', { name: '对照生成稿' });
  const before = dialog.getByRole('region', { name: '当前稿', exact: true });
  const after = dialog.getByRole('region', { name: '生成稿', exact: true });
  await before.getByText('编辑核实后的新闻标题', { exact: true }).waitFor();
  assert.match(await before.innerText(), /新闻正文。/);
  assert.match(await before.innerText(), /图库照片 #301 · 原图库配图 · 移除/);
  await after.getByText('模型新闻稿', { exact: true }).waitFor();
  await after.locator('mark').filter({ hasText: '生成的新闻正文。' }).waitFor();
  assert.match(await after.innerText(), /图库照片 #302 · 生成稿配图 · 新增/);
  assert.match(await after.innerText(), /团代会会议记录 · 版本 #7/);
  assert.match(await after.innerText(), /来源任务 #101/);
  assert.equal(await dialog.locator('img, iframe, a, input, [contenteditable=true]').count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await dialog.evaluate(element => element.getBoundingClientRect().right <= innerWidth));
  await click('关闭对照');
  await dialog.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 960 });
  assert.deepEqual(comparisonReads, []);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), pressKey), beforePreview);
  comparing = false;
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
  assert.deepEqual(historyReads, [], '撤销前不应重新读取历史配图');
  await click('撤销编辑');
  await expectTitle('编辑核实后的新闻标题');
  assert.deepEqual(historyReads, [['POST', { photoIds: [301], projection: 'editor' }]]);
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
  assert.ok(verifications.length >= 2 && verifications.every(([, mode]) => mode === '1'));
  for (const id of [101, 102]) {
    assert.ok(verifications.some(([batch, , received]) => batch === id && received === String(id)), '已收稿只核验权限，不重复下载');
  }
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
  const material = page.locator('#news-source-material');
  await page.goto(base + '/?activity');
  const dialog = page.getByRole('dialog', { name: '预览活动资料' });
  await click('追加到写作材料');
  // The preview rechecks the source before appending it to the draft.
  await dialog.waitFor({ state: 'hidden' });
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
  const received = [];
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/generate/batch') {
      const payload = route.request().postDataJSON();
      assert.deepEqual(payload.channels, [news, brief]);
      assert.equal(payload.channelSettings[brief].targetWords, '500-1000');
      assert.equal(payload.channelSettings[news].targetWords, '500-800');
      return route.fulfill({ status: 202, json: { batchId: 300, jobs: channelJobs } });
    }
    if (url.pathname === '/api/ai/news/jobs/301/retry') {
      retried = true;
      return route.fulfill({ json: { jobId: 301, status: 'pending' } });
    }
    if (url.pathname === '/api/ai/news/batches/300') {
      const seen = url.searchParams.get('received');
      received.push([url.searchParams.get('progress'), seen, url.searchParams.get('verifySources')]);

      return route.fulfill({ json: { batchId: 300, status: retried ? 'succeeded' : 'partial', jobs: channelJobs.map(job =>
        !retried && job.channelKey === news ? { ...job, status: 'failed', error: '模拟主渠道失败' }
          : { ...job, status: 'succeeded', result: seen === String(job.jobId) ? null : generated(job.channelKey) }) } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });

  const result = page.getByRole('region', { name: '稿件', exact: true });
  const briefButton = result.getByRole('button', { name: '工作简报', exact: true });
  const newsButton = result.getByRole('button', { name: '新闻稿', exact: true });
  const title = result.getByRole('textbox', { name: '稿件标题', exact: true });
  await page.goto(base);
  await page.locator('#news-source-material').fill('离线模拟活动材料');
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
  assert.deepEqual(received, [['1', null, null], ['1', '302', '1'], ['1', '302', null]], '重开只复核授权，重试只拉取尚未交付的稿件');
}

async function verifyChannelSettings(page, base) {
  const submitted = [];
  const url = 'https://example.invalid/association';
  const date = '2026-07-08';
  const title = '团代会筹备及正式会议';
  const body = '7 月 14 日，会议召开。\n\n来源报道\n' + url;
  await page.addInitScript(({ key, draft }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(draft));
  }, { key: legacyKey + ':' + news, draft: {
    sourceAlbumDefaults: { eventDate: date, eventName: title },
    formValues: { sourceMaterial: body, eventDate: date, eventName: title,
      activitySources: [{ eventId: 17, assetId: 19, title: '会议报道', url }] },
    selectedPhotos: [{ id: 13, url: '/api/image/fixture.jpg', projectTitle: title, projectId: 67, eventDate: date }],
    selectedChannels: [news],
  } });
  await page.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin !== base) return route.abort();
    if (target.pathname.endsWith('/generate/batch')) {
      submitted.push(route.request().postDataJSON());
      if (submitted.length === 1) return route.fulfill({ status: 409, json: {
        code: 'ACTIVITY_SOURCE_UNAVAILABLE', message: '报道不可用',
      } });
      return route.fulfill({ status: 422, json: { message: '材料待补充' } });
    }
    if (target.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const options = async () => {
    for (const selector of ['.news-more-options', '.news-writing-settings', '.news-additional-channels'])
      await page.locator(selector + ' > summary').click();
  };
  const select = async (label, value) => {
    await page.getByRole('combobox', { name: label, exact: true }).click();
    await page.getByRole('option', { name: value, exact: true }).click();
  };
  await page.goto(base);
  await options();
  await page.getByRole('checkbox', { name: '小红书笔记', exact: true }).check();
  await select('笔记写法', '报名预告');
  await select('小红书篇幅', '300-500 字');
  await select('笔记写法', '互动征集');
  await page.getByRole('combobox', { name: '小红书篇幅', exact: true }).filter({ hasText: '300-500 字' }).waitFor();
  await select('笔记写法', '报名预告');
  await page.getByRole('checkbox', { name: '微博', exact: true }).check();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await click('生成初稿');
  const warning = page.getByRole('region', { name: '活动报道可用性' });
  await warning.waitFor();
  assert.match(await warning.textContent(), /会议报道/);
  assert.equal(submitted.length, 1);
  const { channelSettings: settings, form } = submitted[0];
  assert.equal(form.eventDate, '', 'the date of the photo album has not been confirmed');
  assert.equal(form.eventName, '');
  assert.equal(settings.press_release.targetWords, '500-800');
  assert.equal(settings.xiaohongshu.targetWords, '300-500');
  assert.match(settings.xiaohongshu.tone, /参加方式/);
  assert.equal(settings.weibo.targetWords, '80-140');
  await click('检查写作材料');
  const material = page.locator('#news-source-material');
  assert.equal(await material.inputValue(), body);
  assert.ok(await material.evaluate(field => field === document.activeElement));
  await material.fill('确认活动日期，材料已核对。');
  await warning.waitFor({ state: 'hidden' });
  await click('用作活动名');
  await click('用作活动日期');
  await page.waitForFunction(({ key, date }) => JSON.parse(localStorage.getItem(key))?.formValues?.eventDate === date,
    { key: legacyKey + ':' + news, date });
  await page.reload();
  await options();
  await page.getByRole('combobox', { name: '笔记写法' }).filter({ hasText: '报名预告' }).waitFor();
  await clickWithNewUsageConfirmation(page, page.getByRole('button', { name: '生成初稿', exact: true }));
  await page.locator('#news-input-error').waitFor();
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[1].channelSettings, settings);
  assert.equal(submitted[1].form.eventName, title);
  assert.equal(submitted[1].form.eventDate, date);
  assert.equal(submitted[1].form.activitySources, undefined);
}

async function verifyPhotoOnly(page, base) {
  const submitted = [], reviews = [];
  const key = legacyKey + ':' + news;
  await page.addInitScript(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), {
    key, draft: {
      selectedChannels: [news], formValues: { sourceMaterial: '' },
      selectedPhotos: [{ id: 131, projectId: 67, projectTitle: '筹备与闭幕', description: '页面里的陈旧说明',
        url: '/api/image/fixture.jpg', eventDate: '2026-07-08' }],
    },
  });
  await page.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin !== base) return route.abort();
    if (target.pathname.endsWith('/material-review')) {
      reviews.push(route.request().postDataJSON());
      return route.fulfill({ json: { groups: [], albumInfo: [{ id: 67, title: '当前可访问的相册', tags: [], timeline: [] }] } });
    }
    if (target.pathname.endsWith('/station-items')) {
      assert.deepEqual(route.request().postDataJSON(), { photoIds: [131], projection: 'editor' });
      return route.fulfill({ json: { items: [{ id: 131, projectId: 68, projectTitle: '移图后的相册',
        url: '/api/image/fixture.jpg' }] } });
    }
    if (target.pathname.endsWith('/generate/batch')) {
      submitted.push(route.request().postDataJSON());
      if (submitted.length === 1) return route.fulfill({ status: 422, json: { message: '请补充一句活动要点' } });
      if (submitted.length === 2) return route.fulfill({ status: 409, json: { code: 'PHOTO_CONTEXT_CHANGED',
        message: '所选照片的相册归属已变化，请重新确认选图后再提交。' } });
      return route.fulfill({ status: 202, json: { batchId: 788, jobs: [{ channelKey: news, jobId: 789 }] } });
    }
    if (target.pathname.endsWith('/batches/788')) return route.fulfill({ json: {
      batchId: 788, status: 'succeeded', jobs: [{ jobId: 789, channelKey: news, status: 'succeeded', result: generated() }],
    } });
    if (target.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.goto(base);
  await page.locator('#news-source-material').waitFor();
  assert.equal(reviews.length, 0, 'review is opt-in');
  await click('查看有效信息');
  await page.getByRole('region', { name: '有效信息' }).getByText('当前可访问的相册').waitFor();
  assert.deepEqual(reviews[0].selectedPhotos, [{ id: 131, expectedProjectId: 67 }]);
  await click('收起有效信息');
  await click('生成初稿');
  await page.getByRole('alert').filter({ hasText: '请补充一句活动要点' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'news-source-material');
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].selectedPhotos, [{ id: 131, expectedProjectId: 67 }]);
  assert.equal(submitted[0].form.eventName, '');
  assert.equal(submitted[0].form.eventDate, '');
  assert.equal(submitted[0].form.sourceMaterial, '');
  assert.equal(submitted[0].form.targetWordsEdited, undefined);
  await page.locator('#news-source-material').fill('代表就工作报告分组讨论。');
  await click('生成初稿');
  await page.getByRole('alert').filter({ hasText: '相册归属已变化，请重新确认选图' }).waitFor();
  assert.deepEqual(submitted[1].selectedPhotos, [{ id: 131, expectedProjectId: 67 }]);
  assert.equal(await page.locator('#news-source-material').inputValue(), '代表就工作报告分组讨论。');
  await click('调整照片');
  const picker = page.getByRole('dialog', { name: '选择活动照片' });
  await picker.getByRole('button', { name: '使用所选照片', exact: true }).click();
  await picker.waitFor({ state: 'hidden' });
  const [receipt] = await Promise.all([
    waitForPost(page, '/api/ai/news/generate/batch'),
    page.getByRole('button', { name: '生成初稿', exact: true }).dblclick(),
  ]);
  assert.equal(receipt.status(), 202);
  assert.equal(submitted[2].form.sourceMaterial, '代表就工作报告分组讨论。');
  assert.deepEqual(submitted[2].selectedPhotos, [{ id: 131, expectedProjectId: 68 }]);
  assert.equal(submitted[0].clientRequestId, submitted[1].clientRequestId, '明确拒绝后补料沿用请求号');
  assert.equal(submitted[1].clientRequestId, submitted[2].clientRequestId, '重新确认照片后沿用被拒绝请求的编号');
  await page.getByRole('textbox', { name: '稿件标题', exact: true }).filter({ hasText: generated().title }).waitFor();
  await page.waitForFunction(key => {
    const draft = JSON.parse(localStorage.getItem(key) || '{}');
    return draft.batchId === 788 && draft.channelContent?.press_release?.sourceJobId === 789;
  }, key);
  assert.equal(submitted.length, 3, '重新确认后双击只提交一次');
}

async function verifyReceiptRecovery(page, base) {
  const requests = [];
  const key = legacyKey + ':' + news;
  let polls = 0;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/generate/batch') {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1 || requests.length === 3) {
        return route.fulfill({ status: 502, json: { message: '响应中断' } });
      }
      const batchId = requests.length === 2 ? 500 : 600;
      return route.fulfill({ status: 202, json: { batchId, jobs: [{ jobId: batchId + 1, channelKey: news }] } });
    }
    if (/^\/api\/ai\/news\/batches\/[56]00$/.test(url.pathname)) {
      const batchId = Number(url.pathname.split('/').pop());
      if (++polls === 1) return route.fulfill({ status: 403, json: {} });
      return route.fulfill({ json: { batchId, status: 'succeeded',
        jobs: [{ jobId: batchId + 1, channelKey: news, status: 'succeeded', result: generated() }] } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  await page.goto(base);
  const material = page.locator('#news-source-material');
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const showMaterial = async () => { if (!await material.isVisible()) await click('补充材料 / 重新生成'); };
  await material.fill('参会人员核对完毕。');
  await click('生成初稿');
  await page.locator('#news-input-error').waitFor();
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').formValues?.sourceMaterial, key);
  await page.reload();
  await material.waitFor();
  assert.equal(await material.inputValue(), '参会人员核对完毕。');
  await click('生成初稿');
  await click('重新连接');
  const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
  await title.filter({ hasText: '模型新闻稿' }).waitFor();
  assert.match(requests[0].clientRequestId, /^[A-Za-z0-9_-]{8,100}$/);
  assert.equal(requests[0].clientRequestId, requests[1].clientRequestId, '刷新后同一任务重试必须复用回执');
  assert.equal(polls, 2);
  await showMaterial();
  await clickWithNewUsageConfirmation(page, page.getByRole('button', { name: '重新生成', exact: true }));
  await page.locator('#news-input-error').waitFor();
  assert.notEqual(requests[2].clientRequestId, requests[1].clientRequestId, '主动重新生成是新意图');
  const originalMaterial = await material.inputValue();
  await material.fill('补充采访后发起另一篇。');
  await clickWithNewUsageConfirmation(page, page.getByRole('button', { name: '重新生成', exact: true }), false);
  assert.equal(requests.length, 3, '回执不确定时改材料，取消确认不提交新任务');
  await material.fill(originalMaterial);
  await title.fill('已核实后的标题');
  const [replayed] = await Promise.all([
    waitForPost(page, '/api/ai/news/generate/batch'),
    click('保留手稿，另生成一版'),
  ]);
  assert.equal(replayed.status(), 202);
  assert.equal(requests[2].clientRequestId, requests[3].clientRequestId);
  await page.getByText('已保留手稿。可对照生成稿后再决定是否替换。', { exact: true }).waitFor();
  await click('保留我的修改');
  await title.filter({ hasText: '已核实后的标题' }).waitFor();
}

async function verifyInterruptedAcknowledgement(page, base) {
  const key = legacyKey + ':' + news;
  const requests = [], received = [];
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.endsWith('/generate/batch')) {
      requests.push(route.request().postDataJSON().clientRequestId);
      // The intent is committed before the POST. Hold only the acknowledgement.
      await page.evaluate(key => {
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.open = (...args) => {
          const request = open(...args);
          if (args[0] !== 'mamage-ai-submissions') return request;
          indexedDB.open = open;
          request.addEventListener('success', event => {
            event.stopImmediatePropagation();
            window.releaseAck = () => new Promise((resolve, reject) => {
              request.onsuccess();
              const check = request.result.transaction('receipts').objectStore('receipts').get(key);
              check.onsuccess = () => resolve(check.result?.completed);
              check.onerror = () => reject(check.error);
            });
          }, { once: true });
          return request;
        };
      }, key);
      return route.fulfill({ status: 202, json: { batchId: 610, jobs: [{ jobId: 611, channelKey: news }] } });
    }
    if (url.pathname.endsWith('/batches/610')) {
      received.push(url.searchParams.get('received'));
      return route.fulfill({ json: { batchId: 610, status: 'succeeded',
        jobs: [{ jobId: 611, channelKey: news, status: 'succeeded', result: generated() }] } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
  await page.goto(base);
  await page.locator('#news-source-material').fill('活动甲的时间和地点已核实。');
  await button('生成初稿').click();
  await page.waitForFunction(() => !!window.releaseAck);
  await title.filter({ hasText: '模型新闻稿' }).waitFor();
  await page.reload();
  await title.fill('编辑核实的标题');
  await button('补充材料 / 重新生成').click();
  const replay = page.waitForResponse(res => res.url().includes('/batches/610') && !res.url().includes('verifySources'));
  await button('保留手稿，另生成一版').click();
  await replay;
  await page.waitForFunction(() => !!window.releaseAck);
  assert.equal(requests.length, 2);
  assert.equal(requests[1], requests[0]);
  assert.equal(received.at(-1), '611', '重放沿用已交付的任务，不能再次采用原结果');
  await button('离开写稿').click();
  const draft = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  assert.deepEqual(draft.processedJobIds, [611]);
  assert.equal(draft.generationBase[news].keepOriginal, true);
  assert.equal(draft.channelContent[news].title, '编辑核实的标题');
  await button('打开新闻稿').click();
  await title.filter({ hasText: '编辑核实的标题' }).waitFor();
  assert.equal(await page.evaluate(() => window.releaseAck()), true);
  await button('补充材料 / 重新生成').click();
  await button('保留手稿，另生成一版').waitFor();
  assert.equal(await button('清空草稿').isEnabled(), true, '确认期间重开不应卡在正在提交');
  assert.equal(await button('采用生成结果').count(), 0, '已交付的结果也不重复提示采用');

  // Older drafts can have the edited source job without either tracking field.
  await button('离开写稿').click();
  await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    delete draft.generationBase;
    delete draft.processedJobIds;
    localStorage.setItem(key, JSON.stringify(draft));
  }, key);
  await button('打开新闻稿').click();
  await button('采用生成结果').waitFor();
  await title.filter({ hasText: '编辑核实的标题' }).waitFor();
}

async function verifyRevokedSource(page, base, sourceKind) {
  const key = legacyKey + ':' + news;
  const url = 'https://example.test/events/reused';
  const fromArticle = sourceKind === 'activity';
  const text = '编辑采访补记。';
  const sources = [24, 25].map(assetId => ({ eventId: assetId + 10, assetId, title: '会议报道', url }));
  const draft = {
    formValues: { sourceMaterial: text + '\n' + url, activitySources: sources },
    activeChannelKey: news, selectedChannels: [news],
    channelContent: { [news]: { title: '编辑的稿件', markdownText: '# 编辑的稿件\n\n正文保留。', manual: true } },
    batchId: 910, batchStatus: 'succeeded', processedJobIds: [911],
    channelJobs: { [news]: { jobId: 911, status: 'succeeded' } },
    pendingResults: { [news]: { jobId: 911, result: generated(), cleaned: '已退回的内容', title: '旧稿' } },
  };
  await page.addInitScript(({ key, draft }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(draft));
  }, { key, draft });
  const submitted = [], calls = [];
  const gate = deferred();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname === '/api/ai/news/batches/910') {
      calls.push([u.searchParams.get('verifySources'), u.searchParams.get('received')]);
      await gate.wait;
      return route.fulfill({ json: { batchId: 910, status: 'succeeded', jobs: [{
        jobId: 911, status: 'succeeded', channelKey: news, result: null, sourceKind, errorCode: 'ACTIVITY_SOURCE_UNAVAILABLE',
      }] } });
    }
    if (u.pathname === '/api/ai/news/generate/batch') {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { batchId: 912, jobs: [{ jobId: 913, channelKey: news }] } });
    }
    if (u.pathname === '/api/ai/news/batches/912') return route.fulfill({ json: { batchId: 912, status: 'succeeded',
      jobs: [{ jobId: 913, status: 'succeeded', channelKey: news, result: generated() }] } });
    if (u.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const loading = page.waitForRequest(req => req.url().includes('/batches/910'));
  await page.goto(base);
  await loading;
  assert.equal(await button('采用生成结果').count(), 0, '重新核验前不应显示上次尚未采用的稿件');
  assert.equal(await button('查看生成稿').count(), 0);
  gate.release();
  await button('检查材料').click();
  assert.deepEqual(calls, [['1', '911']]);
  const warning = page.getByRole('region', { name: '活动报道可用性' });
  await warning.waitFor();
  assert.match(await warning.getByRole('alert').innerText(), fromArticle ? /部分报道已更新或无法取用，原稿已保留/ : /图库材料/);
  if (fromArticle) {
    assert.deepEqual(await warning.getByRole('listitem').allTextContents(), ['会议报道 · 24 · ' + url, '会议报道 · 25 · ' + url]);
  }
  assert.equal(await button('采用生成结果').count(), 0);
  assert.equal(await button('查看生成稿').count(), 0);
  assert.equal(await button('重试').count(), 0);
  assert.equal(await page.getByRole('textbox', { name: '正文段落 1' }).innerText(), '正文保留。');
  await page.waitForFunction(key => !JSON.parse(localStorage.getItem(key)).pendingResults?.press_release, key);
  if (!fromArticle) {
    await button('重新选图').waitFor();
    assert.equal(await button('重新选取报道').count(), 0);
    return;
  }
  const input = page.locator('#news-source-material');
  await page.locator('.news-material-sources summary').click();
  await button('移除引用 24').click();
  await page.getByText(/其他报道仍引用此链接/).waitFor();
  await button('确认移除').click();
  assert.equal(await input.inputValue(), text + '\n' + url);
  await input.fill(text);
  await button('移除引用 25').waitFor();
  await input.fill(text + '\n' + url);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).formValues?.activitySources?.length === 1, key);
  assert.equal((await saved()).formValues.activitySources[0].assetId, 25);
  await page.reload();
  await button('检查材料').click();
  await page.locator('.news-material-sources summary').click();
  await button('移除引用 25').click();
  await button('确认移除').click();
  assert.equal(await input.inputValue(), text);
  await warning.waitFor({ state: 'detached' });
  await button('保留手稿，另生成一版').click();
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).batchStatus === 'succeeded' &&
    JSON.parse(localStorage.getItem(key)).batchId === 912, key);
  await button('查看生成稿').waitFor();
  assert.equal((await saved()).channelContent[news].title, '编辑的稿件');
  assert.equal((await saved()).pendingResults[news].keepOriginal, true);
  await button('保留我的修改').click();
  await button('查看生成稿').waitFor({ state: 'detached' });
  assert.equal((await saved()).channelContent[news].title, '编辑的稿件');
  assert.deepEqual(errors, []);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].form.sourceMaterial, text);
  assert.equal(submitted[0].form.activitySources, undefined);
  assert.equal((await saved()).formValues.activitySources, undefined);
}

async function verifyLateReceipt(page, base) {
  const key = legacyKey + ':' + news;
  const seed = {
    formValues: { sourceMaterial: '会议材料' },
    activeChannelKey: news, selectedChannels: [news],
    channelContent: { [news]: { title: '会议稿', markdownText: '# 会议稿\n\n原正文。' } },
  };
  await page.addInitScript(({ key, seed }) => localStorage.setItem(key, JSON.stringify(seed)), { key, seed });
  const submit = deferred(), calls = [];
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname.endsWith('/generate/batch')) {
      await submit.wait;
      return route.fulfill({ status: 202, json: { batchId: 915, jobs: [{ jobId: 916, channelKey: news }] } });
    }
    if (u.pathname.includes('/batches/')) {
      calls.push(u.pathname);
      const id = Number(u.pathname.split('/').pop());
      return route.fulfill({ json: { batchId: id, status: 'failed', jobs: [{ jobId: id + 1, channelKey: news, status: 'failed', error: '另一页的任务' }] } });
    }
    if (u.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  await page.goto(base);
  await click('补充材料 / 重新生成');
  const post = page.waitForRequest(req => req.url().endsWith('/generate/batch'));
  await click('重新生成');
  await post;
  await click('打开工作简报');
  await page.getByRole('button', { name: '打开新闻稿', exact: true }).waitFor();
  await page.evaluate(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...draft, batchId: 917, batchStatus: 'failed',
      channelJobs: { press_release: { jobId: 918, status: 'failed', error: '另一页的任务' } } }));
  }, key);
  const revalidated = page.waitForResponse(res => res.url().includes('/batches/917'));
  await click('打开新闻稿');
  await revalidated;
  await page.getByRole('textbox', { name: '稿件标题', exact: true }).filter({ hasText: '会议稿' }).waitFor();
  const verified = page.waitForResponse(res => res.url().endsWith('/generate/batch'));
  submit.release();
  await verified;
  await page.getByText('本稿已切换生成任务，保留了当前任务').first().waitFor();
  assert.deepEqual(calls, ['/api/ai/news/batches/917']);
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).batchId, key), 917);
}

async function verifyClearedReceipt(context, base) {
  const key = legacyKey + ':' + news;
  const submit = deferred(), polls = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.endsWith('/generate/batch')) {
      const { channels } = route.request().postDataJSON();
      assert.deepEqual(channels, [news, 'weibo']);
      await submit.wait;
      return route.fulfill({ status: 202, json: { batchId: 920,
        jobs: channels.map((channelKey, index) => ({ channelKey, jobId: 921 + index })) } });
    }
    if (url.pathname.includes('/batches/')) polls.push(url.pathname);
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const a = await context.newPage(), b = await context.newPage();
  const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
  await a.goto(base);
  await a.locator('#news-source-material').fill('活动甲的材料');
  for (const selector of ['.news-more-options', '.news-writing-settings', '.news-additional-channels'])
    await a.locator(selector + ' > summary').click();
  await a.getByRole('checkbox', { name: '微博', exact: true }).check();
  const posted = a.waitForRequest(req => req.url().endsWith('/generate/batch'));
  await click(a, '生成初稿');
  await posted;
  await click(a, '离开写稿');
  await b.goto(base);
  const material = b.locator('#news-source-material');
  assert.equal(await material.inputValue(), '活动甲的材料');
  await click(b, '清空草稿');
  await click(b.getByRole('dialog'), '清空草稿');
  await b.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await material.inputValue(), '');
  await material.fill('活动乙的材料');
  await click(b, '离开写稿');
  const before = await b.evaluate(key => localStorage.getItem(key), key);
  const response = waitForPost(a, '/api/ai/news/generate/batch');
  submit.release();
  await (await response).finished();
  await click(a, '打开新闻稿');
  await a.getByRole('button', { name: '生成初稿', exact: true }).waitFor();
  assert.equal(await a.locator('#news-source-material').inputValue(), '活动乙的材料');
  assert.equal(await a.evaluate(key => localStorage.getItem(key), key), before);
  assert.deepEqual(polls, [], '清空后不得接回上一活动的新闻稿和微博');
}

async function verifyRetryRecovery(page, base) {
  const key = legacyKey + ':' + news;
  const draft = {
    formValues: { sourceMaterial: '经采访核实的材料' }, activeChannelKey: news, selectedChannels: [news],
    channelContent: { [news]: { title: '已核实的标题', markdownText: '# 已核实的标题\n\n编辑追加的说明。', manual: true } },
    batchId: 903, batchStatus: 'failed',
    channelJobs: { [news]: { jobId: 904, status: 'failed', error: '生成中断' } },
  };
  await page.addInitScript(({ key, draft }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(draft));
  }, { key, draft });
  const receipts = [], versions = [];
  let verify = 0;
  let outcomeUnknown = false;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/jobs/904/retry') {
      versions.push(route.request().postDataJSON().expectedRetryCount);
      receipts.push(route.request().postDataJSON().clientRequestId);
      if (receipts.length === 1) return route.fulfill({ status: 502, json: { message: '写稿回执中断' } });
      if (receipts.length === 2) return route.fulfill({ json: { jobId: 904, status: 'pending' } });
      outcomeUnknown = true;
      return route.fulfill({ status: 409, json: { code: 4091, message: 'job status changed' } });
    }
    if (url.pathname === '/api/ai/news/batches/903') {
      if (url.searchParams.get('verifySources') === '1') verify++;
      return route.fulfill({ json: { batchId: 903, status: 'failed', jobs: [{
        jobId: 904, status: 'failed', channelKey: news, result: null, retryCount: outcomeUnknown ? 2 : Math.min(1, receipts.length),
        ...(outcomeUnknown
          ? { error: '上次模型调用结果未确认，请核对用量', errorCode: 'MODEL_OUTCOME_UNKNOWN', retryable: false }
          : { error: receipts.length >= 2 ? '第二次生成中断' : '生成中断' }),
      }] } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const retry = page.getByRole('button', { name: '重试', exact: true });
  const alert = text => page.getByRole('alert').filter({ hasText: text }).waitFor();
  await page.goto(base);
  await retry.click();
  await page.getByText(/重试失败.*写稿回执中断/).first().waitFor();
  await page.reload();
  await retry.click();
  await alert('第二次生成中断');
  assert.match(receipts[0], /^[a-zA-Z0-9_-]{8,100}$/);
  assert.equal(receipts[0], receipts[1], '刷新后找回已提交的重试，不再扣费');

  await clickWithNewUsageConfirmation(page, retry, false);
  assert.equal(receipts.length, 2, '取消另计用量后不发重试请求');
  const [conflict] = await Promise.all([
    waitForPost(page, '/api/ai/news/jobs/904/retry'),
    clickWithNewUsageConfirmation(page, retry),
  ]);
  assert.equal(conflict.status(), 409);
  await alert('请核对用量');
  assert.equal(receipts.length, 3);
  assert.notEqual(receipts[2], receipts[1], '回执确认后显式重试重新编号');
  assert.equal(verify, 3, '两次重开与一次冲突均核验最新任务');
  assert.deepEqual(versions, [0, 0, 1], '回执丢失后沿用原始版本，新的重试使用最新失败版本');
  assert.equal(await retry.count(), 0);
  assert.equal(await page.getByRole('textbox', { name: '正文段落 1' }).innerText(), '编辑追加的说明。');
  await page.getByRole('button', { name: '补充材料 / 重新生成', exact: true }).click();
  assert.equal(await retry.count(), 0);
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
    for (const kind of ['activity', 'gallery', 'late']) {
      const view = await browser.newPage({ viewport: { width: kind === 'activity' ? 390 : 1440, height: 920 } });
      view.setDefaultTimeout(5500);
      if (kind === 'late') await verifyLateReceipt(view, `http://127.0.0.1:${server.address().port}`);
      else await verifyRevokedSource(view, `http://127.0.0.1:${server.address().port}`, kind);
      await view.close();
    }
    const activityPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    activityPage.setDefaultTimeout(7000);
    await verifyActivityAndReview(activityPage, `http://127.0.0.1:${server.address().port}`);
    const retryPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    retryPage.setDefaultTimeout(7500);
    await verifyRetryRecovery(retryPage, `http://127.0.0.1:${server.address().port}`);
    const partialPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    partialPage.setDefaultTimeout(7000);
    await verifyPartialBatch(partialPage, `http://127.0.0.1:${server.address().port}`);
    const settings = await browser.newPage({ viewport: { width: 360, height: 800 } });
    settings.setDefaultTimeout(5000);
    await verifyChannelSettings(settings, `http://127.0.0.1:${server.address().port}`);
    const photos = await browser.newPage({ viewport: { width: 390, height: 844 } });
    photos.setDefaultTimeout(7500);
    await verifyPhotoOnly(photos, `http://127.0.0.1:${server.address().port}`);
    const recover = await browser.newContext();
    const recoveryPage = await recover.newPage();
    recoveryPage.setDefaultTimeout(7000);
    await verifyReceiptRecovery(recoveryPage, `http://127.0.0.1:${server.address().port}`);
    const interrupted = await browser.newPage();
    interrupted.setDefaultTimeout(7000);
    await verifyInterruptedAcknowledgement(interrupted, `http://127.0.0.1:${server.address().port}`);
    await interrupted.close();
    const cleared = await browser.newContext();
    cleared.setDefaultTimeout(7000);
    await verifyClearedReceipt(cleared, `http://127.0.0.1:${server.address().port}`);
    await cleared.close();
    for (const decision of ['采用生成结果', '保留我的修改', '放弃待选稿']) {
      const pending = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      pending.setDefaultTimeout(7000);
      await verifyPendingBatch(pending, `http://127.0.0.1:${server.address().port}`, decision);
      await pending.close();
    }
    const scopePage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    scopePage.setDefaultTimeout(7000);
    await verifySecondaryDraftScope(scopePage, `http://127.0.0.1:${server.address().port}`);
    await scopePage.close();
    console.log('通过：回执丢失与重连、稿件切换与重试、草稿冲突、活动资料与核对、矩阵部分成功后的结果切换');
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(dist, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });

async function verifyPendingBatch(page, base, decision) {
  const missing = decision === '放弃待选稿';
  const key = legacyKey + ':' + news;
  const channels = [news, brief, 'weibo'];
  const jobs = channels.map((channelKey, i) => ({ channelKey, jobId: 941 + i, status: 'succeeded' }));
  const candidate = generated(brief);
  const seed = {
    batchId: 940, batchStatus: 'succeeded', activeChannelKey: missing ? brief : news, selectedChannels: channels,
    formValues: { sourceMaterial: '校园开放日接待情况及志愿服务记录。' },
    channelJobs: Object.fromEntries(jobs.map(job => [job.channelKey, job])),
    processedJobIds: jobs.map(job => job.jobId),
    channelContent: {
      [news]: { title: '新闻定稿', markdownText: '# 新闻定稿\n\n开放日新闻正文。', sourceJobId: 941, references: [] },
      [brief]: { title: '手改简报', markdownText: '# 手改简报\n\n已核实的接待数据。', manual: true },
      weibo: { title: '微博定稿', markdownText: '志愿者服务快讯。', sourceJobId: 943, references: [] },
    },
    pendingResults: { [brief]: { jobId: 942, result: candidate, cleaned: candidate.markdown,
      title: candidate.title, keepOriginal: true } },
  };
  await page.addInitScript(({ key, seed }) => {
    // A reload must read the editor's saved draft, even if a regression removed it.
    if (sessionStorage.getItem('pending-seeded')) return;
    localStorage.setItem(key, JSON.stringify(seed));
    sessionStorage.setItem('pending-seeded', '1');
  }, { key, seed });
  const posts = [], checks = [];
  const submit = '/api/ai/news/generate/batch';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/batches/940') {
      checks.push(url.searchParams.get('verifySources'));
      if (missing) return route.fulfill({ status: 404, json: { message: '原批次已删除' } });
      return route.fulfill({ json: { batchId: 940, status: 'succeeded', jobs } });
    }
    if (url.pathname === submit) {
      posts.push(route.request().postDataJSON().channels);
      return route.fulfill({ status: 202, json: { batchId: 950, jobs: [{ channelKey: news, jobId: 951 }] } });
    }
    if (url.pathname === '/api/ai/news/batches/950') return route.fulfill({ json: {
      batchId: 950, status: 'succeeded', jobs: [{ channelKey: news, jobId: 951, status: 'succeeded', result: generated() }],
    } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const tabs = page.getByRole('group', { name: '稿件渠道', exact: true });
  const review = button('先处理「工作简报」待选稿');
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const showMaterial = async () => {
    if (await button('补充材料 / 重新生成').isVisible()) await button('补充材料 / 重新生成').click();
  };
  const verified = () => page.waitForResponse(res => new URL(res.url()).pathname === '/api/ai/news/batches/940');
  await Promise.all([verified(), page.goto(base)]);
  await tabs.getByRole('button', { name: /工作简报.*待采用/ }).waitFor();
  if (!missing) {
    await tabs.getByRole('button', { name: '微博', exact: true }).click();
    await button('打开工作简报').click();
    await page.getByRole('textbox', { name: '简报标题', exact: true }).waitFor();
    await button('打开新闻稿').click();
    await tabs.getByRole('button', { name: '微博', pressed: true }).waitFor();
    await page.reload();
    await tabs.getByRole('button', { name: '微博', pressed: true }).waitFor();
    await button('清空草稿').click();
    const clear = page.getByRole('dialog', { name: '清空这组稿件？' });
    const text = await clear.innerText();
    for (const name of ['新闻稿', '工作简报', '微博', '待采用的生成稿']) assert.ok(text.includes(name), text);
    await clear.getByRole('button', { name: '取消', exact: true }).click();
  }
  await showMaterial();
  await review.waitFor();
  assert.equal(await page.getByRole('button', { name: /^(只生成|重新生成所选)/ }).count(), 0);
  if (missing) {
    await button('放弃待选稿').waitFor();
    assert.ok(await review.isDisabled());
    assert.equal(await button('采用生成结果').count(), 0);
    const [retry] = await Promise.all([verified(), button('重新连接').click()]);
    assert.equal(retry.status(), 404);
    await button('放弃待选稿').click();
    await button('确认放弃').waitFor();
    assert.match(await page.getByRole('dialog').innerText(), /工作简报/);
  } else {
    await review.click();
    await tabs.getByRole('button', { name: /工作简报/, pressed: true }).waitFor();
    await button('查看生成稿').waitFor();
    assert.equal(await page.getByRole('textbox', { name: '正文段落 1' }).innerText(), '已核实的接待数据。');
  }
  assert.ok(checks.length >= 2 && checks.every(value => value === '1'), JSON.stringify(checks));
  assert.deepEqual(posts, [], '处理待选稿前不可发起新批次');
  assert.deepEqual((await saved()).pendingResults, seed.pendingResults);
  await button(missing ? '确认放弃' : decision).click();
  await page.waitForFunction(key => {
    const draft = JSON.parse(localStorage.getItem(key));
    return draft?.channelContent && !Object.keys(draft.pendingResults || {}).length;
  }, key);
  const draft = await saved();
  if (missing) assert.ok(!draft.batchId, '放弃后不再跟踪无法核验的旧批次');
  assert.equal(draft.formValues.sourceMaterial, seed.formValues.sourceMaterial);
  for (const channel of [news, 'weibo', brief]) {
    const expected = channel === brief && decision === '采用生成结果' ? candidate.markdown : seed.channelContent[channel].markdownText;
    assert.equal(draft.channelContent[channel].markdownText, expected);
  }
  assert.deepEqual(posts, [], '采用、保留或放弃均不能自动提交');
  await tabs.getByRole('button', { name: '新闻稿', exact: true }).click();
  await showMaterial();
  await Promise.all([waitForPost(page, submit), button('只生成新闻稿').click()]);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.batchId === 950, key);
  assert.deepEqual(posts, [[news]]);
}

async function verifySecondaryDraftScope(page, base) {
  const key = legacyKey + ':' + news;
  const seed = {
    activeChannelKey: brief, selectedChannels: [news, brief, 'weibo'],
    formValues: { sourceMaterial: '学院开放日的采访记录。', targetWords: '500-800' },
    channelSettings: { [brief]: { targetWords: '300-500', targetWordsEdited: true } },
    channelContent: {
      [news]: { title: '原新闻稿', markdownText: '# 原新闻稿\n\n开放日新闻。' },
      [brief]: { title: '核定简报', markdownText: '# 核定简报\n\n接待人数已核实。', manual: true },
    },
  };
  await page.addInitScript(({ key, seed }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key, seed });
  const posts = [], firstResult = deferred();
  const submit = '/api/ai/news/generate/batch';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/ai/news/capabilities') return route.fulfill({ json: {
      channels: [{ key: news }, { key: brief }], generationAvailable: true,
    } });
    if (url.pathname === submit) {
      const payload = route.request().postDataJSON();
      posts.push(payload);
      const batchId = 960 + posts.length;
      return route.fulfill({ status: 202, json: { batchId,
        jobs: [{ channelKey: payload.channels[0], jobId: batchId + 10 }] } });
    }
    const batchId = Number(url.pathname.match(/^\/api\/ai\/news\/batches\/(961|962)$/)?.[1]);
    if (batchId) {
      if (batchId === 961) await firstResult.wait;
      const channelKey = posts[batchId - 961].channels[0];
      return route.fulfill({ json: { batchId, status: 'succeeded', jobs: [
        { channelKey, jobId: batchId + 10, status: 'succeeded', result: generated(channelKey) },
      ] } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const primary = platform => page.getByRole('button', {
    name: new RegExp('^(仅|只)生成' + platform + '$'),
  }).and(page.locator('.news-generate-button'));
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  await page.goto(base);
  await button('补充材料 / 重新生成').click();
  await page.getByText(/微博未启用/).first().waitFor();
  assert.ok(await button('重新生成所选 3 份').isDisabled());
  await button('只出主稿').click();
  await primary('新闻稿').waitFor();
  await page.getByRole('group', { name: '稿件渠道' }).getByRole('button', { name: '工作简报', pressed: true }).waitFor();
  assert.ok(await primary('新闻稿').isEnabled());
  assert.deepEqual(posts, [], '恢复只出主稿仅调整目标');
  try {
    await Promise.all([waitForPost(page, submit), primary('新闻稿').click()]);
    await button('后台生成中').waitFor();
    assert.ok(await button('后台生成中').isDisabled());
    assert.deepEqual(posts.map(p => p.channels), [[news]]);
    assert.deepEqual(Object.keys(posts[0].channelSettings), [news]);
  } finally {
    firstResult.release();
  }
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.channelContent?.press_release?.sourceJobId === 971, key);
  const updated = await saved();
  assert.equal(updated.activeChannelKey, brief);
  assert.deepEqual(updated.selectedChannels, [news]);
  assert.equal(updated.channelContent[brief].markdownText, seed.channelContent[brief].markdownText);
  assert.ok(await primary('新闻稿').isEnabled());

  await button('将工作简报加入本次出稿').click();
  await primary('工作简报').waitFor();
  assert.ok(await button('重新生成所选 2 份').isEnabled());
  assert.equal(posts.length, 1, '加入副稿不能直接启动生成');
  await button('只出主稿').click();
  await primary('新闻稿').waitFor();
  await page.getByText('同时生成其他平台', { exact: true }).click();
  const checkbox = page.getByRole('checkbox', { name: '工作简报', exact: true });
  assert.equal(await checkbox.isChecked(), false);
  assert.ok(await page.getByRole('checkbox', { name: /微博.*未启用/ }).isDisabled());
  await checkbox.check();
  await page.getByText(/本次出稿.*新闻稿.*工作简报.*2 份/).waitFor();
  assert.ok(await button('重新生成所选 2 份').isEnabled());
  await clickWithNewUsageConfirmation(page, primary('工作简报'));
  await button('查看生成稿').waitFor();
  assert.deepEqual(posts.map(p => p.channels), [[news], [brief]]);
  assert.deepEqual(Object.keys(posts[1].channelSettings), [brief]);
  assert.equal(posts[1].channelSettings[brief].targetWords, '300-500');
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pendingResults?.report_brief?.jobId === 972, key);
  const finalDraft = await saved();
  assert.equal(finalDraft.channelContent[brief].markdownText, seed.channelContent[brief].markdownText);
  assert.equal(finalDraft.channelContent[news].markdownText, updated.channelContent[news].markdownText);
}
