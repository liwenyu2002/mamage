const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { openObservationFixture } = require('./fixtures/wechat-observation.cjs');
const sharp = createRequire(path.resolve(__dirname, '../../server/package.json'))('sharp');
const dimensions = { headline: '标题策略', lead: '导语与切口', narrative: '叙事与视角', paragraphs: '段落层级', language: '语言修辞', images: '图文编排', ending: '结尾互动', editorial: '品牌辨识' };
const evidence = '从一个问题开始，再用行动回应';
const analysis = { summary: '以问题引出实践行动，邀请读者分享自己的观察。', dimensions: Object.fromEntries(Object.keys(dimensions).map(key => [key, { finding: '先引出问题，再交代行动。', evidence: [evidence] }])),
  lessons: [{ principle: '问题与行动对应', application: '实践活动报道', caveat: '不能移植其他学校事实', evidence: [evidence] }], visualLimitation: '仅分析 HTML/CSS，未识别图片画面' };
const articles = [1, 2].map(id => ({ id, title: `观察计划｜测试内容 ${id}`, author: '测试公众号', sourceUrl: `https://mp.weixin.qq.com/s/fixture-${id}`,
  publishedAt: 1711929600000 + id * 86400000, revisionId: id, identityStatus: 'name_matched', analysisState: 'ready', summary: analysis.summary, scene: 'events', analysis,
  blocks: [`<p>${evidence}</p><img src="/__news-qa/images/1681.jpg"><script>window.parent.__unsafe=true</script>`], styleBlocks: [],
  relations: [{ id: id === 1 ? 2 : 1, title: '相关测试文章', summary: '问题与行动结构在两篇文章中重复出现。', evidence: { kind: 'writing_pattern', low: [evidence], high: [evidence] } }] }));
const months = [{ from: '2024-01-01', count: 0, state: 'unverified' }, { from: '2024-04-01', count: 2, state: 'partial' }];
const account = { id: 1, name: '测试公众号 A', enabled: true, state: 'watching', articleCount: 2, analyzedCount: 2, since: '2024-01-01',
  candidateLinks: 3, restrictedFetches: 1,
  intervalSeconds: 1800, earliestAt: articles[0].publishedAt, latestAt: articles[1].publishedAt, lastCheckedAt: Date.now(), error: '', monthlyCoverage: months,
  nextCheckAt: Date.now() + 1800000, pendingJobs: 2, discoveryStats: { runs: 96, discovered: 120, queued: 7 },
  lastDiscovery: { jobId: 7, status: 'succeeded', sourceUrl: 'https://www.bza.edu.cn/api/article?type=school&page=1',
    errorCode: null, finishedAt: Date.now(), discovered: 1, linkedPages: 1, queuedArticles: 0, queuedPages: 0, coverage: 'official_index_partial' },
  sogou: { url: 'https://weixin.sogou.com/weixin?type=2&query=test', state: 'policy_disallowed' } };
const failedFixture = { ...articles[0], id: 4, title: '分析失败的测试文章', summary: '', analysis: null, analysisState: 'failed',
  analysisError: { code: 'ANALYSIS_INVALID', message: '测试：分析证据不合格，已停止重试' } };
async function main() {
  const originalImage = await sharp({ create: { width: 24, height: 16, channels: 3, background: '#7592a2' } }).jpeg().toBuffer();
  const { base, browser, close } = await openObservationFixture('wechat-monitor');
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, hasTouch: width === 390, isMobile: width === 390 });
      const page = await context.newPage(), errors = [], writes = [], taskRequests = [];
      await page.clock.install();
      await page.route('**/__news-qa/images/1681.jpg', route => route.fulfill({ contentType: 'image/jpeg', body: originalImage }));
      page.setDefaultTimeout(7000);
      page.on('pageerror', error => errors.push(error.message));
      let allowed = true, enabled = true, additionalArticle = false, failOverview = false, failedArticle = false, articleReads = 0, newerJobs = false;
      const watchedVersions = [];
      const detailReads = [];
      let currentRevision = 1, currentAnalysis = 1;
      const taskRows = Array.from({ length: 75 }, (_, index) => ({ id: 75 - index, accountId: 1, kind: 'fetch', status: 'blocked', attempts: 1,
        error: index === 0 ? '来源要求验证，已暂停此项采集' : `历史任务 ${75 - index} 的来源验证记录`, errorCode: 'SOURCE_VERIFICATION_REQUIRED' }));
      await page.route('**/api/wechat-monitor/**', async route => {
        const request = route.request(), url = new URL(request.url()), pathname = url.pathname.replace('/api/wechat-monitor', '');
        assert.equal(request.headers()['x-mamage-unit-id'], '900043');
        if (request.method() !== 'GET') {
          if (pathname === '/accounts/1' && typeof request.postDataJSON().enabled === 'boolean') enabled = request.postDataJSON().enabled;
          writes.push({ path: pathname, body: request.postDataJSON() });
          return route.fulfill({ json: pathname.endsWith('/import') ? { queued: 1, duplicates: 2 } : { queued: true } });
        }
        if (pathname === '/overview' && failOverview) return route.fulfill({ status: 503, json: { message: '本地测试连接暂时断开' } });
        if (pathname === '/overview') watchedVersions.push(url.searchParams.get('articleId'));
        if (pathname === '/overview') return route.fulfill({ json: {
          ...(url.searchParams.get('articleId') === '1' ? {
            articleVersion: { id: 1, available: true, revisionId: currentRevision, analysisId: currentAnalysis },
          } : {}),
          accounts: [{ ...account, enabled, articleCount: additionalArticle ? 3 : 2 }, { ...account, id: 2, name: '测试公众号 B' }], canManage: allowed,
          engineEnabled: true, budget: { paused: false, unlimited: true, usedTokens: 9000000, limitTokens: null, resetAt: null },
          scenes: { events: '活动报道' }, dimensions, jobs: [{ status: 'blocked', count: newerJobs ? 76 : 75 }],
          schedule: { label: '每天 09:00 / 21:00', times: ['09:00', '21:00'], timezone: 'Asia/Shanghai', source: 'default' } } });
        if (pathname === '/articles') { articleReads++; return route.fulfill({ json: { items: [...articles,
          ...(additionalArticle ? [{ ...articles[0], id: 3, title: '后台新增的测试文章' }] : []), ...(failedArticle ? [failedFixture] : [])], hasMore: false } }); }
        if (pathname.startsWith('/articles/')) {
          const id = Number(pathname.split('/').at(-1));
          detailReads.push(id);
          const article = [...articles, failedFixture].find(item => item.id === id);
          return route.fulfill({ json: id === 1 ? { ...article, revisionId: currentRevision, analysisId: currentAnalysis } : article });
        }
        if (pathname === '/groups') return route.fulfill({ json: { items: [{ id: 3, kind: 'series', name: '观察计划', state: 'supported', count: 2, summary: { summary: analysis.summary } },
          { id: 4, kind: 'series', name: 'AI共创营', state: 'candidate', count: 1, summary: null }] } });
        if (pathname === '/groups/4') return route.fulfill({ json: { id: 4, name: 'AI共创营', kind: 'series', state: 'candidate', count: 1,
          summary: null, summaryCurrent: false, members: articles.slice(0, 1) } });
        if (pathname === '/groups/3') return route.fulfill({ json: { id: 3, name: '观察计划', kind: 'series', count: 2, summaryCurrent: true,
          summary: { summary: analysis.summary, patterns: [{ principle: '问题回应结构', application: '活动报道', caveat: '样本有限', support: articles.map(item => ({ articleId: item.id, quote: evidence })) }], differences: ['细节场景不同'] }, members: articles } });
        if (pathname === '/jobs') {
          taskRequests.push({ before: url.searchParams.get('before'), status: url.searchParams.get('status') });
          const before = Number(url.searchParams.get('before')) || Infinity;
          const all = [...(newerJobs ? [{ ...taskRows[0], id: 76, error: '新任务 76 的来源验证记录' }] : []), ...taskRows]
            .filter(item => item.id < before).map(item => newerJobs && item.id === 1
              ? { ...item, error: '历史任务 1 的来源验证记录（已刷新）' } : item);
          return route.fulfill({ json: { items: all.slice(0, 50), hasMore: all.length > 50 } });
        }
        if (pathname === '/jobs/75/events') return route.fulfill({ json: { items: [{ attempt: 1, status: 'blocked', createdAt: Date.now(), error: '测试来源验证，已停止自动重试' }] } });
        throw Error('Unexpected request: ' + pathname);
      });
      await page.goto(base);
      await page.getByText('1 项正文任务受限或失败，目录检查正常不代表正文已收录。', { exact: true }).first().waitFor();
      await page.getByRole('button', { name: /观察计划｜测试内容 1/ }).waitFor();
      assert.equal(articleReads, 1, 'A cold monitor opens with one article-list GET');
      await page.getByText(/下次检查/).first().waitFor();
      await page.getByText(/每天 09:00 \/ 21:00 · 检查于/).first().waitFor();
      await page.getByText(/最近目录检查/).first().waitFor();
      await page.getByText(/候选 1 个 · 跟随 1 个页面 · 新增正文任务 0 个/).first().waitFor();
      await page.getByText('最近 7 天目录检查：运行 96 次 · 候选 120 个 · 新增正文任务 7 个').first().waitFor();
      await page.getByRole('button', { name: '查看受限任务', exact: true }).first().click();
      await page.getByText('来源要求验证，已暂停此项采集', { exact: false }).waitFor();
      assert.equal(await page.getByRole('combobox', { name: '筛选任务状态', exact: true }).inputValue(), 'blocked');
      await page.getByRole('button', { name: '文章', exact: true }).click();
      await page.getByRole('button', { name: /观察计划｜测试内容 1/ }).waitFor();
      await page.getByRole('button', { name: /观察计划｜测试内容 1/ }).click();
      await page.getByRole('heading', { name: '标题策略', exact: true }).waitFor();
      assert.equal(await page.locator('iframe[title="逆向文章预览"]').count(), 0);
      await page.getByRole('button', { name: '逆向原文', exact: true }).click();
      const frame = page.frameLocator('iframe[title="逆向文章预览"]');
      await frame.getByText(evidence, { exact: true }).waitFor();
      const iframe = page.getByTitle('逆向文章预览', { exact: true });
      assert.equal(await iframe.getAttribute('sandbox'), '');
      assert.equal(await iframe.getAttribute('referrerpolicy'), 'no-referrer');
      const srcdoc = await iframe.getAttribute('srcdoc');
      assert.match(srcdoc, /default-src 'none'/);
      assert.match(srcdoc, /form-action 'none'/);
      assert.doesNotMatch(srcdoc, /<script|__unsafe/);
      await frame.locator('img').evaluate(image => image.decode());
      assert.ok(await frame.locator('img').evaluate(image => image.naturalWidth > 0));
      assert.equal(await page.evaluate(() => Boolean(window.__unsafe)), false);
      assert.deepEqual(detailReads, [1]);
      const watch = () => page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname.endsWith('/overview') && url.searchParams.get('articleId') === '1';
      });
      await Promise.all([watch(), page.clock.runFor(15001)]);
      assert.equal(watchedVersions.at(-1), '1');
      assert.deepEqual(detailReads, [1], 'an unchanged revision must not reload the article body');
      currentRevision = 999;
      await page.clock.runFor(15001);
      await page.getByText(/版本 999/).waitFor();
      assert.deepEqual(detailReads, [1, 1], 'a new revision with stable overview counts reloads only the open article');
      currentAnalysis = 2;
      await Promise.all([page.waitForResponse(response => response.url().endsWith('/articles/1')),
        page.clock.runFor(15001)]);
      assert.deepEqual(detailReads, [1, 1, 1], 'a new analysis can update the same article revision');
      await Promise.all([watch(), page.clock.runFor(15001)]);
      assert.deepEqual(detailReads, [1, 1, 1]);
      await page.getByRole('button', { name: '相似文章 1', exact: true }).click();
      await page.getByRole('button', { name: '相关测试文章', exact: true }).click();
      await page.locator('.wxm-detail').getByRole('heading', { name: '观察计划｜测试内容 2', exact: true }).waitFor();
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await page.getByRole('button', { name: '系列与场景', exact: true }).click();
      await page.getByRole('button', { name: /多篇支持.*观察计划/ }).click();
      await page.getByRole('heading', { name: '问题回应结构', exact: true }).waitFor();
      await page.getByRole('button', { name: '观察计划｜测试内容 1', exact: true }).first().click();
      await page.getByRole('heading', { name: '标题策略', exact: true }).waitFor();
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await page.getByRole('button', { name: '系列与场景', exact: true }).click();
      await page.getByRole('button', { name: /系列候选.*AI共创营/ }).click();
      await page.getByText(/等待独立样本交叉核验/).waitFor();
      assert.equal(await page.getByText('总结等待更新', { exact: true }).count(), 0);
      await page.getByRole('button', { name: '返回', exact: true }).click();
      await page.getByRole('button', { name: '后台任务', exact: true }).click();
      await page.getByText('来源要求验证，已暂停此项采集', { exact: false }).waitFor();
      await page.locator('.wxm-pagination').getByRole('button').last().click();
      await page.getByText('历史任务 1 的来源验证记录', { exact: false }).waitFor();
      newerJobs = true; await page.clock.runFor(15001);
      await page.getByText('历史任务 1 的来源验证记录（已刷新）', { exact: false }).waitFor();
      assert.equal(await page.getByText('新任务 76 的来源验证记录', { exact: false }).count(), 0,
        'polling new jobs preserves the older cursor page instead of replacing it with the latest page');
      await page.getByRole('button', { name: '上一页任务', exact: true }).click();
      await page.getByText('新任务 76 的来源验证记录', { exact: false }).waitFor();
      await page.getByRole('button', { name: '下一页任务', exact: true }).click();
      await page.getByText('历史任务 1 的来源验证记录（已刷新）', { exact: false }).waitFor();
      await page.getByRole('combobox', { name: '筛选任务状态', exact: true }).selectOption('blocked');
      await page.getByText('新任务 76 的来源验证记录', { exact: false }).waitFor();
      assert.equal(await page.getByRole('button', { name: '上一页任务', exact: true }).isEnabled(), false);
      assert.deepEqual(taskRequests.at(-1), { before: null, status: 'blocked' }, 'a changed task filter resets the pagination boundary');
      await page.getByText('来源要求验证，已暂停此项采集', { exact: false }).locator('..').getByRole('button', { name: '执行记录', exact: true }).click();
      await page.getByText('测试来源验证，已停止自动重试', { exact: true }).waitFor();
      await page.getByText('来源要求验证，已暂停此项采集', { exact: false }).locator('..').getByRole('button', { name: '重新检查', exact: true }).click();
      assert.ok(writes.some(item => item.path === '/jobs/75/retry'));
      await page.getByRole('button', { name: '导入原文链接', exact: true }).click();
      await page.getByRole('combobox', { name: '导入目标公众号', exact: true }).selectOption('2');
      await page.getByRole('textbox', { name: '微信原文链接', exact: true }).fill('https://mp.weixin.qq.com/s/test');
      await page.getByRole('button', { name: '加入采集队列', exact: true }).click();
      assert.deepEqual(writes.at(-1), { path: '/accounts/2/import', body: { urls: ['https://mp.weixin.qq.com/s/test'] } });
      await page.getByText('已入队 1 条，跳过重复 2 条', { exact: true }).waitFor();
      await page.getByRole('checkbox', { name: '启用测试公众号 A监控', exact: true }).uncheck();
      assert.ok(writes.some(item => item.path === '/accounts/1' && item.body.enabled === false));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.getByRole('button', { name: '文章', exact: true }).click();
      await page.getByRole('button', { name: /观察计划｜测试内容 1/ }).waitFor();
      additionalArticle = true;
      await page.clock.runFor(15001);
      await page.getByRole('button', { name: /后台新增的测试文章/ }).waitFor();
      failOverview = true; await page.clock.runFor(15001);
      await page.getByRole('alert').filter({ hasText: '本地测试连接暂时断开' }).waitFor();
      const previousReads = articleReads;
      failOverview = false; await page.clock.runFor(15001);
      await page.getByRole('alert').filter({ hasText: '本地测试连接暂时断开' }).waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: /后台新增的测试文章/ }).waitFor();
      assert.ok(articleReads > previousReads, 'reconnection reloads the list even if counts did not change');
      failedArticle = true; await page.getByRole('button', { name: '刷新', exact: true }).click();
      const failedRow = page.getByRole('button', { name: /分析失败的测试文章/ });
      await failedRow.getByText('分析未完成，可在后台任务查看原因', { exact: true }).waitFor();
      assert.equal(await failedRow.getByText('后台正在分析文风与结构', { exact: true }).count(), 0);
      await failedRow.click();
      await page.getByRole('alert').filter({ hasText: '测试：分析证据不合格' }).waitFor();
      allowed = false; await page.getByRole('button', { name: '刷新', exact: true }).click();
      assert.equal(await page.getByText(/今日学习预算已用完/).count(), 0, 'high token usage does not display an allowance pause');
      await page.getByRole('button', { name: '导入原文链接', exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await page.getByRole('checkbox', { name: '启用测试公众号 A监控', exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, passed: true, scopedRequests: true, articleAndOriginal: true, relatedNavigation: true,
        groupToArticle: true, retryAndImport: true, administratorControls: true, safePreview: true, noOverflow: true, liveArticlesAppear: true, reconnectRecovery: true,
        stableTaskCursorDuringPolling: true }));
      await context.close();
    }
  } finally { await close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
