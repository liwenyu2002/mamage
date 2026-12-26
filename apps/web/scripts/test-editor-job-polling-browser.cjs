const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://editor-jobs.fixture';
const requestId = 'fixture-job-12345';
const source = { title: '活动', doc: [], blocks: [] };
const saved = {
  'group-1:layout-job': { clientRequestId: requestId, brief: '简约', confirmed: { source, signature: 'fixture' }, assets: [] },
  'group-1:chat': { execution: 'api', pending: { clientRequestId: requestId, source } },
  'group-1:paragraph': { clientRequestId: requestId, base: '原文', start: 0, end: 2, original: '原文' },
};

test('editor jobs retain their polling and receipt recovery behavior', { timeout: 45000 }, async t => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-editor-jobs-'));
  t.after(() => fs.rm(outDir, { recursive: true, force: true }));
  const input = path.join(root, 'src/editor-jobs-fixture.jsx');
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { outDir, emptyOutDir: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'editor-jobs-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import WechatLayoutPanel from './WechatLayoutPanel';
        import NewsDraftChat from './NewsDraftChat';
        import NewsParagraphTools from './NewsParagraphTools';
        import { bindTabWorkspace, setToken } from './services/sessionToken';
        const source = { title: '活动', doc: [], blocks: [] };
        const article = { title: '活动', markdown: '原文' };
        const confirmed = { source, article, signature: 'fixture' };
        const mode = new URLSearchParams(location.search).get('editor');
        setToken('fixture-only');
        function Fixture() {
          const [scope, setScope] = React.useState('1');
          const headers = React.useMemo(() => ({ 'X-Mamage-Unit-Id': scope }), [scope]);
          React.useLayoutEffect(() => bindTabWorkspace(headers), [headers]);
          return <><button data-scope={scope} onClick={() => setScope('2')}>切组</button>
            <Editor key={scope} scope={scope} headers={headers} /></>;
        }
        function Editor({ scope, headers }) {
          const storageKey = 'group-' + scope;
          if (mode === 'layout') return <WechatLayoutPanel {...{ storageKey, headers, confirmed }} current />;
          if (mode === 'chat') return <NewsDraftChat article={article} storageKey={storageKey + ':chat'} />;
          return <NewsParagraphTools markdown={article.markdown} storageKey={storageKey} />;
        }
        createRoot(document.getElementById('root')).render(<Fixture />);
      ` : null,
    }],
  });
  const assets = new Set(output.map(file => file.fileName));
  const entry = output.find(file => file.isEntry).fileName;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function open(t, editor, handle, fixture = saved, context = browser) {
    const page = await context.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    await page.addInitScript(drafts => {
      if (!sessionStorage.getItem('fixture-seeded')) {
        for (const [key, value] of Object.entries(drafts)) localStorage.setItem(key, JSON.stringify(value));
        sessionStorage.setItem('fixture-seeded', 'yes');
      }
      Object.defineProperty(document, 'hidden', { get: () => window.fixtureHidden });
      const schedule = window.setTimeout.bind(window);
      const clear = window.clearTimeout.bind(window);
      const timers = new Map();
      let next = -1;
      window.fixtureHidden = false;
      window.setTimeout = (callback, delay, ...args) => {
        if (delay !== 2000 && delay !== 10000) return schedule(callback, delay, ...args);
        const id = next--;
        timers.set(id, { delay, run: () => callback(...args) });
        return id;
      };
      window.clearTimeout = id => id < 0 ? timers.delete(id) : clear(id);
      window.pollDelays = () => [...timers.values()].map(timer => timer.delay);
      window.pollTimerIds = () => [...timers.keys()];
      window.setFixtureHidden = hidden => {
        window.fixtureHidden = hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.tickPoll = () => {
        const [id, timer] = timers.entries().next().value;
        timers.delete(id);
        timer.run();
      };
    }, fixture);
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/${entry}"></script>` });
      const name = url.pathname.slice(1);
      if (assets.has(name)) return route.fulfill({ path: path.join(outDir, name) });
      if (url.pathname === '/api/wechat-style/monitor-templates') return route.fulfill({ json: { blocks: [] } });
      if (url.pathname === '/api/ai/news/sources') return route.fulfill({ json: { paragraphs: [] } });
      return handle(route, url.pathname);
    });
    await page.goto(`${origin}/?editor=${editor}`);
    await page.getByRole('button', { name: '切组' }).waitFor();
    return page;
  }

  async function tick(page, delay, hidden) {
    await page.waitForFunction(expected => window.pollDelays().includes(expected), delay);
    await page.evaluate(nextHidden => {
      window.setFixtureHidden(nextHidden);
      window.tickPoll();
    }, hidden);
  }

  await t.test('layout keeps its request ID through three misses, manual retry and the finished receipt', async t => {
    const calls = [];
    const page = await open(t, 'layout', (route, url) => {
      const req = route.request();
      calls.push([req.method(), url, req.headers()['x-mamage-unit-id'], req.postDataJSON?.()]);
      if (url === '/api/wechat-style/blocks') return route.fulfill({ json: { blocks: [] } });
      if (req.method() === 'POST') return route.fulfill({ status: 202, json: { jobId: 42 } });
      return calls.length <= 3
        ? route.fulfill({ status: 404, json: { error: 'JOB_NOT_FOUND' } })
        : route.fulfill({ json: { status: 'succeeded', result: { plan: { blocks: [] } } } });
    });
    await tick(page, 2000, true);
    await tick(page, 10000, true);
    const retry = page.getByRole('button', { name: '重试同一任务' });
    await retry.waitFor();
    assert.deepEqual(await page.evaluate(() => {
      window.setFixtureHidden(false);
      return window.pollDelays();
    }), []);
    assert.deepEqual(calls.slice(0, 3).map(call => call.slice(0, 3)),
      Array(3).fill(['GET', `/api/wechat-compositions/layout/${requestId}`, '1']));
    await retry.click();
    await page.getByText('AI 排版已完成，等待应用到当前内容稿').waitFor();
    assert.deepEqual(calls.slice(3).map(call => call.slice(0, 3)), [
      ['POST', '/api/wechat-compositions/layout', '1'],
      ['GET', `/api/wechat-compositions/layout/${requestId}`, '1'],
      ['GET', '/api/wechat-style/blocks', '1'],
    ]);
    assert.equal(calls[3][3].clientRequestId, requestId);
    assert.equal(await page.evaluate(() => localStorage.getItem('group-1:layout-job')), null);
    await page.reload();
    await page.getByText('AI 排版已完成，等待应用到当前内容稿').waitFor();
    assert.equal(calls.length, 6);
  });

  await t.test('a layout receipt older than 15 minutes still recovers its original task', async t => {
    const calls = [];
    const page = await open(t, 'layout', (route, url) => {
      calls.push([route.request().method(), url]);
      if (url === '/api/wechat-style/blocks') return route.fulfill({ json: { blocks: [] } });
      return route.fulfill({ json: { status: 'succeeded', result: { plan: { blocks: [] } } } });
    }, { ...saved, 'group-1:layout-job': { ...saved['group-1:layout-job'], startedAt: Date.now() - 16 * 60 * 1000 } });
    await page.getByRole('button', { name: '试排 AI 结果' }).waitFor();
    assert.deepEqual(calls, [
      ['GET', `/api/wechat-compositions/layout/${requestId}`], ['GET', '/api/wechat-style/blocks'],
    ]);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('group-1:layout-job:finished')).clientRequestId), requestId);
  });

  await t.test('two tabs cannot fork a paid layout or discard another attempt on completion', async t => {
    const context = await browser.newContext();
    t.after(() => context.close());
    const finish = Promise.withResolvers();
    t.after(() => finish.resolve());
    const posts = [];
    const routeJob = async (route, url) => {
      if (route.request().method() === 'POST') {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: { jobId: 42 } });
      }
      if (url === '/api/wechat-style/blocks') return route.fulfill({ json: { blocks: [] } });
      await finish.promise;
      return route.fulfill({ json: { status: 'succeeded', result: { plan: { blocks: [] } } } });
    };
    const [a, b] = await Promise.all([open(t, 'layout', routeJob, {}, context), open(t, 'layout', routeJob, {}, context)]);
    for (const [page, brief] of [[a, '黑白纪实'], [b, '彩色校园']]) {
      await page.getByRole('button', { name: 'AI 排版', exact: true }).click();
      await page.getByRole('textbox', { name: '排版风格描述' }).fill(brief);
    }
    await Promise.all([a, b].map(page => page.getByRole('button', { name: 'AI 自动排版', exact: true }).evaluate(button => {
      button.click();
      button.click();
    })));
    for (const page of [a, b]) await page.getByRole('button', { name: '取消这次 AI 排版' }).waitFor();
    assert.equal(posts.length, 1);
    const winner = posts[0].clientRequestId;
    assert.equal(await b.evaluate(() => JSON.parse(localStorage.getItem('group-1:layout-job')).clientRequestId), winner);
    finish.resolve();
    for (const page of [a, b]) await page.getByRole('button', { name: '试排 AI 结果' }).waitFor();
    assert.equal(await b.evaluate(() => JSON.parse(localStorage.getItem('group-1:layout-job:finished')).clientRequestId), winner);
    assert.equal(posts.length, 1);
  });

  await t.test('an uncertain paid layout stays recoverable until explicitly discarded', async t => {
    const calls = [];
    const page = await open(t, 'layout', (route, url) => {
      calls.push([route.request().method(), url]);
      return route.fulfill({ json: { status: 'failed', error: '请核对用量', errorCode: 'MODEL_OUTCOME_UNKNOWN' } });
    });
    await page.getByRole('alert').filter({ hasText: '请核对用量' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'AI 自动排版' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: '重试同一任务' }).count(), 0);
    const cancel = page.getByRole('button', { name: '取消这次 AI 排版' });
    page.once('dialog', dialog => dialog.dismiss());
    await cancel.click();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('group-1:layout-job')).clientRequestId), requestId);
    page.once('dialog', async dialog => {
      const message = dialog.message();
      await dialog.accept();
      assert.match(message, /重新排版会另计用量/);
    });
    await cancel.click();
    await cancel.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => localStorage.getItem('group-1:layout-job')), null);
    assert.deepEqual(calls, [['GET', `/api/wechat-compositions/layout/${requestId}`]]);
  });

  await t.test('chat reconnects after a gateway error and discards a late response on group switch', async t => {
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const responded = Promise.withResolvers();
    const calls = [];
    const page = await open(t, 'chat', async (route, url) => {
      calls.push([url, route.request().headers()['x-mamage-unit-id']]);
      if (calls.length === 1) return route.fulfill({ status: 503, json: {} });
      entered.resolve();
      await reply.promise;
      try {
        await route.fulfill({ json: { status: 'succeeded', result: { plan: { questions: ['旧组结果'] } } } });
      } catch (error) {
        if (!/cancelled|closed|Invalid InterceptionId/i.test(error.message)) throw error;
      } finally { responded.resolve(); }
    });
    t.after(() => reply.resolve());
    await page.getByText('正在重新连接，原稿已保留').waitFor();
    await tick(page, 2000, true);
    await entered.promise;
    await page.getByRole('button', { name: '切组' }).evaluate(button => button.click());
    await page.locator('button[data-scope="2"]').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('group-2:chat')), null);
    await page.getByText('后台改稿中').waitFor({ state: 'detached' });
    reply.resolve();
    await responded.promise;
    assert.equal(await page.getByText('旧组结果').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.pollDelays()), []);
    assert.deepEqual(calls, Array(2).fill([`/api/wechat-compositions/revision/${requestId}`, '1']));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('group-1:chat')).pending.clientRequestId), requestId);
  });

  await t.test('only becoming visible wakes a background timer and an active read stays single', { timeout: 10000 }, async t => {
    let reads = 0;
    const resumed = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const page = await open(t, 'chat', async route => {
      if (++reads === 3) {
        resumed.resolve();
        await reply.promise;
      }
      return route.fulfill({ json: { status: 'running' } });
    });
    t.after(() => reply.resolve());
    await page.waitForFunction(() => window.pollDelays().includes(2000));
    const foregroundTimer = await page.evaluate(() => window.pollTimerIds());
    assert.deepEqual(await page.evaluate(() => {
      window.setFixtureHidden(false);
      window.setFixtureHidden(true);
      window.setFixtureHidden(true);
      return window.pollTimerIds();
    }), foregroundTimer);

    await tick(page, 2000, true);
    await page.waitForFunction(() => window.pollDelays().includes(10000));
    const backgroundTimer = await page.evaluate(() => window.pollTimerIds());
    assert.deepEqual(await page.evaluate(() => {
      window.setFixtureHidden(true);
      return window.pollTimerIds();
    }), backgroundTimer);
    assert.deepEqual(await page.evaluate(() => {
      window.setFixtureHidden(false);
      window.setFixtureHidden(false);
      return window.pollTimerIds();
    }), []);
    await resumed.promise;
    await page.evaluate(() => {
      window.setFixtureHidden(true);
      window.setFixtureHidden(false);
    });
    reply.resolve();
    await page.waitForFunction(() => window.pollDelays().includes(2000));
    assert.equal(reads, 3);
    assert.deepEqual(await page.evaluate(() => window.pollDelays()), [2000]);
  });

  await t.test('paragraph recovery skips hidden reads, tolerates a missing receipt and stops on failure', async t => {
    const calls = [];
    const page = await open(t, 'paragraph', (route, url) => {
      calls.push(url);
      return calls.length === 1
        ? route.fulfill({ status: 404, json: {} })
        : route.fulfill({ json: { status: 'failed', error: '局部改写未完成，原文已保留' } });
    });
    await tick(page, 2000, true);
    await page.waitForFunction(() => window.pollDelays().includes(10000));
    assert.equal(calls.length, 1);
    await page.evaluate(() => window.setFixtureHidden(false));
    await page.getByRole('button', { name: '重试提交' }).waitFor({ state: 'detached' });
    await page.waitForFunction(() => !localStorage.getItem('group-1:paragraph'));
    assert.equal(await page.getByText('局部改写未完成，原文已保留').count(), 1);
    assert.deepEqual(await page.evaluate(() => window.pollDelays()), []);
    assert.deepEqual(await page.evaluate(() => {
      window.setFixtureHidden(true);
      window.setFixtureHidden(false);
      return window.pollDelays();
    }), []);
    assert.deepEqual(calls, Array(2).fill(`/api/ai/news/rewrites/${requestId}`));
  });
});
