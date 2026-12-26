const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, root } = require('./serve-news-usability.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

// Shared only by the five standalone workbench tests. Fixture builds never read app config or .env.
async function openOfflineWorkbench(name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-' + name + '-'));
  let server, browser;
  async function close() {
    try {
      await browser?.close();
    } finally {
      try {
        if (server?.listening) {
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
        }
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  }
  try {
    const HtmlWebpackPlugin = require('html-webpack-plugin');
    await new Promise((resolve, reject) => require('webpack')({
      mode: 'development', context: root, devtool: false, cache: false,
      entry: './scripts/fixtures/news-usability.jsx',
      output: { path: directory, filename: 'main.js', publicPath: '/' },
      resolve: { extensions: ['.ts', '.tsx', '.js', '.jsx'] },
      module: { rules: [
        { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: 'babel-loader', options: {
          cwd: root, configFile: false, babelrc: false,
          presets: [['@babel/preset-react', { runtime: 'automatic' }], '@babel/preset-typescript'],
        } } },
        { test: /\.css$/, use: ({ resource }) => ['style-loader', 'css-loader',
          ...(resource === path.join(root, 'src/ui/liquidGlassKit.css') ? ['postcss-loader'] : [])] },
      ] },
      plugins: [new HtmlWebpackPlugin({ templateContent: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div></body></html>' })],
    }, (error, stats) => error || stats.hasErrors()
      ? reject(error || new Error(stats.toString({ all: false, errors: true }))) : resolve()));
    server = createServer({ syntheticImages: true, distDirectory: directory });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
      args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    async function newContext(options) {
      const context = await browser.newContext({ ...options, reducedMotion: 'reduce', serviceWorkers: 'block' });
      context.setDefaultTimeout(10000);
      await context.route('**/*', route =>
        new URL(route.request().url()).origin === base ? route.continue() : route.abort('blockedbyclient'));
      return context;
    }
    return { base, newContext, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function afterLayout(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function main() {
  const { base, newContext, close } = await openOfflineWorkbench('news-draft-setup');
  try {
    for (const width of [1440, 390]) {
      const context = await newContext({ viewport: { width, height: 1000 } });
      try {
        await context.addInitScript(() => {
          localStorage.setItem('mamage.wechat.content-template-job:900003:900003', JSON.stringify({
            pending: { clientRequestId: 'older-pending-template-request', material: '旧的材料' },
          }));
          const nativeFetch = window.fetch;
          // The fixture handles API requests in its fetch shim, before Playwright can see them.
          Object.defineProperty(window, 'fetch', {
            configurable: true,
            get: () => nativeFetch,
            set(mockFetch) {
              Object.defineProperty(window, 'fetch', { configurable: true, writable: true, value(input, options) {
                const pathname = new URL(String(input), location.origin).pathname;
                if (/\/api\/wechat-compositions\/content-template(?:\/|$)/.test(pathname)) {
                  const calls = JSON.parse(sessionStorage.getItem('qa-structure-calls') || '[]');
                  sessionStorage.setItem('qa-structure-calls', JSON.stringify([...calls, pathname]));
                }
                return mockFetch.call(this, input, options);
              } });
            },
          });
        });
        const page = await context.newPage(), errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(`${base}/?channel=wechat`);
        const material = page.getByRole('textbox', { name: '详细信息补充', exact: true });
        await material.waitFor();
        assert.equal(await page.getByRole('button', { name: 'AI 生成结构', exact: true }).count(), 0);
        assert.equal(await page.getByRole('button', { name: '采用结构', exact: true }).count(), 0);
        assert.equal(await page.getByRole('checkbox', { name: '预留初审、终审署名' }).isVisible(), false);
        const choices = page.locator('.news-draft-choices');
        assert.equal(await choices.getByRole('button', { name: '选择参考文章' }).count(), 1);
        assert.equal(await choices.getByRole('combobox', { name: '文章类型', exact: true }).count(), 1);
        await choices.getByRole('button', { name: '选择参考文章' }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: '选择参考文章' });
        await dialog.locator('input[type=checkbox]:not(:disabled)').first().check();
        await dialog.getByRole('button', { name: '使用参考', exact: true }).click();
        await choices.getByRole('combobox', { name: '文章类型', exact: true }).click();
        await page.getByRole('option', { name: '讲座交流', exact: true }).click();
        await material.fill('青禾实验中学10月25日在报告厅举行人工智能主题交流，同学展示了项目，教师现场点评。只写已确认内容，不编人数和发言。');
        const draftKey = 'mamage.aiNewsWriter.draft.v2:900003:900003';
        await page.waitForFunction(key => {
          const form = JSON.parse(localStorage.getItem(key) || '{}').formValues;
          return form?.contentTemplate === 'lecture' && form?.monitorReferences?.length === 1 && form?.sourceMaterial?.includes('青禾实验中学');
        }, draftKey);
        await page.reload();
        await choices.getByRole('combobox', { name: '文章类型', exact: true }).getByText('讲座交流', { exact: true }).waitFor();
        assert.match(await material.inputValue(), /青禾实验中学/);
        await afterLayout(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).waitFor({ timeout: 90000 });
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').batchStatus === 'succeeded', draftKey, { timeout: 90000 });
        const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftKey);
        const submitted = await page.evaluate(() => JSON.parse(localStorage.getItem('news-usability-fixture:900003:900003')).payload);
        assert.equal(submitted.form.contentTemplate, 'lecture');
        assert.equal(submitted.form.monitorReferences.length, 1);
        assert.match(submitted.referenceArticle, /写法综述/);
        assert.ok(saved.channelContent.wechat_article.markdownText.trim());
        const structureRequests = await page.evaluate(() => JSON.parse(sessionStorage.getItem('qa-structure-calls') || '[]'));
        assert.deepEqual(structureRequests, [], 'neither a new nor old structure job is submitted or polled');
        assert.deepEqual(errors, []);
        console.log(JSON.stringify({ width, liveBackend: false, twoChoices: true, refreshPreserved: true, generated: true, noStructureTask: true }));
      } finally { await context.close(); }
    }
  } finally { await close(); }
}
module.exports = { openOfflineWorkbench, afterLayout };
if (require.main === module) main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
