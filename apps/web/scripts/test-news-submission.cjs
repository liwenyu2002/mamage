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
        import { completeNewsSubmission, prepareNewsSubmission } from './utils/newsSubmission';
        const markdown = ${JSON.stringify(article)};
        const article = { title: '活动', markdown };
        const selection = { markdown, text: '学生参观校园。', uid: 'b-0', start: 0, end: 7 };
        const payload = { form: { sourceMaterial: markdown }, channels: ['press_release'], selectedPhotos: [{ id: 4 }] };
        window.prepare = prepareNewsSubmission;
        window.complete = completeNewsSubmission;
        window.start = async ({ key, knownReceipt, confirm, change, acknowledge } = {}) => {
          window.confirmations = 0;
          const result = await startBatch(change ? { ...payload, writingRequirements: '保留原话' } : payload,
            { 'X-Mamage-Unit-Id': '11' }, key || '${scope}',
            { knownReceipt, confirmNew: () => { window.confirmations++; return confirm; } });
          if (acknowledge) await result.acknowledge();
          return result?.batchId ?? null;
        };
        if (location.search === '?chat') {
          function Draft() {
            const [draft, setDraft] = React.useState(article);
            return <>
              <input aria-label="稿件标题" value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
              <textarea aria-label="稿件正文" value={draft.markdown} onChange={e => setDraft({ ...draft, markdown: e.target.value })} />
              <NewsDraftChat article={draft} selection={selection} storageKey="${chatKey}"
                onApply={({ title, markdown }) => setDraft({ title, markdown })} />
            </>;
          }
          createRoot(document.getElementById('root')).render(<Draft />);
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
    assert.equal(await a.evaluate(() => JSON.parse(sessionStorage.getItem('mamage.news-submission.v1:scope:retry')).requestId),
      old.clientRequestId);
  });

  await t.test('blocked shared storage stops before any batch POST', async t => {
    const posts = [];
    const open = await fixture(t, route => { posts.push(route.request().url()); return route.abort(); });
    const page = await open();
    await page.evaluate(() => { indexedDB.open = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
    await assert.rejects(page.evaluate(() => window.start()), /无法保存 AI 请求回执/);
    assert.deepEqual(posts, []);
  });

  await t.test('a blocked open releases a late connection without starting a transaction', async t => {
    const open = await fixture(t, route => route.abort());
    const [a, b] = await Promise.all([open(), open()]);
    const original = await b.evaluate(() => window.prepare('scope:existing', { source: '原稿' }));
    await a.evaluate(() => {
      const openDB = indexedDB.open.bind(indexedDB);
      window.calls = { close: 0, transaction: 0 };
      indexedDB.open = (...args) => {
        const request = openDB(...args);
        const delayed = {};
        request.onsuccess = () => {
          const db = request.result;
          const close = db.close.bind(db), transaction = db.transaction.bind(db);
          db.close = () => { window.calls.close++; close(); };
          db.transaction = (...params) => { window.calls.transaction++; return transaction(...params); };
          delayed.result = db;
          window.deliverOpen = () => delayed.onsuccess();
          delayed.onblocked();
        };
        return delayed;
      };
      window.prepare('scope:existing', { source: '其他文字' }, { confirmNew: () => true })
        .catch(error => { window.errorMessage = error.message; });
    });
    await a.waitForFunction(() => window.errorMessage);
    assert.match(await a.evaluate(() => window.errorMessage), /无法保存 AI 请求回执/);
    await a.evaluate(() => window.deliverOpen());
    assert.deepEqual(await a.evaluate(() => window.calls), { close: 1, transaction: 0 });
    const reopened = await b.evaluate(() => window.prepare('scope:existing', { source: '原稿' }));
    assert.equal(reopened.clientRequestId, original.clientRequestId);
  });

  await t.test('disposing an open request aborts a late database upgrade', async t => {
    const open = await fixture(t, route => route.abort());
    const a = await open();
    await a.evaluate(() => {
      const controller = new AbortController();
      const openDB = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...args) => {
        const request = openDB(...args);
        const delayed = {};
        request.onupgradeneeded = () => {
          delayed.result = request.result;
          delayed.transaction = request.transaction;
          controller.abort();
          delayed.onupgradeneeded();
        };
        request.onerror = () => { window.upgradeError = request.error.name; delayed.onerror(); };
        request.onsuccess = () => { delayed.result = request.result; delayed.onsuccess(); };
        return delayed;
      };
      window.prepare('scope:cancelled-upgrade', '原稿', { signal: controller.signal })
        .catch(error => { window.errorMessage = error.message; });
    });
    await a.waitForFunction(() => window.errorMessage && window.upgradeError);
    assert.equal(await a.evaluate(() => window.upgradeError), 'AbortError');
    const b = await open();
    assert.equal((await b.evaluate(() => window.prepare('scope:cancelled-upgrade', '原稿'))).replay, false);
  });

  await t.test('transaction setup and quota failures settle without replacing a durable receipt', async t => {
    const posts = [];
    const open = await fixture(t, route => { posts.push(route.request().url()); return route.abort(); });
    const [a, b] = await Promise.all([open(), open()]);
    const original = await b.evaluate(key => window.prepare(key, { source: '原稿' }), scope);
    for (const failure of ['transaction', 'readonly', 'put', 'abort']) {
      await a.evaluate(({ failure, key }) => {
        const transaction = IDBDatabase.prototype.transaction;
        const put = IDBObjectStore.prototype.put;
        IDBDatabase.prototype.transaction = function (stores, mode, options) {
          if (failure === 'transaction') throw new DOMException('closed', 'InvalidStateError');
          return transaction.call(this, stores, failure === 'readonly' ? 'readonly' : mode, options);
        };
        IDBObjectStore.prototype.put = function (...args) {
          if (failure === 'put') throw new DOMException('full', 'QuotaExceededError');
          const request = put.apply(this, args);
          if (failure === 'abort') this.transaction.abort();
          return request;
        };
        window.errorMessage = '';
        window.start({ key, change: true, confirm: true }).catch(error => {
          window.errorMessage = error.message;
        }).finally(() => {
          IDBDatabase.prototype.transaction = transaction;
          IDBObjectStore.prototype.put = put;
        });
      }, { failure, key: scope });
      await a.waitForFunction(() => window.errorMessage);
      assert.match(await a.evaluate(() => window.errorMessage), /无法保存 AI 请求回执/);
      assert.equal((await b.evaluate(key => window.prepare(key, { source: '原稿' }), scope)).clientRequestId,
        original.clientRequestId);
    }
    assert.deepEqual(posts, []);
  });

  await t.test('page exit and explicit disposal abort fresh writes while preserving both drafts and prior receipts', async t => {
    const open = await fixture(t, route => route.abort());
    const [a, b] = await Promise.all([open(), open()]);
    const original = await b.evaluate(async key => {
      localStorage.setItem(key, JSON.stringify({ pending: { clientRequestId: 'old-chat-receipt', source: '用户原稿' } }));
      return window.prepare('scope:paid', { source: '原稿' });
    }, chatKey);
    for (const disposal of ['pagehide', 'signal']) {
      await a.evaluate(disposal => {
        const put = IDBObjectStore.prototype.put;
        const controller = new AbortController();
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args);
          if (disposal === 'pagehide') window.dispatchEvent(new Event('pagehide'));
          else controller.abort();
          return request;
        };
        window.errorMessage = '';
        window.prepare('scope:paid', { source: '更换材料' }, {
          confirmNew: () => true, signal: controller.signal,
        }).catch(error => { window.errorMessage = error.message; }).finally(() => {
          IDBObjectStore.prototype.put = put;
        });
      }, disposal);
      await a.waitForFunction(() => window.errorMessage);
      assert.match(await a.evaluate(() => window.errorMessage), /无法保存 AI 请求回执/);
      await a.goto(origin + '/other-page');
      await a.waitForFunction(() => window.prepare);
      const state = await b.evaluate(async key => ({
        chat: JSON.parse(localStorage.getItem(key)),
        paid: await window.prepare('scope:paid', { source: '原稿' }),
      }), chatKey);
      assert.equal(state.paid.clientRequestId, original.clientRequestId);
      assert.deepEqual(state.chat, { pending: { clientRequestId: 'old-chat-receipt', source: '用户原稿' } });
    }
  });

  await t.test('a late acknowledgement cannot mark a different request or account as completed', async t => {
    const open = await fixture(t, route => route.abort());
    const [a, b] = await Promise.all([open(), open()]);
    const old = await a.evaluate(() => window.prepare('scope:account-7', '原稿'));
    const newer = await b.evaluate(() => window.prepare('scope:account-7', '修改', { confirmNew: () => true }));
    const other = await b.evaluate(() => window.prepare('scope:account-8', '修改'));
    await assert.rejects(b.evaluate(id => window.complete('scope:account-7', id, { source: '全文' }),
      newer.clientRequestId), /无法保存 AI 请求回执/);
    await a.evaluate(({ old, newer }) => Promise.all([
      window.complete('scope:account-7', old, 1), window.complete('scope:account-8', newer, 1),
    ]), { old: old.clientRequestId, newer: newer.clientRequestId });
    for (const [key, expected] of [['scope:account-7', newer], ['scope:account-8', other]]) {
      assert.equal((await b.evaluate(key => window.prepare(key, '修改', { knownReceipt: 1 }), key)).clientRequestId,
        expected.clientRequestId);
    }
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

  await t.test('a pending revision survives whitespace edits until the exact manuscript is restored', async t => {
    const reply = Promise.withResolvers();
    let plan;
    const open = await fixture(t, async route => {
      if (route.request().method() === 'POST') {
        plan = route.request().postDataJSON().source;
        plan.blocks[0].text = plan.blocks[0].text.replace('学生参观校园。', '学生走进校园。');
        return route.fulfill({ status: 202, json: {} });
      }
      await reply.promise;
      return route.fulfill({ json: { status: 'succeeded', result: { plan } } });
    }, '?chat');
    const page = await open();
    const title = page.getByLabel('稿件标题'), body = page.getByLabel('稿件正文');
    const resume = page.getByRole('button', { name: '查看修改建议' });
    const apply = page.getByRole('button', { name: '采用修改' });
    const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).proposal?.markdown, chatKey);
    await page.getByRole('button', { name: '润色', exact: true }).click();
    await page.getByText('后台改稿中').waitFor();
    await page.keyboard.press('Escape');
    await title.fill('活动 ');
    reply.resolve();
    await resume.click();
    assert.equal(await apply.isDisabled(), true, 'a trailing title space prevents adoption');
    assert.equal(await title.inputValue(), '活动 ');
    assert.equal(await body.inputValue(), article);
    const revised = article.replace('学生参观校园。', '学生走进校园。') + '\n';
    assert.equal(await saved(), revised);

    await page.keyboard.press('Escape');
    await title.fill('活动');
    await body.fill(article + ' ');
    await resume.click();
    assert.equal(await apply.isDisabled(), true, 'a trailing body space also prevents adoption');
    assert.equal(await body.inputValue(), article + ' ');
    assert.equal(await saved(), revised);

    await page.keyboard.press('Escape');
    await body.fill(article);
    await resume.click();
    await apply.click();
    assert.equal(await body.inputValue(), revised);
    assert.equal(await saved(), undefined);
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
