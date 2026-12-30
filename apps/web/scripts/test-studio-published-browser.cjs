// node apps/web/scripts/test-studio-published-browser.cjs [dist] [scenario ...]
const assert = require('node:assert/strict');
const { runCases } = require('./test-studio-entry-budget.cjs');

const endpoint = '/api/ai/news/publications';
const item = {
  id: 37, platform: 'wechat_article', title: '校园开放日：实验室里的第一堂课',
  url: 'https://example.invalid/articles/37', publishedOn: '2026-05-18', canRemove: false,
  excerpt: '上午九点，第一组同学走进实验室。',
};
const detail = endpoint + '/' + item.id;
const body = item.excerpt + '\n\n志愿者带着大家拆开旧相机，观察镜头怎样对焦。';
const material = '本次采访：新增了暗房体验环节。';
const style = '从一个具体的现场细节写起。';
const note = '周末来暗房，亲手冲洗一张照片。';
const pendingTopic = '暗房体验';
const order = [29, 13];
const button = (p, name) => p.getByRole('button', { name, exact: true });
const field = (p, name) => p.getByRole('textbox', { name, exact: true });

function draft(channel) {
  // Keep the publication order even when the original pictures are unavailable.
  const content = channel === 'xiaohongshu' ? { [channel]: {
    manual: true, title: '暗房体验招募', markdownText: '周末来暗房。',
    extra: { plainBody: true, hashtags: ['校园开放日'], deliveryPhotoIds: order },
  } } : {};
  return { activeChannelKey: channel, selectedChannels: [channel], channelContent: content,
    formValues: { sourceMaterial: material }, referenceArticle: style };
}

async function fits(control) {
  assert.ok(await control.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.left >= -1 && box.right <= innerWidth + 1 &&
      document.documentElement.scrollWidth <= innerWidth + 1;
  }), '手机宽度下控件和页面不应横向溢出');
}

async function intactNote(p, key) {
  assert.equal(await field(p, '笔记正文').inputValue(), note);
  assert.equal(await field(p, '添加话题').inputValue(), pendingTopic);
  await button(p, '移除话题 校园开放日').waitFor();
  const saved = await p.evaluate(k => JSON.parse(localStorage.getItem(k)).channelContent.xiaohongshu, key);
  assert.equal(saved.markdownText, note);
  assert.deepEqual(saved.extra.hashtags, ['校园开放日']);
  assert.deepEqual(saved.extra.deliveryPhotoIds, order);
}

const cases = [];
for (const [name, route, channel, status] of [
  ['publishedNews', 'news', 'press_release'],
  ['publishedPhone', 'xiaohongshu', 'xiaohongshu'],
  ['publishedStyle', 'brief', 'report_brief'],
  ['publishedDeleted', 'weibo', 'weibo', 404],
  ['publishedForbidden', 'weibo', 'weibo', 403],
  ['publishedChanged', 'weibo', 'weibo', 200],
]) {
  const key = 'mamage.aiNewsWriter.draft.v2:7:11:' + channel;
  const phone = route === 'xiaohongshu', styleOnly = route === 'brief';
  cases.push({ name, route, seed: { [key]: draft(channel) }, async run(p, check) {
    const origin = new URL(p.url()).origin;
    const calls = [];
    let confirming = false;
    await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), intercepted => {
      const req = intercepted.request(), path = new URL(req.url()).pathname;
      calls.push([req.method(), path, req.headers()['x-mamage-unit-id']]);
      if (req.method() !== 'GET') return intercepted.abort();
      if (path === endpoint) return intercepted.fulfill({ json: { items: [item], hasMore: false } });
      if (path !== detail) return intercepted.abort();
      if (confirming && status === 200) return intercepted.fulfill({ json: { ...item, body: body + '修订版' } });
      if (confirming && status) return intercepted.fulfill({ status, json: status === 403
        ? { error: 'forbidden' } : { message: '已发稿已删除' } });
      return intercepted.fulfill({ json: { ...item, body } });
    });
    const expectReads = (...paths) => assert.deepEqual(calls, paths.map(path => ['GET', path, '11']));
    const source = p.locator('#news-source-material'), reference = p.locator('#news-style-reference');
    const credit = p.locator('.news-writer').getByText(item.title).and(p.locator(':not(textarea)')).first();
    const unchanged = async () => {
      assert.equal(await source.inputValue(), material);
      assert.equal(await reference.inputValue(), style);
    };

    if (phone) await p.setViewportSize({ width: 375, height: 812 });
    const open = p.locator('.news-page-header button[aria-label="参考已发稿"]');
    await open.waitFor();
    await check('entry', 'materials', 'writer', { idle: phone, restart: true });
    if (phone) {
      await fits(open);
      await field(p, '笔记正文').fill(note);
      await field(p, '添加话题').fill(pendingTopic);
    }
    expectReads();
    await open.click();
    const choice = p.getByRole('button', { name: new RegExp(item.title) });
    await choice.waitFor();
    expectReads(endpoint);
    if (phone) await fits(choice);
    await choice.click();
    const preview = p.getByRole('dialog');
    await preview.getByText(body.split('\n\n')[1], { exact: true }).waitFor();
    assert.equal(await button(preview, '移出已发稿库').count(), 0, '不能移出其他编辑收录的稿件');
    const apply = button(p, styleOnly ? '只借写法' : '加入写作材料');
    await apply.waitFor();
    await unchanged();
    expectReads(endpoint, detail);
    if (phone) await fits(apply);

    // The shared budget checker treats every non-2xx as an error. Check the
    // preview first, then observe the expected rejection on confirmation.
    if (status) await check('preview', 'materials', 'writer');
    confirming = true;
    const [response] = await Promise.all([p.waitForResponse(origin + detail), apply.click()]);
    assert.equal(response.status(), status || 200);
    await response.finished();
    if (status) {
      await preview.getByRole('alert').waitFor();
      if (status === 403) assert.match(await preview.getByRole('alert').innerText(), /无权读取/);
      if (status === 200) assert.match(await preview.getByRole('alert').innerText(), /原文有变化/);
      await unchanged();
      expectReads(endpoint, detail, detail);
      return;
    }

    const target = styleOnly ? reference : source;
    await p.waitForFunction(([id, text]) => document.getElementById(id)?.value.includes(text),
      [styleOnly ? 'news-style-reference' : 'news-source-material', body]);
    const value = await target.inputValue();
    assert.ok(value.startsWith(styleOnly ? style : material), '保留已有内容并在末尾追加全文');
    assert.equal(value.split(body).length, 2, '只追加一次全文');
    assert.ok(!value.includes(item.url), '原文链接不进入写作文本');
    if (styleOnly) {
      assert.equal(await source.inputValue(), material);
    } else {
      assert.equal(await reference.inputValue(), style);
      await source.waitFor();
      await credit.waitFor();
      if (phone) await fits(source);
    }
    await check('applied', 'materials', 'writer', { restart: true });
    expectReads(endpoint, detail, detail);

    if (!phone) return;
    await p.waitForFunction(([k, expected]) =>
      JSON.parse(localStorage.getItem(k))?.formValues?.sourceMaterial === expected, [key, value]);
    await intactNote(p, key);
    await p.reload();
    await open.waitFor();
    await intactNote(p, key);
    if (!await source.isVisible()) await button(p, '补充材料 / 重新生成').click();
    assert.equal(await source.inputValue(), value);
    await credit.waitFor();
    await check('reload', 'materials', 'writer');
    expectReads(endpoint, detail, detail);
  } });
}

const retryKey = 'mamage.aiNewsWriter.draft.v2:7:11:weibo';
const original = { sourceJobId: 40, markdownText: '第一版开放日预告。', references: [], extra: { plainBody: true } };
cases.push({ name: 'publishedRetry', route: 'weibo',
  seed: { [retryKey]: { ...draft('weibo'), channelContent: { weibo: original } } },
  async run(p, check) {
    const editor = field(p, '微博正文');
    assert.equal(await editor.inputValue(), original.markdownText);
    await button(p, '补充材料 / 重新生成').click();
    await p.getByText(/暂未配置 AI 写作/).waitFor();
    await check('entry', 'materials', 'writer', { restart: true });
    const origin = new URL(p.url()).origin, submissions = [], retries = [];
    const job = { channelKey: 'weibo', jobId: 42 };
    const result = { markdown: '用原材料重试的版本。', references: [] };
    await p.route(url => url.origin === origin && url.pathname.startsWith('/api/ai/news/'), route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      const send = json => route.fulfill({ json });
      if (path.endsWith('/capabilities')) return send({ generationAvailable: true, channels: [{ key: 'weibo' }] });
      if (path === endpoint) return send({ items: [item], hasMore: false });
      if (path === detail) return send({ ...item, body });
      if (path.endsWith('/generate/batch')) {
        submissions.push(req.postDataJSON());
        return send({ batchId: 41, jobs: [job] });
      }
      if (path.endsWith('/jobs/42/retry')) {
        retries.push(req.postDataJSON());
        return send({ jobId: 42, status: 'pending', retryCount: 1 });
      }
      if (path.endsWith('/batches/41')) {
        const status = retries.length ? 'succeeded' : 'failed';
        return send({ batchId: 41, status, jobs: [{ ...job, status, retryCount: retries.length,
          ...(retries.length ? { result } : { error: '写稿中断' }) }] });
      }
      return route.fallback();
    });
    await button(p, '重试').click(); // Refresh the offline fixture's generation capability.
    await button(p, '重新生成').click();
    await p.getByText('写稿中断', { exact: true }).waitFor();
    await p.locator('.news-page-header button[aria-label="参考已发稿"]').click();
    await p.getByRole('button', { name: new RegExp(item.title) }).click();
    await button(p, '加入写作材料').click();
    await button(p, '保留手稿，另生成一版').waitFor();
    const retry = async accept => {
      const prompt = p.waitForEvent('dialog').then(async dialog => {
        const message = dialog.message();
        await (accept ? dialog.accept() : dialog.dismiss());
        assert.match(message, /原任务.*材料和范文.*重新生成/);
      });
      await Promise.all([prompt, button(p, '重试').click()]);
    };
    await retry(false);
    assert.equal(retries.length, 0);
    await retry(true);
    await button(p, '查看生成稿').click();
    const dialog = p.getByRole('dialog', { name: '对照生成稿' });
    await dialog.getByText(original.markdownText, { exact: true }).waitFor();
    await dialog.getByText(result.markdown, { exact: true }).waitFor();
    assert.deepEqual(submissions.map(data => data.form.sourceMaterial), [material]);
    assert.equal(retries.length, 1);
    assert.deepEqual(Object.keys(retries[0]).sort(), ['clientRequestId', 'expectedRetryCount']);
    assert.equal(retries[0].expectedRetryCount, 0);
    await button(p, '关闭对照').click();
    await p.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pendingResults?.weibo?.keepOriginal, retryKey);
    await p.reload();
    await button(p, '保留我的修改').click();
    assert.equal(await editor.inputValue(), original.markdownText);
    assert.ok((await p.locator('#news-source-material').inputValue()).includes(body));
  },
});

const pasteKey = 'mamage.aiNewsWriter.draft.v2:7:11:press_release';

async function openEmptyLibrary(p) {
  const origin = new URL(p.url()).origin;
  await p.route(url => url.origin === origin && url.pathname === endpoint, route =>
    route.request().method() === 'GET' ? route.fulfill({ json: { items: [], hasMore: false } }) : route.abort());
  await button(p, '参考已发稿').click();
  const dialog = p.getByRole('dialog');
  await dialog.getByText('这里还没有收录的稿件').waitFor();
  return dialog;
}

cases.push({
  name: 'publishedLinkBack', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    let reads = 0;
    p.on('request', request => { if (new URL(request.url()).pathname === endpoint) reads++; });
    const dialog = await openEmptyLibrary(p);
    const query = dialog.getByRole('searchbox', { name: '搜索已发稿' });
    const paste = button(dialog, '粘贴原稿'), back = button(dialog, '返回');
    const text = dialog.getByLabel('已发正文'), url = dialog.getByLabel('原文链接');
    await query.fill(item.url);
    await query.press('Enter');
    await dialog.getByText('没有找到相符的已发稿').waitFor();
    await paste.click();
    assert.equal(await button(dialog, '按链接查已发稿').count(), 0, '不提示重复查询折叠栏中的原文链接');
    await text.fill(body);
    await button(dialog, '标题、链接、日期（选填）').click();
    assert.equal(await url.inputValue(), item.url);
    await dialog.getByLabel('原稿标题').fill(item.title);
    await back.click();
    await dialog.getByText('没有找到相符的已发稿').waitFor();
    await paste.click();
    assert.equal(await text.inputValue(), body);
    assert.equal(await dialog.getByLabel('原稿标题').inputValue(), item.title);
    assert.equal(await url.inputValue(), item.url);
    for (const other of [item.url + '8', '']) {
      await back.click();
      await dialog.getByText('没有找到相符的已发稿').waitFor();
      await query.fill(other);
      await paste.click();
      assert.equal(await text.inputValue(), '', '换链接或清空搜索不能复用上一份正文');
      await button(dialog, '标题、链接、日期（选填）').click();
      assert.equal(await url.inputValue(), other);
      if (other) {
        await text.fill('第二篇，尚未提交搜索');
        await back.click();
        assert.equal(await query.inputValue(), other);
        await paste.click();
        assert.equal(await text.inputValue(), '第二篇，尚未提交搜索');
      }
    }
    await check('linkBack', 'materials', 'writer');
    assert.equal(reads, 2, '只读取初始列表和提交过的一次链接搜索');
  },
});

cases.push({
  name: 'publishedLinkRevised', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    const dialog = await openEmptyLibrary(p);
    const query = dialog.getByRole('searchbox'), input = dialog.getByLabel('已发正文');
    const paste = async text => {
      await query.fill(text + ' ' + item.url);
      await button(dialog, '粘贴原稿').click();
    };
    await paste('上午集合');
    await input.fill('原稿手记');
    await button(dialog, '返回').click();
    await paste('改为下午集合');
    assert.equal(await input.inputValue(), '改为下午集合', '同一链接的新文案不能被旧手记替换');
    await button(dialog, '返回').click();
    await paste('上午集合');
    assert.equal(await input.inputValue(), '原稿手记', '回到原文案仍能找回手记');
    await check('revised', 'materials', 'writer');
  },
});

cases.push({
  name: 'publishedLinkAll', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    const origin = new URL(p.url()).origin, original = body.replace('\n\n', '\n');
    await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route =>
      route.fulfill({ json: new URL(route.request().url()).pathname === detail
        ? { ...item, body: original } : { items: [item], hasMore: false } }));
    const dialog = p.getByRole('dialog'), source = p.locator('#news-source-material');
    const take = async all => {
      await button(p, '参考已发稿').click();
      await button(dialog, '粘贴原稿').click();
      await dialog.getByLabel('已发正文').fill(item.url);
      await button(dialog, '按链接查已发稿').click();
      const boxes = dialog.getByRole('checkbox');
      await boxes.last().waitFor();
      if (all) for (const box of await boxes.all()) await box.check();
      await button(dialog, '加入写作材料').click();
    };
    await take(false);
    await dialog.waitFor({ state: 'hidden' });
    await check('full', 'materials', 'writer', { restart: true });
    await p.reload();
    await take(true);
    await dialog.getByRole('alert').filter({ hasText: /已有这段文字/ }).waitFor();
    assert.equal(await source.inputValue(), [material, item.title, original].join('\n\n'));
    await check('all', 'materials', 'writer');
  },
});

cases.push({
  name: 'publishedLinkLookup', route: 'weibo',
  seed: { [retryKey]: { ...draft('weibo'), channelContent: { weibo: original } } },
  async run(p, check) {
    await p.setViewportSize({ width: 320, height: 640 });
    const origin = new URL(p.url()).origin, reads = [];
    const url = 'https://xhslink.com/o/Abc';
    const shared = url + '?xsec_token=sample\n复制后打开【小红书】查看笔记！';
    const row = { ...item, platform: 'xiaohongshu', url };
    await p.route(u => u.origin === origin && u.pathname.startsWith(endpoint), route => {
      const req = route.request(), { pathname, searchParams } = new URL(req.url());
      const q = searchParams.get('q');
      reads.push([req.method(), pathname, q, req.headers()['x-mamage-unit-id']]);
      if (req.method() !== 'GET') return route.abort();
      if (pathname === endpoint) return route.fulfill({ json: {
        items: q === url ? [row] : [{ ...item, id: 38 }], hasMore: !q,
      } });
      if (pathname === detail) return route.fulfill({ json: { ...row, body } });
      return route.abort();
    });
    const dialog = p.getByRole('dialog'), editor = field(p, '微博正文');
    const source = p.locator('#news-source-material'), lookup = button(dialog, '按链接查已发稿');
    await button(p, '参考已发稿').click();
    await dialog.getByText(item.title).waitFor(); // A newer article has the same title, but a different link.
    await button(dialog, '粘贴原稿').click();
    const input = dialog.getByLabel('已发正文');
    await input.fill(shared);
    assert.equal(await lookup.count(), 1, '只粘贴分享链接时，应能直接取用库中已发版本');
    assert.equal(await button(dialog, '加入写作材料').count(), 0);
    assert.equal(await button(dialog, '选段').count(), 0);
    assert.ok(await button(dialog, '收录到工作空间').isDisabled());
    await fits(lookup);
    assert.deepEqual(reads, [['GET', endpoint, '', '11']], '粘贴不发起搜索');
    await lookup.click();
    const selected = body.split('\n\n')[1];
    await dialog.getByRole('checkbox', { name: selected }).check();
    assert.equal(await dialog.getByRole('link', { name: '查看原文' }).getAttribute('href'), url);
    assert.equal(await editor.inputValue(), original.markdownText);
    assert.equal(await source.inputValue(), material);
    await button(dialog, '加入写作材料').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await source.inputValue(), [material, item.title, selected].join('\n\n'));
    assert.equal(await editor.inputValue(), original.markdownText);
    assert.equal(await p.locator('#news-style-reference').inputValue(), style);
    const read = ['GET', detail, null, '11'];
    assert.deepEqual(reads, [['GET', endpoint, '', '11'], ['GET', endpoint, url, '11'], read, read]);
    await check('linkLookup', 'materials', 'writer');
  },
});

cases.push({
  name: 'publishedLinkMiss', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    const dialog = await openEmptyLibrary(p);
    await button(dialog, '粘贴原稿').click();
    const input = dialog.getByLabel('已发正文'), url = 'https://xhslink.com/o/Abc';
    await dialog.getByLabel('来源平台').selectOption('xiaohongshu_video');
    await input.fill(url + '?share_from=copy');
    await button(dialog, '按链接查已发稿').click();
    await dialog.getByRole('alert').filter({ hasText: /未找到/ }).waitFor();
    assert.equal(await input.inputValue(), '', '未收录时保留出处，正文留给编辑补充');
    assert.equal(await dialog.getByLabel('原文链接').inputValue(), url);
    assert.equal(await dialog.getByLabel('来源平台').inputValue(), 'xiaohongshu_video');
    await input.fill(item.url);
    await button(dialog, '按链接查已发稿').click();
    await dialog.getByRole('alert').filter({ hasText: /保留一个链接/ }).waitFor();
    assert.equal(await input.inputValue(), item.url);
    assert.equal(await dialog.getByLabel('原文链接').inputValue(), url);
    await input.fill(note);
    assert.equal(await dialog.getByRole('alert').count(), 0);
    await button(dialog, '加入写作材料').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await p.locator('#news-source-material').inputValue(), material + '\n\n' + note);
    const credits = p.getByRole('region', { name: '已发稿参考' });
    await credits.getByText('写作材料 · 小红书视频').click();
    assert.equal(await credits.getByRole('link', { name: '查看原文' }).getAttribute('href'), url);
    await check('linkMiss', 'materials', 'writer');
  },
});

cases.push({
  name: 'publishedLinkDenied', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    const origin = new URL(p.url()).origin, reads = [];
    let response = 'ambiguous';
    await p.route(u => u.origin === origin && u.pathname.startsWith(endpoint), route => {
      const req = route.request(), { pathname, searchParams } = new URL(req.url());
      const q = searchParams.get('q');
      reads.push([req.method(), pathname, q]);
      if (req.method() !== 'GET') return route.abort();
      if (pathname === endpoint) {
        const items = !q ? [] : response === 'ambiguous' ? [item, { ...item, id: 38 }] : [item];
        return route.fulfill({ json: { items, hasMore: false } });
      }
      if (pathname !== detail) return route.abort();
      if (response === 'changed') return route.fulfill({ json: { ...item, url: item.url + '8', body } });
      return route.fulfill({ status: 403, json: { message: '无权读取此稿件' } });
    });
    await button(p, '参考已发稿').click();
    const dialog = p.getByRole('dialog'), lookup = button(dialog, '按链接查已发稿');
    await dialog.getByText('这里还没有收录的稿件').waitFor();
    await button(dialog, '粘贴原稿').click();
    const input = dialog.getByLabel('已发正文');
    for (const text of [item.url + '?token=sample', note + '\n' + item.url, item.url + '\n' + item.url + '8']) {
      await input.fill(text);
      assert.equal(await lookup.count(), 0, '不查私密链接，也不替正文或多条链接选择来源');
    }
    await input.fill(item.url);
    await lookup.click();
    await dialog.getByRole('alert').filter({ hasText: /无法确认/ }).waitFor();
    response = 'changed';
    await lookup.click();
    await dialog.getByRole('alert').filter({ hasText: /原文有变化/ }).waitFor();
    await check('mismatch', 'materials', 'writer');
    response = 'denied';
    await lookup.click();
    await dialog.getByRole('alert').filter({ hasText: /无权读取/ }).waitFor();
    assert.equal(await input.inputValue(), item.url);
    assert.equal(await dialog.getByText(item.excerpt).count(), 0);
    assert.equal(await p.locator('#news-source-material').inputValue(), material);
    assert.equal(await p.locator('#news-style-reference').inputValue(), style);
    const search = ['GET', endpoint, item.url], read = ['GET', detail, null];
    assert.deepEqual(reads, [['GET', endpoint, ''], search, search, read, search, read]);
  },
});

cases.push({
  name: 'publishedCurrentBack', route: 'weibo',
  seed: { [retryKey]: { ...draft('weibo'), channelContent: { weibo: original } } },
  async run(p, check) {
    const dialog = await openEmptyLibrary(p);
    const collect = button(dialog, '收录本稿'), text = dialog.getByLabel('已发正文');
    const date = dialog.getByLabel('发布日期');
    await collect.click();
    assert.equal(await text.inputValue(), original.markdownText);
    await text.fill(note);
    await date.fill(item.publishedOn);
    await button(dialog, '返回').click();
    await dialog.getByText('这里还没有收录的稿件').waitFor();
    await collect.click();
    assert.equal(await text.inputValue(), note);
    assert.equal(await date.inputValue(), item.publishedOn);
    await button(dialog, '关闭').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await field(p, '微博正文').inputValue(), original.markdownText);
    await button(p, '参考已发稿').click();
    await dialog.getByText('这里还没有收录的稿件').waitFor();
    await collect.click();
    assert.equal(await text.inputValue(), original.markdownText);
    assert.equal(await date.inputValue(), '');
    await check('currentBack', 'materials', 'writer');
  },
});

cases.push({
  name: 'publishedPaste', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    await p.setViewportSize({ width: 320, height: 640 });
    const origin = new URL(p.url()).origin;
    const calls = [];
    await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
      calls.push(route.request().method());
      return route.fulfill({ json: { items: [], hasMore: false } });
    });
    const source = p.locator('#news-source-material'), dialog = p.getByRole('dialog');
    await button(p, '清空草稿').click();
    await button(dialog, '清空草稿').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await source.inputValue(), '');
    await button(p, '参考已发稿').click();
    await button(dialog, '粘贴原稿').click();
    const selected = '志愿者现场演示如何冲洗照片。';
    await dialog.getByLabel('已发正文').fill('这段不选。\n\n' + selected);
    await button(dialog, '标题、链接、日期（选填）').click();
    await dialog.getByLabel('原稿标题').fill('校园报道');
    await button(dialog, '返回').click();
    await button(dialog, '粘贴原稿').click();
    assert.equal(await dialog.getByLabel('已发正文').inputValue(), '这段不选。\n\n' + selected);
    assert.equal(await dialog.getByLabel('原稿标题').inputValue(), '校园报道');
    await button(dialog, '选段').click();
    const paragraph = dialog.getByRole('checkbox', { name: selected });
    const take = button(dialog, '加入写作材料');
    await paragraph.check();
    await paragraph.uncheck();
    assert.equal(await take.isDisabled(), true, '取消最后一段不能悄悄变回取用全文');
    await paragraph.check();
    await fits(take);
    await take.click();
    assert.deepEqual(await dialog.getByRole('alert').allTextContents(), []);
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await source.inputValue(), '校园报道\n\n' + selected);
    const credits = p.getByRole('region', { name: '已发稿参考' });
    await credits.waitFor();
    for (const width of [375, 320]) {
      await p.setViewportSize({ width, height: 640 });
      const inputs = await Promise.all(['导入文稿', '从本机稿件选段', '参考已发稿', '查找同批稿件', '清空草稿'].map(
        name => button(p.locator('.news-page-header'), name).boundingBox()));
      assert.ok(inputs.every(rect => rect && Math.abs(rect.y - inputs[0].y) <= 2), '不能将清空或已发稿单独挤到下一行');
      await fits(button(p, '另写空白稿'));
      await fits(button(p, '用材料起稿'));
    }
    await check('paste', 'materials', 'writer', { restart: true });
    await button(p, '用材料起稿').click();
    await field(p, '稿件标题').waitFor();
    assert.equal(await field(p, '稿件标题').inputValue(), '校园报道');
    await p.waitForFunction(([key, text]) => {
      const data = JSON.parse(localStorage.getItem(key));
      const article = data?.channelContent?.press_release;
      return data?.publicationClips?.length === 1 && article?.title === '校园报道' && article.markdownText === text;
    }, [pasteKey, selected]);
    if (!await source.isVisible()) await button(p, '补充材料 / 重新生成').click();
    await source.fill('');
    await credits.waitFor({ state: 'hidden' });
    await p.waitForFunction(key => !JSON.parse(localStorage.getItem(key))?.publicationClips?.length, pasteKey);
    const saved = await p.evaluate(key => JSON.parse(localStorage.getItem(key)), pasteKey);
    assert.equal(saved.channelContent.press_release.markdownText, selected);
    assert.ok(calls.length && calls.every(method => method === 'GET'), '临时粘贴不应收录到工作空间');
    await check('article', 'article', 'writer pm news-article-editor');
  },
});

cases.push({
  name: 'publishedPasteFull', route: 'news', seed: { [pasteKey]: draft('press_release') },
  async run(p, check) {
    await p.setViewportSize({ width: 320, height: 640 });
    const origin = new URL(p.url()).origin, calls = [];
    await p.route(url => url.origin === origin && url.pathname.startsWith(endpoint), route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      calls.push([req.method(), path]);
      return route.fulfill({ json: path === detail ? { ...item, body } : { items: [item], hasMore: false } });
    });
    const dialog = p.getByRole('dialog'), open = button(p, '参考已发稿');
    const paste = button(dialog, '粘贴原稿'), input = dialog.getByLabel('已发正文');
    const take = button(dialog, '加入写作材料');
    const source = p.locator('#news-source-material'), reference = p.locator('#news-style-reference');
    await open.click();
    await paste.click();
    await input.waitFor();
    assert.equal(await dialog.getByRole('textbox').count(), 1);
    assert.equal(await dialog.getByLabel('发布日期').isVisible(), false);
    assert.equal(await take.isDisabled(), true);
    await input.fill(body);
    await fits(take);
    await fits(button(dialog, '选段'));
    await take.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await source.inputValue(), material + '\n\n' + body);
    assert.equal(await reference.inputValue(), style);
    await check('full', 'materials', 'writer', { restart: true });

    await open.click();
    await dialog.getByRole('button', { name: new RegExp(item.title) }).click();
    await button(dialog, '用到其他平台').waitFor();
    assert.equal(await button(dialog, '复制全文').count(), 0);
    await button(dialog, '更多').click();
    await button(dialog, '复制全文').waitFor();
    assert.equal(await button(dialog, '移出已发稿库').count(), 0);
    await button(dialog, '返回').click();
    await paste.click();
    await dialog.getByLabel('来源平台').selectOption('weibo');
    await input.fill(item.url);
    await button(dialog, '按链接查已发稿').waitFor();
    assert.equal(await button(dialog, '只借写法').count(), 0, '单个链接只可查库');
    await input.fill(item.url + '\n' + item.url + '8');
    await button(dialog, '只借写法').click();
    await dialog.getByText(/不能只有链接/).waitFor();
    await input.fill(note);
    assert.equal(await button(dialog, '选段').count(), 0);
    await button(dialog, '收录到工作空间').click();
    await button(dialog, '确认收录').waitFor();
    await button(dialog, '取消').click();
    assert.equal(await dialog.getByLabel('来源平台').inputValue(), 'weibo');
    await button(dialog, '只借写法').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await reference.inputValue(), style + '\n\n' + note);
    assert.equal(await source.inputValue(), material + '\n\n' + body);
    assert.ok(calls.every(([method]) => method === 'GET'), '取用全文和取消收录均不应共享');
    await check('style', 'materials', 'writer');
  },
});

runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
