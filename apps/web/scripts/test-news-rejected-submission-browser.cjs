const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://news-rejected-submission.fixture';

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-rejected-submission-fixture.js');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, rolldownOptions: { input } },
    plugins: [{
      name: 'news-rejected-submission-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import { startBatch } from './services/newsMatrixService';
        window.submit = async ({ material = '原材料', confirm = false, acknowledge = true, knownReceipt } = {}) => {
          let confirmations = 0;
          try {
            const receipt = await startBatch({ form: { sourceMaterial: material }, channels: ['press_release'] },
              { 'X-Mamage-Unit-Id': '11' }, 'writer:7:11:press_release',
              { knownReceipt, confirmNew: () => { confirmations++; return confirm; } });
            if (receipt && acknowledge) await receipt.acknowledge();
            return { confirmations, batchId: receipt?.batchId ?? null, replay: receipt?.replay };
          } catch (error) {
            return { confirmations, status: error.status, message: error.message };
          }
        };
      ` : null,
    }],
  });
  return { entry: '/' + output.find(file => file.isEntry).fileName,
    files: new Map(output.map(file => ['/' + file.fileName, file.code || file.source])) };
}

test('a definitive batch rejection permits same-ID correction only', { timeout: 20000 }, async t => {
  const assets = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function fixture(t, decide) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const posts = [], paid = new Map();
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
        body: `<!doctype html><meta charset="utf-8"><script type="module" src="${assets.entry}"></script>` });
      if (assets.files.has(url.pathname)) return route.fulfill({
        contentType: 'application/javascript', body: assets.files.get(url.pathname),
      });
      if (url.pathname !== '/api/ai/news/generate/batch' || request.method() !== 'POST') return route.abort();
      const payload = request.postDataJSON();
      const post = { id: payload.clientRequestId, material: payload.form.sourceMaterial };
      posts.push(post);
      const admit = () => {
        if (!paid.has(post.id)) paid.set(post.id, { batchId: paid.size + 1, material: post.material });
        const existing = paid.get(post.id);
        if (existing.material !== post.material) return route.fulfill({ status: 409, json: { message: '请求编号已用于另一份写稿请求' } });
        return route.fulfill({ status: 202, json: {
          batchId: existing.batchId, jobs: [{ jobId: existing.batchId, channelKey: 'press_release' }],
        } });
      };
      return decide({ route, admit, posts, paid });
    });
    return { posts, paid, async open() {
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      await page.goto(origin);
      await page.waitForFunction(() => window.submit);
      return page;
    } };
  }

  for (const [status, code] of [[422, undefined], [429, 4290]]) {
    await t.test(`correcting ${status} after reload, with concurrent tabs, uses one paid ID`, async t => {
      const testCase = await fixture(t, ({ route, admit, posts }) => posts.length === 1
        ? route.fulfill({ status, json: { code, message: '明确未入队' } }) : admit());
      const { posts, paid } = testCase;
      const a = await testCase.open();
      assert.equal((await a.evaluate(() => window.submit())).status, status);
      assert.equal(paid.size, 0);
      await a.reload();
      await a.waitForFunction(() => window.submit);
      const b = await testCase.open();
      const results = await Promise.all([a, b].map(page => page.evaluate(() => window.submit({ material: '补充材料' }))));
      assert.ok(results.every(result => result.batchId === 1 && result.confirmations === 0));
      assert.equal(new Set(posts.map(post => post.id)).size, 1);
      assert.equal(paid.size, 1);
      assert.equal((await b.evaluate(() => window.submit({ material: '另发新稿', knownReceipt: 1 }))).confirmations, 1);
      assert.equal(posts.length, 3);
    });
  }

  await t.test('after a competing original commits, corrected input gets 409 and the original still recovers', async t => {
    const first = Promise.withResolvers(), second = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    const testCase = await fixture(t, async ({ route, admit, posts, paid }) => {
      if (posts.length === 1) {
        first.resolve();
        await second.promise;
        return route.fulfill({ status: 422, json: { message: '明确未入队' } });
      }
      if (posts.length === 2) {
        paid.set(posts[1].id, { batchId: 1, material: posts[1].material });
        second.resolve();
        await release.promise;
        return route.abort('internetdisconnected');
      }
      return admit();
    });
    const [a, b] = await Promise.all([testCase.open(), testCase.open()]);
    const rejected = a.evaluate(() => window.submit());
    await first.promise;
    const lost = b.evaluate(() => window.submit());
    assert.equal((await rejected).status, 422);
    const conflict = await a.evaluate(() => window.submit({ material: '补充材料' }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.confirmations, 0);
    assert.match(conflict.message, /核对原任务/);
    release.resolve();
    await lost;
    const replay = await a.evaluate(() => window.submit());
    assert.deepEqual(replay, { batchId: 1, confirmations: 0, replay: true });
    assert.equal(new Set(testCase.posts.map(post => post.id)).size, 1);
    assert.equal(testCase.paid.size, 1);
  });

  await t.test('a late failure cannot reopen a newer same-ID binding', async t => {
    const first = Promise.withResolvers(), correction = Promise.withResolvers();
    const releaseOld = Promise.withResolvers(), releaseCorrection = Promise.withResolvers();
    t.after(() => { releaseOld.resolve(); releaseCorrection.resolve(); });
    const testCase = await fixture(t, async ({ route, admit, posts }) => {
      if (posts.length === 1) {
        first.resolve();
        await releaseOld.promise;
        return route.fulfill({ status: 422, json: { message: '较晚的拒绝' } });
      }
      if (posts.length === 2) return route.fulfill({ status: 422, json: { message: '明确未入队' } });
      correction.resolve();
      await releaseCorrection.promise;
      return admit();
    });
    const [a, b] = await Promise.all([testCase.open(), testCase.open()]);
    const late = a.evaluate(() => window.submit());
    await first.promise;
    assert.equal((await b.evaluate(() => window.submit())).status, 422);
    const pending = b.evaluate(() => window.submit({ material: '补充材料' }));
    await correction.promise;
    releaseOld.resolve();
    assert.equal((await late).status, 422);
    const newIntent = await a.evaluate(() => window.submit({ material: '又换材料' }));
    assert.equal(newIntent.confirmations, 1);
    assert.equal(testCase.posts.length, 3);
    releaseCorrection.resolve();
    assert.equal((await pending).batchId, 1);
    assert.equal(testCase.paid.size, 1);
  });

  for (const status of [429, 409, 502, 'offline']) {
    await t.test(`${status} without proof of rejection still requires confirmation for changed input`, async t => {
      const testCase = await fixture(t, ({ route, admit, posts }) => {
        if (posts.length > 1) return admit();
        return status === 'offline' ? route.abort('internetdisconnected')
          : route.fulfill({ status, json: { message: '暂未确认' } });
      });
      const page = await testCase.open();
      await page.evaluate(() => window.submit());
      const changed = await page.evaluate(() => window.submit({ material: '补充材料' }));
      assert.equal(changed.confirmations, 1);
      assert.equal(changed.batchId, null);
      assert.equal(testCase.posts.length, 1);
    });
  }
});
