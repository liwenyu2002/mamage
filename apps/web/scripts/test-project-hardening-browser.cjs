const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const { compareParagraphSources } = require('../../server/lib/news_paragraphs');
const output = process.env.MAMAGE_HARDENING_QA_DIR || path.resolve(root, '../../.local/project-hardening-qa');
const dist = path.join(output, 'dist');
const transferPath = '/api/operations/library-transfers';
const transfers = [
  { outcome: 'completed', httpStatus: 200, bytesSent: 2048, expectedBytes: 2048 },
  // The meter can see the final chunk before the socket drops it.
  { outcome: 'interrupted', httpStatus: 200, bytesSent: 11, expectedBytes: 11 },
  { outcome: 'denied', httpStatus: 403, bytesSent: 0, expectedBytes: null },
  { outcome: 'failed', httpStatus: 500, bytesSent: 0, expectedBytes: 1024 },
  { outcome: 'started', httpStatus: null, bytesSent: 0, expectedBytes: null, serviceName: 'LongServiceName'.repeat(6) },
].map((item, index) => ({
  requestId: `00112233-4455-4677-8899-aabbccddeef${index}`, serviceName: '校报编辑部',
  workspaceId: 7, albumId: null, photoId: 123 + index, startedAt: '2026-07-20T08:30:00Z',
  finishedAt: item.outcome === 'started' ? null : '2026-07-20T08:30:01Z', ...item,
}));

async function verifyTransfers(page, panel, mock, width) {
  const log = panel.locator('.operations-transfers');
  const toggle = log.getByText('图库传输日志', { exact: true });
  const photoId = log.getByRole('textbox', { name: '照片编号' });
  const button = name => log.getByRole('button', { name, exact: true });
  const first = log.getByRole('listitem').first();
  assert.equal(await log.evaluate(el => el.open), false);
  assert.deepEqual(mock.reads, [], 'Status loads and refreshes leave the closed log alone');
  await toggle.click();
  await first.waitFor();
  assert.match(await log.innerText(), /近 90 天.*最新 20 条.*本方.*对方是否已保存/);
  assert.match(await first.innerText(), /校报编辑部.*照片 #123/);
  assert.equal(await first.locator('time').getAttribute('datetime'), transfers[0].startedAt);
  assert.deepEqual(await log.locator('[data-outcome]').allTextContents(), ['发送完成', '已中断', '已拒绝', '发送失败', '已开始']);
  assert.match(await first.innerText(), /发送完成.*HTTP 200/);
  assert.ok((await first.innerText()).includes('已发 2 KB / 2 KB'));
  assert.ok((await log.locator('li').nth(1).innerText()).includes('已处理 11 B / 11 B'));
  assert.ok((await log.locator('li').nth(3).innerText()).includes('已处理 0 B / 1 KB'));
  assert.doesNotMatch(await log.getByRole('listitem').last().innerText(), /HTTP|0 B \//);
  await first.getByText('请求编号').click();
  await first.getByText(transfers[0].requestId).waitFor();
  if (width === 390) {
    // The isolated fixture skips the app entry point and its theme styles.
    for (const file of ['glass.css', 'darkTheme.css']) await page.addStyleTag({ path: path.join(root, 'src/ui', file) });
    const statusColor = () => first.locator('[data-outcome]').evaluate(el => getComputedStyle(el).color);
    const light = await statusColor();
    await page.evaluate(() => { document.documentElement.dataset.glassTheme = 'dark'; });
    assert.notEqual(await statusColor(), light);
  }
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const layout = await log.evaluate(el => ({
    available: el.clientWidth, used: el.scrollWidth,
    overflow: [...el.querySelectorAll('*')].filter(child =>
      child.getBoundingClientRect().right > el.getBoundingClientRect().right + 1
    ).map(child => child.tagName + '.' + child.className),
  }));
  assert.ok(layout.used <= layout.available + 1, 'Long names and request IDs fit the log ' + width + ' ' + JSON.stringify(layout));

  await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/operations/status')), page.clock.fastForward(30000)]);
  await page.waitForFunction(() => !document.querySelector('.operations-header button:disabled'));
  assert.ok(await first.locator('code').isVisible(), 'A status tick preserves expanded request details');
  await photoId.fill('1e3');
  assert.ok(await button('筛选').isDisabled());
  assert.deepEqual(mock.reads, [''], 'Opening a request ID, polling status and editing do not fetch logs');

  // Hold a fully read response so it can arrive even after the underlying fetch is cancelled.
  await page.evaluate(path => {
    const original = window.fetch;
    window.fetch = async (url, options) => {
      const response = await original(url, options);
      if (!String(url).endsWith(path)) return response;
      window.fetch = original;
      const body = await response.json();
      return new Promise(resolve => {
        window.releaseTransfer = () => { resolve(Response.json(body)); return options.signal.aborted; };
      });
    };
  }, transferPath + '?photoId=124');
  await photoId.fill('124');
  await button('筛选').click();
  await page.waitForFunction(() => Boolean(window.releaseTransfer));
  await log.getByText('正在加载传输日志…').waitFor();
  await photoId.fill('999');
  await photoId.press('Enter');
  await log.getByText('暂无匹配的原图下载记录').waitFor();
  assert.ok(await page.evaluate(() => window.releaseTransfer()));
  await photoId.fill('123');
  assert.equal(await log.locator('li').count(), 0, 'Late results cannot replace the newer empty result');
  await button('筛选').click();
  await first.waitFor();
  assert.equal(await log.getByRole('listitem').count(), 1);
  assert.match(await first.innerText(), /照片 #123/);
  mock.error = 500;
  await button('刷新日志').click();
  await log.getByRole('alert').waitFor();
  assert.equal(await log.locator('li').count(), 0);
  assert.ok(await panel.getByText('运行正常').isVisible());
  mock.error = 0;
  await button('刷新日志').click();
  await first.waitFor();
  await button('清空').click();
  await log.getByText('已中断', { exact: true }).waitFor();
  assert.equal(await photoId.inputValue(), '');
  assert.deepEqual(mock.reads, ['', '?photoId=124', '?photoId=999', '?photoId=123', '?photoId=123', '?photoId=123', '']);
  await toggle.click();
  await log.locator('li').first().waitFor({ state: 'detached' });
  await toggle.click();
  await first.waitFor();
  mock.error = width === 390 ? 401 : 403;
  await button('刷新日志').click();
  await panel.getByRole('alert').waitFor();
  assert.equal(await log.count(), 0, 'Denied log reads remove all privileged details');
  mock.error = 0;
  await panel.getByRole('button', { name: '刷新', exact: true }).click();
  await toggle.waitFor();
  assert.equal(await log.evaluate(el => el.open), false);
  await toggle.click();
  await first.waitFor();
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const config = require('../webpack.config')({}, { mode: 'development' });
  await new Promise((resolve, reject) => require('webpack')({ ...config, context: root, entry: './scripts/fixtures/project-hardening.jsx',
    devtool: false, output: { ...config.output, path: dist }, optimization: { splitChunks: false } }, (error, stats) =>
    error || stats.hasErrors() ? reject(error || Error(stats.toString({ all: false, errors: true }))) : resolve()));
  const server = http.createServer((req, res) => {
    const requested = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const file = requested.startsWith(dist + '/') && fs.existsSync(requested) && fs.statSync(requested).isFile() ? requested : path.join(dist, 'index.html');
    res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(); const cases = [];
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const errors = [], writes = []; let complete = false, rejectStatus = true, denyStatus = false, releaseSnapshot;
      const transferMock = { reads: [], error: 0 };
      const rewrite = '20名同学在报告厅展示摄影作品并交流。';
      const job = { status: 'running' };
      await context.route('**/api/**', async route => {
        const req = route.request(), url = new URL(req.url()), body = req.postDataJSON();
        if (url.pathname === transferPath) {
          assert.equal(req.method(), 'GET');
          assert.equal(req.headers().authorization, 'Bearer operations-fixture');
          transferMock.reads.push(url.search);
          if (transferMock.error) return route.fulfill({ status: transferMock.error, json: {} });
          const id = url.searchParams.get('photoId');
          return route.fulfill({ json: { items: transfers.filter(item => !id || item.photoId === Number(id)) } });
        }
        if (url.pathname === '/api/operations/status') {
          if (denyStatus) return route.fulfill({status:403, json:{message:'没有操作权限'}});
          if (releaseSnapshot === null) await new Promise(resolve => { releaseSnapshot = resolve; });
          if (rejectStatus) { rejectStatus = false; return route.fulfill({ status: 500, json: { message: '运行状态暂时不可用' } }); }
          return route.fulfill({ json: { checkedAt: new Date().toISOString(), alerts: [], analysis: { pending: 0, running: 0, failed: 0 },
            system: { disk: { availableBytes: 46 * 1024 ** 3 }, rssBytes: 256 * 1024 ** 2 }, tasks: [], failures: [],
            search: { count: 140, p95Ms: 140, errors: 0, empty: 35 }, backup: { createdAt: new Date().toISOString(), verified: true, bytes: 236000000 },
            evaluation: { summary: { aggregation: 'per-query', expectedQueries: 3, measuredPrecisionQueries: 2, precisionAt10: .05, recallAt50: .5 } },
            regression: { passed: 17, cases: 17, createdAt: new Date().toISOString() }, integrations: { https: false, dingtalk: false, transcription: false } } });
        }
        if (url.pathname === '/api/operations/evaluations') return route.fulfill({json:{summary:{aggregation:'per-query', expectedQueries:9, measuredPrecisionQueries:8, precisionAt10:.8}}});
        if (url.pathname.endsWith('/sources')) return route.fulfill({ json: compareParagraphSources(body.markdown, body) });
        if (url.pathname.endsWith('/rewrite')) { writes.push(body); return route.fulfill({ status: 202, json: { jobId: 9001 } }); }
        if (url.pathname.endsWith('/jobs/9001') || url.pathname.includes('/rewrites/')) return route.fulfill({ json: complete ? { status: 'succeeded', result: { markdown: rewrite } } : job });
        throw Error('Unexpected fixture API ' + req.method() + ' ' + url.pathname);
      });
      const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
      try {
        await page.clock.install();
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        const panel = page.getByRole('region', {name:'运行状态'});
        await page.getByRole('textbox', { name: '正文' }).waitFor();
        assert.equal(await panel.count(), 0, 'Signed-out sessions have no operations panel');
        await page.evaluate(() => localStorage.setItem('mamage_jwt_token', 'operations-fixture'));
        await page.reload();
        await page.getByRole('alert').filter({ hasText: '运行状态暂时不可用' }).waitFor();
        assert.equal(await panel.locator('.operations-transfers').count(), 0);
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await page.getByText('运行正常', { exact: true }).waitFor();
        await page.getByText('共 3 个查询，其中 2 个可计算查准率。', { exact: true }).waitFor();
        assert.equal(await page.getByText('前十条查准率', { exact: true }).locator('..').locator('dd').innerText(), '5.0%');
        releaseSnapshot = null;
        await panel.getByRole('button', {name:'刷新',exact:true}).click();
        await panel.locator('input[type=file]').setInputFiles({name:'fixture.json',mimeType:'application/json',buffer:Buffer.from('{}')});
        const latest = panel.getByText('共 9 个查询，其中 8 个可计算查准率。', {exact:true});
        await latest.waitFor();
        assert.equal(typeof releaseSnapshot, 'function');
        releaseSnapshot();
        await page.waitForFunction(() => !document.querySelector('.operations-header button:disabled'));
        assert.ok(await latest.isVisible(), 'An older in-flight status snapshot must preserve the just-imported evaluation');
        await verifyTransfers(page, panel, transferMock, width);
        denyStatus = true;
        await panel.getByRole('button', {name:'刷新',exact:true}).click();
        await panel.getByRole('alert').waitFor();
        assert.equal(await panel.locator('.operations-metrics').count(), 0, 'A refused read clears the previous privileged metrics');
        assert.equal(await panel.locator('.operations-transfers').count(), 0, 'Status denial also removes the open log');
        await page.locator('.news-paragraph-tools summary').click();
        await page.getByRole('button', { name: '润色', exact: true }).waitFor();
        await page.getByText('相近材料片段', { exact: true }).waitFor();
        await page.getByRole('button', { name: '润色', exact: true }).click();
        await page.getByText('后台改写中', { exact: true }).waitFor();
        await page.reload(); complete = true;
        await page.getByRole('button', { name: '采用建议', exact: true }).waitFor();
        await page.getByRole('button', { name: '润色', exact: true }).waitFor();
        assert.equal(writes.length, 1, 'refresh must recover rather than enqueue another model job');
        const original = await page.getByRole('textbox', { name: '正文', exact: true }).inputValue();
        await page.getByRole('textbox', { name: '正文', exact: true }).fill(original + '\n\n人工修改。');
        assert.equal(await page.getByRole('button', { name: '采用建议', exact: true }).isDisabled(), true);
        await page.getByRole('textbox', { name: '正文', exact: true }).fill(original);
        await page.screenshot({ path: path.join(output, `paragraph-review-${width}.png`), fullPage: true });
        await page.getByRole('button', { name: '采用建议', exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: '正文', exact: true }).inputValue(), original.replace(writes[0].markdown.slice(writes[0].start, writes[0].end), rewrite));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no viewport overflow');
        assert.deepEqual(errors, []);
        cases.push({ width, pendingRefresh: true, explicitAdoption: true, concurrentEditProtected: true, statusRecovery: true, libraryTransfers: true });
      } finally { await context.close(); }
    }
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ passed: true, cases }, null, 2));
    console.log(JSON.stringify({ passed: true, cases }));
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
