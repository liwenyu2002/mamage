const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://news-submission.fixture';
const scope = 'writer:7:11:press_release';
const chatKey = 'writer:7:11:article:chat';
const article = '学生参观校园。'.repeat(300) + '\n\n' + '随后举行讨论。'.repeat(300);

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-submission-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, rolldownOptions: { input } },
    plugins: [{
      name: 'news-submission-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import NewsDraftChat from './NewsDraftChat';
        import { startBatch } from './services/newsMatrixService';
        import { prepareNewsSubmission } from './utils/newsSubmission';
        const markdown = ${JSON.stringify(article)};
        const article = { title: '活动', markdown };
        const selection = { markdown, text: '学生参观校园。', uid: 'b-0', start: 0, end: 7 };
        const payload = { form: { sourceMaterial: markdown }, channels: ['press_release'], selectedPhotos: [{ id: 4 }] };
        window.prepare = prepareNewsSubmission;
        window.start = async ({ key, knownReceipt, confirm, change, acknowledge } = {}) => {
          window.confirmations = 0;
          const result = await startBatch(change ? { ...payload, writingRequirements: '保留原话' } : payload,
            { 'X-Mamage-Unit-Id': '11' }, key || '${scope}',
            { knownReceipt, confirmNew: () => { window.confirmations++; return confirm; } });
          if (acknowledge) await result.acknowledge();
          return result?.batchId ?? null;
        };
        if (location.search === '?chat') {
          createRoot(document.getElementById('root')).render(<NewsDraftChat article={article} selection={selection}
            storageKey="${chatKey}" />);
        }
      ` : null,
    }],
  });
  return {
    entry: '/' + output.find(file => file.isEntry).fileName,
    files: new Map(output.map(file => ['/' + file.fileName, file.code || file.source])),
  };
}

test('paid news submissions keep a durable, scoped request ID', { timeout: 25000 }, async t => {
  const assets = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function fixture(t, handle, search = '') {
    const context = await browser.newContext();
    t.after(() => context.close());
    await context.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="${assets.entry}"></script>` });
      if (assets.files.has(url.pathname)) return route.fulfill({
        contentType: 'application/javascript', body: assets.files.get(url.pathname),
      });
      return handle(route, url.pathname);
    });
    return async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      await page.goto(origin + search);
      await page.waitForFunction(() => window.start);
      return page;
    };
  }

  await t.test('lost response, simultaneous tabs and stale tabs after acknowledgement share one billable request', async t => {
    const jobs = new Map(), ids = [];
    const open = await fixture(t, route => {
      const id = route.request().postDataJSON().clientRequestId;
      ids.push(id);
      if (!jobs.has(id)) jobs.set(id, jobs.size + 1);
      if (ids.length === 1) return route.abort('internetdisconnected');
      return route.fulfill({ status: 202, json: {
        batchId: jobs.get(id), jobs: [{ jobId: jobs.get(id), channelKey: 'press_release' }],
      } });
    });
    const [a, b, c] = await Promise.all([open(), open(), open()]);
    await assert.rejects(a.evaluate(() => window.start()));
    assert.deepEqual(await Promise.all([
      b.evaluate(() => window.start({ acknowledge: true })),
      c.evaluate(() => window.start()),
    ]), [1, 1]);
    assert.equal(await a.evaluate(() => window.start()), 1);
    assert.equal(new Set(ids).size, 1);
    assert.equal(await b.evaluate(() => window.start({ knownReceipt: 1 })), null);
    assert.equal(await c.evaluate(() => window.start({ change: true })), null);
    assert.equal(jobs.size, 1);
    assert.equal(await b.evaluate(() => window.start({ knownReceipt: 1, confirm: true })), 2);
    assert.equal(await a.evaluate(() => window.start({ key: 'writer:8:11:press_release' })), 3);
    assert.equal(await a.evaluate(() => window.start({ key: 'writer:7:12:press_release' })), 4);
    assert.equal(jobs.size, 4);

    const records = await a.evaluate(async () => {
      const db = await new Promise(resolve => {
        const opening = indexedDB.open('mamage-ai-submissions', 1);
        opening.onsuccess = () => resolve(opening.result);
      });
      return new Promise(resolve => {
        const read = db.transaction('receipts').objectStore('receipts').getAll();
        read.onsuccess = () => { db.close(); resolve(read.result); };
      });
    });
    assert.doesNotMatch(JSON.stringify(records), /学生|sourceMaterial|channels|selectedPhotos/);
  });

  await t.test('first clicks race safely and a legacy retry retains its original expected version', async t => {
    const open = await fixture(t, route => route.abort());
    const [a, b] = await Promise.all([open(), open()]);
    const prepare = page => page.evaluate(() => window.prepare('scope:race', { source: '内容' }));
    const results = await Promise.all([prepare(a), prepare(b)]);
    assert.equal(results[0].clientRequestId, results[1].clientRequestId);
    assert.equal(results.filter(result => result.replay).length, 1);
    const old = await a.evaluate(() => {
      sessionStorage.setItem('mamage.news-submission.v1:scope:retry', JSON.stringify({
        fingerprint: 'af63ac4c86019afc', requestId: 'legacy-receipt', expectedRetryCount: 0,
      }));
      return window.prepare('scope:retry', 1, { expectedRetryCount: 4 });
    });
    assert.deepEqual(old, { clientRequestId: 'legacy-receipt', expectedRetryCount: 0, replay: true });
    assert.deepEqual(await b.evaluate(() => window.prepare('scope:retry', 1, { expectedRetryCount: 4 })), old);
  });

  await t.test('blocked shared storage stops before any batch POST', async t => {
    const posts = [];
    const open = await fixture(t, route => { posts.push(route.request().url()); return route.abort(); });
    const page = await open();
    await page.evaluate(() => { indexedDB.open = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
    await assert.rejects(page.evaluate(() => window.start()), /无法保存 AI 请求回执/);
    assert.deepEqual(posts, []);
  });

  await t.test('changing accounts while acquiring an intent stops before the POST', async t => {
    const posts = [];
    const open = await fixture(t, route => { posts.push(route.request().url()); return route.abort(); });
    const page = await open();
    await page.evaluate(() => {
      localStorage.setItem('mamage_jwt_token', 'fixture-account-7');
      const openDB = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...args) => {
        const opening = openDB(...args);
        opening.addEventListener('success', () => localStorage.setItem('mamage_jwt_token', 'fixture-account-8'), { once: true });
        return opening;
      };
    });
    await assert.rejects(page.evaluate(() => window.start()), /登录账号已切换/);
    assert.deepEqual(posts, []);
  });

  await t.test('long revision cannot POST with a full draft store and recovers a lost POST via its original ID', async t => {
    const posts = [], reads = [];
    let statusUnavailable = false;
    const open = await fixture(t, (route, url) => {
      if (route.request().method() === 'POST') {
        posts.push(route.request().postDataJSON());
        return route.abort('internetdisconnected');
      }
      reads.push(url);
      return statusUnavailable ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: { status: 'pending' } });
    }, '?chat');
    const page = await open();
    await page.evaluate(key => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (this === localStorage && name === key) throw new DOMException('full', 'QuotaExceededError');
        setItem.call(this, name, value);
      };
      window.allowDraftWrites = () => { Storage.prototype.setItem = setItem; };
    }, chatKey);
    const instruction = page.getByRole('textbox', { name: '改稿要求' });
    const send = page.getByRole('button', { name: '发送', exact: true });
    await instruction.fill('请润色这句话');
    await send.click();
    await page.getByText('无法保存改稿进度', { exact: false }).waitFor();
    assert.equal(await instruction.inputValue(), '请润色这句话');
    assert.equal(posts.length, 0);
    await page.evaluate(() => window.allowDraftWrites());
    await send.click();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pending, chatKey);
    await page.getByRole('button', { name: '重试改稿任务' }).waitFor();
    assert.equal(posts.length, 1);
    await page.reload();
    await page.getByText('后台改稿中').waitFor();
    statusUnavailable = true;
    const reopened = await open();
    await reopened.getByText('后台改稿中').waitFor();
    assert.equal(posts.length, 1);
    assert.ok(reads.length >= 1);
    assert.ok(reads.every(url => url.endsWith('/' + posts[0].clientRequestId)));

    const retry = reopened.getByRole('button', { name: '重试改稿任务' });
    await retry.waitFor();
    await retry.click();
    await retry.waitFor();
    assert.equal(posts.length, 2);
    assert.equal(posts[0].clientRequestId, posts[1].clientRequestId);
    reopened.once('dialog', dialog => dialog.dismiss());
    const newTask = reopened.getByRole('button', { name: '另发新任务' });
    await newTask.click();
    // Cancelling confirmation leaves the previous intent in place.
    await retry.waitFor();
    assert.equal(posts.length, 2);
    reopened.once('dialog', dialog => dialog.accept());
    await newTask.click();
    await retry.waitFor();
    assert.equal(posts.length, 3);
    assert.notEqual(posts[0].clientRequestId, posts[2].clientRequestId);
  });
});
