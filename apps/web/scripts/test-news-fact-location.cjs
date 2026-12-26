const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const webpack = require('webpack');
const { chromium } = createRequire(path.join(__dirname, '../../server/package.json'))('playwright');

async function build(directory) {
  const compiler = webpack({
    context: path.resolve(__dirname, '..'),
    mode: 'development',
    entry: './scripts/fixtures/news-fact-location.jsx',
    output: { path: directory, filename: 'fixture.js' },
    devtool: false,
    resolve: { extensions: ['.js', '.jsx', '.ts', '.tsx'] },
    module: { rules: [
      { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: 'babel-loader',
        options: { cwd: path.resolve(__dirname, '..'), babelrc: false, configFile: false,
          presets: [['@babel/preset-react', { runtime: 'automatic' }], '@babel/preset-typescript'] } } },
      { test: /\.css$/, use: ['style-loader', 'css-loader'] },
    ] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => {
    const failure = error || (stats.hasErrors() && Error(stats.toString({ all: false, errors: true })));
    compiler.close(closeError => failure || closeError ? reject(failure || closeError) : resolve());
  }));
}

async function run() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-news-fact-'));
  let browser;
  try {
    await build(directory);
    browser = await chromium.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === 'http://news-fixture.test/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="/fixture.js"></script>' });
      if (url === 'http://news-fixture.test/fixture.js') return route.fulfill({ path: path.join(directory, 'fixture.js') });
      return route.abort();
    });
    await page.goto('http://news-fixture.test/');
    await page.getByRole('region', { name: '稿件核对' }).waitFor();
    const locate = async name => {
      const item = page.locator('.news-fact-review li').filter({ hasText: name });
      try { await item.getByRole('button', { name: '定位原文' }).click(); }
      catch (error) { throw Error(await page.locator('.news-fact-review').innerText(), { cause: error }); }
    };
    const selection = () => page.evaluate(() => {
      const selected = getSelection();
      return [selected.toString(), selected.anchorNode?.parentElement.closest('[aria-label]')?.getAttribute('aria-label')];
    });
    await locate('核对第二处人数');
    assert.deepEqual(await selection(), ['12人', '正文段落 2']);
    await page.keyboard.press('ArrowRight');
    await locate('核对第二处人数');
    assert.deepEqual(await selection(), ['12人', '正文段落 2'], '同一核对项可以再次定位');

    await locate('核对图说');
    assert.deepEqual(await selection(), ['校长发言', '图片说明']);
    await locate('核对独立标题');
    const title = page.getByRole('textbox', { name: '稿件标题', exact: true });
    assert.deepEqual(await title.evaluate(field => [document.activeElement === field, field.value.slice(field.selectionStart, field.selectionEnd)]),
      [true, '校运会']);

    await locate('命中禁用词');
    assert.deepEqual(await selection(), ['禁用词', '正文段落 2']);
    await locate('重复人数缺少上下文');
    const status = page.locator('.news-article-editor').getByRole('status');
    await status.getByText('无法在当前稿件中唯一定位原文', { exact: false }).waitFor();
    await locate('材料中为「报告厅」');
    await status.getByText('无法在当前稿件中唯一定位原文', { exact: false }).waitFor();
    await page.getByRole('button', { name: '切换到带标题稿件' }).click();
    assert.deepEqual(await selection(), ['新稿标题', '稿件标题']);
    await page.getByText('在标题末尾按回车，再输入或粘贴正文。', { exact: true }).waitFor();
    assert.equal(await page.getByTestId('edits').textContent(), '0');
    await page.waitForTimeout(150);
    assert.equal(await page.getByTestId('selections').textContent(), '0');
    assert.equal(await status.textContent(), '');

    await page.getByRole('button', { name: '清空稿件' }).click();
    const hint = page.getByText('在正文段落输入或粘贴文字。', { exact: true });
    await hint.waitFor();
    const paragraph = page.getByRole('textbox', { name: '正文段落 1', exact: true });
    assert.equal(await paragraph.getAttribute('aria-describedby'), await hint.getAttribute('id'));
    await paragraph.click();
    await paragraph.evaluate(node => {
      const data = new DataTransfer();
      data.setData('text/plain', '粘贴第一段\n粘贴第二段');
      node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    assert.equal(await paragraph.textContent(), '粘贴第一段');
    assert.equal(await page.getByRole('textbox', { name: '正文段落 2', exact: true }).textContent(), '粘贴第二段');
    assert.equal(await hint.count(), 0);
    const modifier = await page.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control');
    await page.keyboard.press(modifier + '+z');
    assert.equal(await page.getByTestId('undos').textContent(), '1');
    assert.deepEqual(errors, []);
    console.log('PASS 定位正文、图说、两类标题、禁用词，覆盖歧义提示、重复定位与空稿粘贴撤销');
  } finally {
    await browser?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
