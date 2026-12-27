const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createServer, output, root } = require('./serve-news-usability.cjs');
const { composePinyin, assertRange } = require('./test-news-editor-selection.cjs');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const draftRoot = 'mamage.aiNewsWriter.draft.v2:900003:900003';
const pressKey = draftRoot + ':press_release';
const layoutRoot = 'wechat-composer-draft.v2:900003:900003:ai';
const workflowRoot = 'mamage.wechat.workflow.v1:900003:900003';

function fixtureURL(base, params = {}) {
  const url = new URL(base);
  url.search = new URLSearchParams({ fixture: 'usability', ...params });
  return url.href;
}

async function newOfflineContext(browser, base, options = {}, insecureOrigin) {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
  const blocked = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    if (insecureOrigin && url.origin === insecureOrigin) {
      const response = await route.fetch({ url: new URL(url.pathname + url.search, base).href, maxRedirects: 0 });
      return route.fulfill({ response });
    }
    blocked.push(url.origin + url.pathname);
    return route.abort('blockedbyclient');
  });
  return { context, blocked };
}

async function confirmNewUsage(page, action) {
  const confirmation = page.waitForEvent('dialog').then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    assert.match(message, /新任务会另计用量/);
  });
  await Promise.all([confirmation, action()]);
}

async function waitForRevisionRequest(page, instruction) {
  const request = await page.waitForFunction(instruction => Object.keys(localStorage)
    .filter(key => key.includes(':revision:'))
    .map(key => JSON.parse(localStorage.getItem(key)).payload)
    .find(payload => payload.instruction === instruction), instruction);
  return request.jsonValue();
}

async function activeArticle(page) {
  const handle = await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)), workflowRoot + ':active-article');
  return handle.jsonValue();
}

async function sendToWechat(page) {
  await page.getByRole('button', { name: '转到其他平台', exact: true }).click();
  await page.getByRole('dialog', { name: '选一个编辑台' }).getByRole('button', { name: '公众号推文', exact: true }).click();
  const handoff = page.getByRole('dialog', { name: '取用新闻稿稿件' });
  await handoff.waitFor();
  return handoff;
}
const textValue = locator => locator.evaluate(element => 'value' in element ? element.value : element.textContent);

async function selectText(page, first, start, last = first, end = start) {
  await first.scrollIntoViewIfNeeded();
  const a = await first.elementHandle(), b = await last.elementHandle();
  await page.evaluate(({ a, b, start, end }) => {
    a.closest('.ProseMirror').focus({ preventScroll: true });
    const range = document.createRange(); range.setStart(a.firstChild || a, start); range.setEnd(b.firstChild || b, end);
    const native = getSelection(); native.removeAllRanges(); native.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, { a, b, start, end });
  await page.waitForTimeout(180);
  await page.keyboard.press('Shift');
  if (first === last && start === end) await openBlockAI(page, first);
  else await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).waitFor();
}

async function openBlockAI(page, block) {
  const index = Number(await block.getAttribute('data-news-index'));
  const handle = page.getByRole('button', { name: `编辑第 ${index + 1} 个内容块`, exact: true });
  await handle.hover(); await handle.click();
  await page.getByRole('dialog', { name: '段落操作', exact: true }).getByRole('button', { name: 'AI 辅助', exact: true }).click();
  await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).waitFor();
}

async function resumeAi(page) {
  const dialog = page.getByRole('dialog', { name: 'AI 就地改稿', exact: true });
  const resume = page.getByRole('button', { name: /^(查看修改建议|AI 修改中|补充材料)$/ });
  // Reload can finish before the editor restores an open dialog or a collapsed task.
  await dialog.or(resume).waitFor();
  if (!await dialog.isVisible()) await resume.click();
  await dialog.waitFor();
}

async function waitForTitle(page, value) {
  await page.waitForFunction(value => {
    const field = [...document.querySelectorAll('[aria-label="稿件标题"]')].find(element => element.offsetParent !== null);
    return field && ('value' in field ? field.value : field.textContent) === value;
  }, value);
}

async function seedDraftOnReload(page, key, draft) {
  const marker = `news-qa-seed-${Date.now()}-${Math.random()}`;
  await page.addInitScript(({ key, draft, marker }) => {
    if (sessionStorage.getItem(marker)) return;
    localStorage.setItem(key, JSON.stringify(draft)); sessionStorage.setItem(marker, '1');
  }, { key, draft, marker });
  await page.reload();
}

// Playwright times out the download event and element lookup, but not path() or decode().
async function waitForMedia(stage, operation) {
  const timeoutMs = 9000;
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`等待${stage}超时（${timeoutMs} ms）`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function verifyDraftImagePack(browser, base) {
  const { context, blocked } = await newOfflineContext(browser, base, { permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'offline-image-pack'));
    page.setDefaultTimeout(9000);
    await page.goto(fixtureURL(base, { channel: 'wechat' }));
    const src = id => `/__news-qa/images/${id}.jpg`;
    const photos = [1681, 1682, 1683].map(id => ({ id, url: src(id) }));
    const markdownText = [
      '![末张提前](PHOTO:1683)',
      `<div><img alt="三名学生在展板前交流" src="${src(1685)}"> <em>学生展示课程作品</em></div>`,
      `<div><img src="${src(1682)}"><em>预告</em>：活动将在本周五继续。</div>`,
      '![再次出现](PHOTO:1683)',
      '```md\n![示例](PHOTO:1681)\n```',
    ].join('\n\n');
    const seed = text => seedDraftOnReload(page, draftRoot, {
      channelContent: { wechat_article: { title: '编辑选图', markdownText: text, photos } },
      selectedPhotos: photos, selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
      formValues: { sourceMaterial: '活动现场记录' },
    });
    // A signed thumbnail may already have expired when a saved draft is opened.
    const stale = '/api/image/uploads/1683.jpg?ma=expired';
    const thumb = photos[2].url;
    photos[2].url = stale;
    await seed(markdownText);
    photos[2].url = thumb;
    await page.evaluate(source => {
      const fetch = window.fetch;
      window.packReads = [];
      window.fetch = async (url, options = {}) => {
        if (url === '/api/photos/delivery-sources') {
          window.packReads.push(JSON.parse(options.body).photoIds);
          return Response.json({ items: [{ id: 1683, url: '/api/image/uploads/1683.jpg?ma=fresh&original=1' }] });
        }
        if (url.includes('/api/image/uploads/1683.jpg')) {
          window.packReads.push(url);
          if (url === '/api/image/uploads/1683.jpg?ma=fresh') {
            if (window.holdImagePack) return new Promise((_, reject) => {
              options.signal.addEventListener('abort', () => {
                window.cancelledPhotoRead = true;
                reject(options.signal.reason);
              }, { once: true });
            });
            return fetch(source, options);
          }
          return new Response('', { status: 403 });
        }
        return fetch(url, options);
      };
    }, thumb);
    const source = page.locator('details.news-source-editor');
    await source.locator('summary').click();
    await source.getByRole('button', { name: '复制 HTML', exact: true }).click();
    await page.getByText('已复制为 HTML', { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    await page.getByRole('tab', { name: '预览', exact: true }).click();
    const article = page.locator('.news-article-preview > div').first();
    assert.equal(await article.innerHTML(), copied, 'HTML export preserves the current preview and its image URLs');
    assert.equal(await article.locator('figure').nth(1).locator('figcaption').innerText(), '学生展示课程作品');
    assert.equal(await article.locator('figure').nth(1).locator('img').getAttribute('alt'), '三名学生在展板前交流');
    assert.equal(await article.locator('figure').nth(2).locator('figcaption').count(), 0);
    assert.equal(await article.locator('em').innerText(), '预告');
    assert.ok((await article.innerText()).includes('活动将在本周五继续。'));
    const webp = await createRequire(path.join(root, '../server/package.json'))('sharp')({
      create: { width: 6, height: 5, channels: 3, background: '#80af95' },
    }).webp().toBuffer();
    await page.route(base + src(1685), route => route.fulfill({ contentType: 'image/webp', body: webp }));
    const downloads = [];
    page.on('download', file => downloads.push(file));
    const pack = page.getByRole('button', { name: '图片包', exact: true });
    await page.evaluate(() => { window.holdImagePack = true; });
    await pack.click();
    const cancel = page.getByRole('button', { name: '取消打包 2/4', exact: true });
    await cancel.waitFor();
    // Moving from the preview back to the draft keeps the same in-flight archive visible.
    await page.getByRole('tab', { name: '编辑', exact: true }).click();
    await cancel.click();
    await page.waitForFunction(() => window.cancelledPhotoRead);
    await page.getByRole('tab', { name: '预览', exact: true }).click();
    await pack.waitFor();
    assert.equal(downloads.length, 0);
    await page.evaluate(() => { window.holdImagePack = false; window.packReads = []; });
    const [downloaded] = await Promise.all([
      page.waitForEvent('download'),
      pack.evaluate(el => { el.click(); el.click(); }),
      page.getByText('已打包 4 张图片，按正文顺序编号', { exact: true }).waitFor(),
    ]);
    assert.equal(downloaded.suggestedFilename(), '编辑选图-图片.zip');
    assert.deepEqual(await page.evaluate(() => window.packReads), [
      [1683], '/api/image/uploads/1683.jpg?ma=fresh',
    ]);
    const zipPath = await waitForMedia('公众号图片包 ZIP 下载完成', downloaded.path());
    const zip = await require('jszip').loadAsync(fs.readFileSync(zipPath), { checkCRC32: true });
    const names = ['图01.jpg', '图02.webp', '图03.jpg', '图04.jpg'];
    assert.deepEqual(Object.keys(zip.files), names);
    for (const [i, id] of [1683, 1685, 1682, 1683].entries()) {
      const expected = id === 1685 ? webp : await (await context.request.get(base + src(id))).body();
      assert.deepEqual(await zip.file(names[i]).async('nodebuffer'), expected);
    }
    await seed('![已取到](PHOTO:1683)\n\n![待补](PHOTO:999)');
    await page.getByRole('tab', { name: '预览', exact: true }).click();
    await pack.click();
    await page.getByText('第 2 张配图缺少地址，请补图后再下载', { exact: true }).waitFor();
    assert.equal(downloads.length, 1);
    await page.goto(fixtureURL(base));
    await seedDraftOnReload(page, pressKey, {
      channelContent: { press_release: { title: '编辑选图', markdownText, photos } },
      selectedChannels: ['press_release'], activeChannelKey: 'press_release', formValues: { sourceMaterial: '编辑已核对的材料' },
    });
    const file = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出 Word 文档', exact: true }).click();
    const docx = await waitForMedia('图文混排稿 Word 下载完成', (await file).path());
    const xml = require('node:child_process').execFileSync('unzip', ['-p', docx, 'word/document.xml'], { encoding: 'utf8' });
    assert.equal((xml.match(/<w:drawing>/g) || []).length, 4);
    assert.match(xml, /<wp:docPr[^>]*descr="三名学生在展板前交流"/);
    assert.match(xml, /<w:t[^>]*>学生展示课程作品<\/w:t>/);
    assert.ok(xml.includes('活动将在本周五继续。'));
    assert.ok(!xml.includes('&lt;img'));
    assert.ok(xml.includes('![示例](PHOTO:1681)'), 'the example stays as code and does not fetch a real image');
    // A large file can finish after an account switch. Only the initiating session may receive it.
    await page.route(base + src(1683), async route => {
      if (route.request().resourceType() === 'fetch') await page.evaluate(() => localStorage.setItem('mamage_jwt_token', 'another-test-session'));
      await route.fallback();
    });
    const beforeSwitch = downloads.length;
    await page.getByRole('button', { name: '导出 Word 文档', exact: true }).click();
    await page.getByText('登录账号已切换', { exact: true }).waitFor();
    assert.equal(downloads.length, beforeSwitch);
    await page.goto(fixtureURL(base, { channel: 'wechat' }));
    await seed(markdownText);
    await page.getByRole('tab', { name: '预览', exact: true }).click();
    await page.evaluate(() => localStorage.removeItem('mamage_jwt_token'));
    await pack.click();
    await page.getByText('请先登录后再下载', { exact: true }).waitFor();
    assert.equal(downloads.length, beforeSwitch);
    assert.deepEqual(blocked, []);
  } finally { await context.close(); }
}

async function verifyInsecureCopy(browser, base) {
  const httpBase = base.replace('127.0.0.1', 'mamage.test');
  const { context: httpContext, blocked } = await newOfflineContext(browser, base, {}, httpBase);
  try {
    const httpPage = await httpContext.newPage();
    httpPage.setDefaultTimeout(9000);
    // Keep a genuinely insecure origin without depending on system DNS/proxy handling.
    await httpPage.goto(fixtureURL(httpBase, { channel: 'wechat' }));
    assert.equal(await httpPage.evaluate(() => window.isSecureContext), false, 'real non-localhost HTTP origin');
    await seedDraftOnReload(httpPage, draftRoot, {
      channelContent: { wechat_article: { title: 'HTTP复制测试', markdownText: '# HTTP复制测试\n\n仅复制已确认的新闻事实。', photos: [] } },
      selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article', formValues: { sourceMaterial: '已确认的事实' },
    });
    await httpPage.evaluate(() => document.addEventListener('copy', event => {
      window.__newsCopied = { text: event.clipboardData?.getData('text/plain'), html: event.clipboardData?.getData('text/html') };
    }));
    await httpPage.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
    await httpPage.getByRole('button', { name: '整篇试排', exact: true }).click();
    await httpPage.getByRole('button', { name: '使用此排版', exact: true }).click();
    await httpPage.getByRole('button', { name: '复制到公众号', exact: true }).click();
    await httpPage.getByText(/已复制/).first().waitFor();
    const copied = await httpPage.evaluate(() => window.__newsCopied);
    assert.match(copied.text, /仅复制已确认的新闻事实/);
    assert.match(copied.html, /<section/);
    assert.equal(copied.text.split('HTTP复制测试').length - 1, 1, 'plain-text clipboard fallback includes the title once');
    assert.equal(copied.html.includes('HTTP复制测试'), false, 'rich article body does not duplicate the separate title field');
    assert.equal(await httpPage.locator('#wxc-title-input').inputValue(), 'HTTP复制测试');
    const publishing = httpPage.getByRole('group', { name: '发布操作', exact: true });
    await publishing.getByRole('button', { name: '更多', exact: true }).click();
    await httpPage.getByRole('menuitem', { name: '复制 Markdown', exact: true }).click();
    await httpPage.getByText('已复制 Markdown', { exact: true }).waitFor({timeout:3000});
    assert.match(await httpPage.evaluate(() => window.__newsCopied.text), /仅复制已确认的新闻事实/);
    await publishing.getByRole('button', { name: '更多', exact: true }).click();
    await httpPage.getByRole('menuitem', { name: '复制 SVG 源码', exact: true }).click();
    await httpPage.getByText(/^已复制 SVG 源码/).waitFor({timeout:3000});
    assert.match(await httpPage.evaluate(() => window.__newsCopied.text), /<section/);
    await httpPage.goto(fixtureURL(httpBase));
    await seedDraftOnReload(httpPage, pressKey, {
      channelContent: { press_release: { title: 'HTTP新闻稿', markdownText: '# HTTP新闻稿\n\n纯文本复制。', photos: [] } },
      selectedChannels: ['press_release'], activeChannelKey: 'press_release', formValues: { sourceMaterial: '已确认的事实' },
    });
    await httpPage.evaluate(() => document.addEventListener('copy', event => { window.__newsPlainCopied = event.clipboardData?.getData('text/plain'); }));
    await httpPage.getByRole('button', { name: '复制正文', exact: true }).click();
    await httpPage.getByText('已复制正文', { exact: true }).waitFor();
    assert.match(await httpPage.evaluate(() => window.__newsPlainCopied), /纯文本复制/);
    await httpPage.evaluate(() => { document.execCommand = () => false; });
    await httpPage.getByRole('button', { name: '复制正文', exact: true }).click();
    await httpPage.getByText('复制失败', { exact: true }).waitFor();
    assert.deepEqual(blocked, []);
    return { insecureHttp: true, richCopy: true, plainCopy: true, titleOnce: true };
  } finally { await httpContext.close(); }
}

async function main() {
  const selected = new Set(process.argv.slice(2));
  const names = ['desktop', 'mobile', 'image-pack', 'http-copy'];
  if ([...selected].some(name => !names.includes(name))) throw new Error('Choose from: ' + names.join(', '));
  const runs = name => !selected.size || selected.has(name);
  fs.mkdirSync(output, { recursive: true });
  const dist = fs.mkdtempSync(path.join(output, 'dist-'));
  let server, browser;
  try {
    // Compile the fixture without loading the app's .env or touching any shared dist.
    const HtmlWebpackPlugin = require('html-webpack-plugin');
    await new Promise((resolve, reject) => require('webpack')({
      mode: 'development',
      context: root,
      devtool: false,
      entry: './scripts/fixtures/news-usability.jsx',
      output: { path: dist, filename: 'main.js', publicPath: '/' },
      resolve: { extensions: ['.ts', '.tsx', '.js', '.jsx'] },
      module: { rules: [
        { test: /\.[jt]sx?$/, exclude: /node_modules/, use: { loader: 'babel-loader', options: {
          cwd: root, configFile: false, babelrc: false,
          presets: [['@babel/preset-react', { runtime: 'automatic' }], '@babel/preset-typescript'],
        } } },
        { test: /\.css$/, use: ({ resource }) => ['style-loader', 'css-loader',
          ...(resource === path.join(root, 'src/ui/liquidGlassKit.css') ? ['postcss-loader'] : [])] },
      ] },
      plugins: [new HtmlWebpackPlugin({ templateContent: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><div class="mamage-toast-root"><div role="alert" aria-atomic="false"></div><div role="status" aria-atomic="true"></div></div></body></html>' })],
    }, (error, stats) => error || stats.hasErrors()
      ? reject(error || new Error(stats.toString({ all: false, errors: true }))) : resolve()));
    server = createServer({ syntheticImages: true, distDirectory: dist });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const args = ['--host-resolver-rules=MAP mamage.test 127.0.0.1', '--no-proxy-server'];
    // Use the CSS glass fallback in CI so software WebGL cannot stall clicks during layout changes.
    if (process.env.CI) args.push('--disable-webgl');
    browser = await chromium.launch({ args });
    const cases = [];
    for (const width of [1440, 390]) {
      if (!runs(width === 1440 ? 'desktop' : 'mobile')) continue;
      const { context, blocked } = await newOfflineContext(browser, base, { viewport: { width, height: 960 }, permissions: ['clipboard-read', 'clipboard-write'] });
      const errors = [], writes = [];
      console.error(`Checking the full workflow at ${width}px`);
      const page = await context.newPage();
      page.setDefaultTimeout(9000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      // The fixture has no real API. Observe model submissions without allowing a production request.
      await page.addInitScript(() => {
        window.__editedArticleParses = 0;
        const parse = DOMParser.prototype.parseFromString;
        DOMParser.prototype.parseFromString = function (input, type) {
          if (type === 'text/html' && String(input).includes('人工确认：学生在报告厅') && String(input).includes('<img')) {
            window.__editedArticleParses++;
          }
          return parse.call(this, input, type);
        };
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith('news-usability-fixture:')) {
            const calls = JSON.parse(sessionStorage.getItem('fixture-writes') || '[]');
            calls.push(JSON.parse(value).payload);
            original.call(sessionStorage, 'fixture-writes', JSON.stringify(calls));
          }
          return original.call(this, key, value);
        };
      });
      const snapshot = async name => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name}: viewport overflow`);
        if (process.env.MAMAGE_NEWS_QA_SCREENSHOTS === '1') {
          await page.screenshot({ path: path.join(output, `${name}-${width}.png`), fullPage: true });
        }
      };
      try {
        await page.goto(fixtureURL(base, { entry: 'library' }));
        const material = page.locator('#news-source-material');
        await material.waitFor();
        const opening = page.getByRole('region', { name: '起草新闻稿' });
        await opening.waitFor();
        assert.ok(await opening.getByRole('textbox', { name: '新闻导语' }).isEditable());
        assert.equal(await page.locator('.news-material-surface').getByRole('textbox').count(), 1, 'only one source field is shown');
        assert.equal(await page.locator('.ProseMirror').count(), 0, 'rich editor stays deferred until needed');
        await snapshot('start');
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        await page.getByRole('alert').filter({ hasText: '再补几句' }).waitFor();
        await page.waitForFunction(() => document.activeElement?.id === 'news-source-material');

        await page.evaluate(() => { window.__newsQaFailAlbumRead = true; });
        await page.getByRole('button', { name: '添加活动照片', exact: true }).click();
        await page.getByRole('dialog').getByRole('alert').waitFor();
        await page.getByRole('dialog').getByRole('button', { name: '重试', exact: true }).click();
        await page.getByRole('button', { name: /学生实践交流/ }).waitFor();
        await page.getByRole('dialog').getByRole('textbox', { name: '搜索活动相册', exact: true }).fill('过期');
        await page.waitForFunction(() => window.__newsQaDelayedRead === true);
        await page.getByRole('dialog').getByRole('button', { name: '中转站', exact: true }).click();
        await page.waitForTimeout(800);
        assert.equal(await page.getByRole('dialog').getByRole('button', { name: /学生实践交流/ }).count(), 0, 'aborted album reads cannot replace a newer source');
        await page.getByRole('dialog').getByRole('button', { name: '相册', exact: true }).click();
        await page.getByRole('button', { name: /学生实践交流/ }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('button', { name: '选择照片 9243', exact: true }).waitFor();
        assert.equal(await dialog.getByRole('button', { name: '选择照片 9211', exact: true }).count(), 0, 'video is excluded');
        await dialog.getByRole('button', { name: '选择本页', exact: true }).click();
        await dialog.getByRole('status').filter({ hasText: '30 / 30' }).waitFor();
        await dialog.getByRole('button', { name: '加载更多', exact: true }).click();
        await dialog.getByRole('button', { name: '选择照片 9201', exact: true }).waitFor();
        await dialog.getByRole('button', { name: '选择照片 9201', exact: true }).click();
        assert.equal(await dialog.locator('.news-picker-photo[aria-pressed="true"]').count(), 30);
        await dialog.getByRole('button', { name: '清空选择', exact: true }).click();
        await dialog.getByRole('button', { name: '选择照片 9201', exact: true }).click();
        await dialog.getByRole('button', { name: '选择照片 9202', exact: true }).click();
        await snapshot('photos');
        await dialog.getByRole('button', { name: '使用所选照片', exact: true }).click();
        await page.locator('.news-event-context').getByText('学生实践交流').waitFor();
        await page.evaluate(() => {
          window.__fixtureBatchResponses = [];
          const fetchFixture = window.fetch.bind(window);
          window.fetch = async (url, options) => {
            const response = await fetchFixture(url, options);
            if (options?.method === 'POST' && new URL(url, location.href).pathname === '/api/ai/news/generate/batch') {
              window.__fixtureBatchResponses.push({
                requestId: JSON.parse(options.body).clientRequestId, status: response.status,
              });
            }
            return response;
          };
        });
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        await page.getByRole('alert').filter({ hasText: '现有图库材料不足以起稿' }).waitFor();
        await page.waitForFunction(() => document.activeElement?.id === 'news-source-material');
        assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-writes') || '[]').length), 0, 'photos/album title do not substitute for facts');
        await material.fill('今天在报告厅举行学生实践交流，同学介绍项目，教师点评。重点写交流过程。');
        await snapshot('materials');
        await page.getByRole('button', { name: '生成初稿', exact: true }).dblclick();
        await page.getByText('后台生成中', { exact: true }).waitFor();
        await page.waitForFunction(key => Boolean(JSON.parse(localStorage.getItem(key) || '{}').batchId), pressKey);
        const batchResponses = await page.evaluate(() => window.__fixtureBatchResponses);
        assert.deepEqual(batchResponses.map(response => response.status), [422, 200], '补料双击只发一次成功请求');
        assert.match(batchResponses[0].requestId, /^[a-zA-Z0-9_-]{8,100}$/);
        assert.equal(batchResponses[0].requestId, batchResponses[1].requestId, '明确拒绝后补料沿用请求号');
        await page.reload();
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).waitFor();
        writes.push(...await page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-writes') || '[]')));
        assert.equal(writes.length, 1, 'refresh and double-click must not enqueue another generation');
        assert.deepEqual(writes[0].form.confirmedParticipantNames, []);
        assert.deepEqual(writes[0].channels, ['press_release']);
        assert.deepEqual(writes[0].selectedPhotos, [
          { id: 9201, expectedProjectId: 9101 }, { id: 9202, expectedProjectId: 9101 },
        ], 'Send only the selected IDs and original album IDs, so the server can reject moved photos');
        assert.equal(await material.isVisible(), false, 'material collapses after generation');
        assert.equal(await page.getByText('段落与来源', { exact: true }).count(), 0, 'the old paragraph panel is removed');
        await page.getByRole('complementary', { name: 'AI 建议补充' }).waitFor();
        await waitForMedia(`${width}px 初稿首图解码`, page.locator('.news-edit-photo img').first().evaluate(image => image.decode()));
        assert.equal(await page.locator('.news-edit-photo img').first().evaluate(image => image.naturalWidth > 0), true);
        if (width === 1440) {
          const sharp = createRequire(path.join(root, '../server/package.json'))('sharp');
          const webp = await sharp({create:{width:48,height:32,channels:4,background:'#527ba2aa'}}).webp().toBuffer();
          const imagePath = base + '/__news-qa/images/1681.jpg*';
          await page.route(imagePath, route => route.fulfill({contentType:'image/webp',body:webp}));
          const download = page.waitForEvent('download');
          await page.getByRole('button', { name: '导出 Word 文档', exact: true }).click();
          const docx = await waitForMedia('含 WebP 配图的 Word 下载完成', (await download).path());
          const xml = require('node:child_process').execFileSync('unzip', ['-p', docx, 'word/document.xml'], { encoding: 'utf8' });
          assert.equal(xml.split('学生分享实践项目 师生交流推进思路').length - 1, 1);
          assert.equal((xml.match(/<w:drawing>/g) || []).length, 2);
          assert.equal((xml.match(/<wp:docPr[^>]*descr="活动交流现场"/g) || []).length, 2);
          assert.equal(xml.split('供图：校园资料组').length - 1, 1);
          assert.ok(!xml.includes('摄影：校园资料组'));
          const unzip = args => require('node:child_process').execFileSync('unzip', args);
          const png = unzip(['-Z1',docx]).toString().split('\n').find(name=>/^word\/media\/.+\.png$/.test(name));
          assert.ok(png,'WebP served from a historical .jpg URL must embed as a Word-compatible image');
          const embedded = await sharp(unzip(['-p',docx,png])).metadata();
          assert.equal(embedded.format,'png'); assert.equal(embedded.width,48); assert.equal(embedded.hasAlpha,true);
          await page.unroute(imagePath);
          await page.route(imagePath, route => route.fulfill({contentType:'text/html',body:'<html>Temporary notice</html>'}));
          const partialDownload = page.waitForEvent('download');
          await page.getByRole('button', {name:'导出 Word 文档',exact:true}).click();
          const partialPath = await waitForMedia('缺图稿 Word 下载完成', (await partialDownload).path());
          const partial = unzip(['-p',partialPath,'word/document.xml']).toString();
          assert.equal((partial.match(/<w:drawing>/g)||[]).length,1);
          assert.ok(partial.includes('配图待补'));
          await page.getByText('已导出 Word，1 张配图待补', {exact:true}).waitFor();
          await snapshot('news-word-missing-image');
          await page.unroute(imagePath);

        }
        await snapshot('news-draft');
        await page.getByRole('tab', { name: '编辑', exact: true }).click();
        const editedTitle = page.getByRole('textbox', { name: '稿件标题', exact: true });
        const editedBody = page.getByRole('textbox', { name: '正文段落 1', exact: true });
        const editedCaption = page.getByRole('textbox', { name: '图片说明', exact: true }).first();
        const confirmedParagraph = '人工确认：学生在报告厅展示实践成果，教师参与交流。';
        const assertManualDraft = async () => {
          assert.equal(await textValue(editedTitle), '人工修改的标题');
          assert.equal(await textValue(editedBody), confirmedParagraph);
          assert.equal(await textValue(editedCaption), '人工确认的活动现场');
        };
        await editedTitle.fill('人工修改的标题');
        await editedBody.fill(confirmedParagraph);
        await editedCaption.fill('人工确认的活动现场');
        await assertManualDraft();
        assert.equal(await page.evaluate(() => window.__editedArticleParses), 0, 'editing must not render a hidden preview');
        await page.getByRole('tab', { name: '预览', exact: true }).click();
        const article = page.getByRole('tabpanel', { name: '稿件预览' });
        await article.getByText('人工确认的活动现场', { exact: true }).waitFor();
        const previewPhoto = article.getByRole('img', { name: '人工确认的活动现场', exact: true });
        assert.equal(await previewPhoto.getAttribute('src'), base + '/__news-qa/images/1681.jpg?original=1&label=%28A%26B%29');
        await waitForMedia(`${width}px 编辑后预览图解码`, previewPhoto.evaluate(image => image.decode()));
        assert.ok(await page.evaluate(() => window.__editedArticleParses > 0), 'preview renders current edits on demand');
        await page.getByRole('tab', { name: '编辑', exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: '稿件正文', exact: true }).isVisible(), false, 'source is optional, not the main editor');
        await snapshot('news-edit');
        await page.getByRole('button', { name: '补充材料 / 重新生成', exact: true }).click();
        await material.fill('学生在报告厅交流，教师点评，补充报道重点：实践过程。');
        const readPress = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), pressKey);
        const secondTitle = '学生分享实践项目 师生交流推进思路';
        const secondLead = '学校在报告厅举行学生实践交流。学生介绍了各自的项目，教师在现场进行点评。';
        await confirmNewUsage(page, () => page.getByRole('button', { name: '保留手稿，另生成一版', exact: true }).click());
        await page.getByText('后台生成中', { exact: true }).waitFor();
        await assertManualDraft();
        // Submission flushes the edited article. The fixture reuses the first title, so identify the new job too.
        const manual = (await readPress()).channelContent.press_release;
        assert.equal(manual.title, '人工修改的标题');
        assert.ok(manual.markdownText.includes(confirmedParagraph) && manual.markdownText.includes('人工确认的活动现场'));
        const review = page.getByRole('button', { name: '查看生成稿', exact: true });
        await review.waitFor();
        await assertManualDraft();
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.pendingResults?.press_release, pressKey);
        const pending = await readPress();
        const offer = pending.pendingResults.press_release;
        assert.equal(offer.keepOriginal, true);
        assert.equal(offer.jobId, pending.channelJobs.press_release.jobId);
        assert.notEqual(offer.jobId, manual.sourceJobId);
        assert.equal(offer.title, secondTitle);
        assert.deepEqual(pending.channelContent.press_release, manual, '候选到达不得覆盖手稿或改变撤销历史');
        await review.click();
        const comparison = page.getByRole('dialog', { name: '对照生成稿', exact: true });
        const current = comparison.getByRole('region', { name: '当前稿', exact: true });
        const proposed = comparison.getByRole('region', { name: '生成稿', exact: true });
        await current.getByText(manual.title, { exact: true }).waitFor();
        await current.getByText(confirmedParagraph, { exact: true }).waitFor();
        await proposed.getByText(secondTitle, { exact: true }).waitFor();
        await proposed.getByText(secondLead, { exact: true }).waitFor();
        await comparison.getByRole('button', { name: '关闭对照', exact: true }).click();
        await assertManualDraft();
        await page.getByRole('button', { name: '采用生成结果', exact: true }).click();
        await review.waitFor({ state: 'detached' });
        await waitForTitle(page, secondTitle);
        assert.equal(await textValue(editedBody), secondLead);
        assert.equal(await textValue(editedCaption), '活动交流现场');
        await page.waitForFunction(({ key, id }) => {
          return JSON.parse(localStorage.getItem(key))?.channelContent?.press_release?.sourceJobId === id;
        }, { key: pressKey, id: offer.jobId });
        const accepted = await readPress();
        assert.equal(accepted.pendingResults.press_release, undefined);
        const second = accepted.channelContent.press_release;
        assert.equal(second.title, secondTitle);
        assert.equal(second.markdownText, offer.cleaned);
        assert.equal(second.history[0].sourceJobId, manual.sourceJobId);
        assert.equal(second.history[0].title, manual.title);
        assert.equal(second.history[0].markdownText, manual.markdownText);
        assert.deepEqual(second.history[0].photos, manual.photos);
        assert.deepEqual(second.history.slice(1), manual.history);
        await editedTitle.fill(manual.title);

        // Plain navigation, within the autosave debounce, does not transfer a manuscript.
        const channelSwitch = page.getByRole('group', { name: '写作类型' });
        await channelSwitch.getByRole('button', { name: '公众号图文', exact: true }).click();
        const newWechat = page.getByRole('button', { name: '新建推文', exact: true });
        await newWechat.click();
        await page.getByRole('dialog', { name: '新建推文' }).getByRole('button', { name: 'AI 工作流', exact: true }).click();
        await page.getByRole('heading', { name: '公众号内容稿', exact: true }).waitFor();
        const blankId = await activeArticle(page);
        assert.equal(await material.inputValue(), '');
        assert.equal(await page.locator('.news-photo-strip figure').count(), 0);
        assert.equal(await page.locator('.news-result-pane').isVisible(), false);
        const source = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), pressKey);
        assert.equal(source.channelContent.press_release.title, '人工修改的标题');
        assert.match(source.formValues.sourceMaterial, /补充报道重点/);

        await channelSwitch.getByRole('button', { name: '新闻稿', exact: true }).click();
        const handoff = await sendToWechat(page);
        await handoff.getByText('人工修改的标题', { exact: true }).waitFor();
        await handoff.getByText('带入 2 张图库照片。', { exact: true }).waitFor();
        await handoff.getByRole('button', { name: '取消', exact: true }).click();
        await newWechat.waitFor();
        assert.equal(await activeArticle(page), blankId, 'cancelling the handoff does not open a new article');
        const blank = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), draftRoot + ':article:' + blankId);
        assert.equal(blank?.channelContent?.wechat_article, undefined);
        assert.equal(blank?.selectedPhotos?.length ?? 0, 0);

        await channelSwitch.getByRole('button', { name: '新闻稿', exact: true }).click();
        await (await sendToWechat(page)).getByRole('button', { name: '直接编辑', exact: true }).click();
        await waitForTitle(page, '人工修改的标题');
        const adoptedId = await activeArticle(page);
        const adoptedKey = draftRoot + ':article:' + adoptedId;
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.photos?.length === 2, adoptedKey);
        const adopted = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), adoptedKey);
        assert.deepEqual(adopted.channelContent.wechat_article.photos.map(photo => Number(photo.id)), [9201, 9202]);
        await page.reload();
        await waitForTitle(page, '人工修改的标题');

        await channelSwitch.getByRole('button', { name: '新闻稿', exact: true }).click();
        await (await sendToWechat(page)).getByRole('button', { name: '用作材料', exact: true }).click();
        await material.waitFor();
        assert.match(await material.inputValue(), /^人工修改的标题\s+学校在报告厅举行学生实践交流/);
        assert.equal(await page.locator('.news-result-pane').isVisible(), false);
        const articleId = await activeArticle(page);
        assert.notEqual(articleId, adoptedId);
        const draftKey = draftRoot + ':article:' + articleId;
        const layoutKey = layoutRoot + ':article:' + articleId;
        const workflowKey = workflowRoot + ':article:' + articleId;
        await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ messages: [
          { role: 'user', text: '内容太简短了' }, { role: 'user', text: '要写什么学校' },
        ] })), `${draftKey}:wechat_article:chat`);
        await page.getByRole('button', { name: '生成初稿', exact: true }).click();
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent, adoptedKey), adopted.channelContent);
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent, pressKey), source.channelContent);
        await page.getByRole('button', { name: '复制正文', exact: true }).click();
        await page.getByText('已复制正文', { exact: true }).waitFor();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        assert.equal(copied.split('学生分享实践项目 师生交流推进思路').length - 1, 1, 'export contains the title once');
        const nav = page.locator('.wechat-workflow-bar nav');
        assert.equal(await nav.getByRole('button', { name: /选择样式/ }).isDisabled(), true, 'confirm content before selecting styles');
        await snapshot('wechat-draft');

        // Dialogue produces a proposal, never an unsolicited content overwrite. Reload recovers its task.
        const firstParagraph = page.getByRole('textbox', { name: '正文段落 1', exact: true });
        assert.equal(await page.getByRole('button', { name: '编辑动作', exact: true }).count(), 0);
        assert.equal(await page.getByText('和 AI 改稿', { exact: true }).count(), 0);
        await firstParagraph.click();
        await openBlockAI(page, firstParagraph);
        await page.getByRole('dialog', { name: 'AI 就地改稿', exact: true }).waitFor();
        assert.equal(await page.locator('.news-chat-message').count(), 0, 'the popup never renders a conversation transcript');
        assert.equal(await page.getByText('内容太简短了', { exact: true }).count(), 0, 'legacy conversation history is not resurrected');
        assert.equal(await page.getByText('要写什么学校', { exact: true }).count(), 0);
        await page.waitForTimeout(400);
        const beforeChat = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.markdownText, draftKey);
        await page.evaluate(() => { window.__newsQaTaskSubmitDelay = 450; });
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('导语简短一点，保留所有图片。');
        await page.getByRole('button', { name: '发送', exact: true }).dblclick();
        await page.getByRole('status').filter({ hasText: '后台改稿中' }).waitFor();
        await page.waitForFunction(() => Object.keys(localStorage).some(key => key.includes(':revision:')));
        assert.equal(await page.evaluate(() => Boolean(window.__newsQaTaskEarlyPoll)), false, 'do not query a revision before its initial POST is acknowledged');
        await page.reload();
        await resumeAi(page);
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        assert.equal(await page.locator('.news-chat-comparison-label').getByText('原文', { exact: true }).count(), 1);
        assert.equal(await page.locator('.news-chat-comparison-label').getByText('建议', { exact: true }).count(), 1);
        assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.markdownText, draftKey), beforeChat);
        assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':revision:')).length), 1);
        await snapshot('wechat-chat');
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('在这版建议上再简短一点。');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '继续调整', exact: true }).click());
        await page.getByRole('status').filter({ hasText: '后台改稿中' }).waitFor();
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        const roundTwo = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':revision:'))
          .map(key => JSON.parse(localStorage.getItem(key))).find(item => item.payload.instruction.includes('这版建议')));
        assert.equal(roundTwo.payload.source.blocks.find(block => block.type === 'paragraph').text, '学生围绕实践项目分享进展，教师与同学交流。', 'follow-up is based on the latest unaccepted proposal');
        await page.getByRole('button', { name: '采用修改', exact: true }).click();
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.history?.[0]?.markdownText.includes('学校在报告厅'), draftKey);
        await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent.includes('学校在报告厅'));
        await page.getByRole('button', { name: '重做编辑', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent.includes('学生围绕实践项目'));
        await page.getByRole('tab', { name: '编辑', exact: true }).click();
        assert.match(await textValue(page.getByRole('textbox', { name: '正文段落 1', exact: true })), /学生围绕实践项目/);
        assert.equal(await page.locator('.news-edit-photo').count(), 2);
        await firstParagraph.click();
        await openBlockAI(page, firstParagraph);
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('语气再自然一点。');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '发送', exact: true }).click());
        const freshRequest = await waitForRevisionRequest(page, '语气再自然一点。');
        assert.deepEqual(freshRequest.conversation, [], 'a new edit does not inherit instructions from earlier edits');
        await page.getByRole('textbox', { name: '正文段落 1', exact: true }).fill('手动修改的新版本，不能被旧建议覆盖。');
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.markdownText.includes('手动修改的新版本'), draftKey);
        await resumeAi(page);
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: '采用修改', exact: true }).isDisabled(), true);
        await page.getByRole('button', { name: '放弃建议', exact: true }).click();
        const blockOrder = () => page.locator('.ProseMirror > [data-news-index]').evaluateAll(blocks =>
          blocks.map(block => {
            const image = block.querySelector('img');
            return image ? new URL(image.src).pathname : block.textContent;
          }));
        const beforeMove = await blockOrder();
        assert.match(beforeMove[2], /^交流围绕具体项目展开/);
        assert.deepEqual(beforeMove.slice(3), ['/__news-qa/images/1681.jpg', '/__news-qa/images/1682.jpg']);
        await page.getByRole('textbox', { name: '图片说明', exact: true }).first().click();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '编辑第 4 个内容块', exact: true }).click();
        await page.getByRole('button', { name: '上移内容块 4', exact: true }).click();
        assert.deepEqual(await blockOrder(), [...beforeMove.slice(0, 2), beforeMove[3], beforeMove[2], beforeMove[4]],
          'moving the first image upward swaps it with the preceding paragraph');
        await page.getByRole('button', { name: '保存内容稿备份', exact: true }).click();
        await page.getByText('内容稿已备份', { exact: true }).waitFor();

        const oldLayout = { title: '先前排版稿', markdown: '# 先前排版稿\n\n保留的旧内容。', digest: '旧稿摘要', meta: { author: '旧稿作者' }, openId: null };
        await page.evaluate(({ key, draft }) => localStorage.setItem(key, JSON.stringify(draft)), { key: layoutKey, draft: oldLayout });
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
        await page.getByRole('region', { name: '选择公众号样式', exact: true }).waitFor();
        const frozen = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).confirmed, workflowKey);
        assert.equal(frozen.source.doc.some(block => block.blockId || block.accent), false);
        await snapshot('wechat-styles');
        await page.getByRole('button', { name: '整篇试排', exact: true }).click();
        await page.getByRole('button', { name: '使用此排版', exact: true }).click();
        await page.locator('#wxc-title-input').waitFor();
        assert.equal(await page.locator('#wxc-title-input').inputValue(), '学生分享实践项目 师生交流推进思路');
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), `${layoutKey}:previous`), oldLayout);
        assert.equal(await page.locator('#wxc-digest-input').inputValue(), '', 'old summary must not leak into a new article');
        const styled = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
        assert.deepEqual(styled.doc.map(({ blockId, accent, ...block }) => block), frozen.source.doc, 'applying a template preserves exact content, order and images');
        await snapshot('wechat-layout');
        await page.locator('#wxc-title-input').fill('排版稿单独编辑标题');
        await page.getByRole('button', { name: '保存排版稿备份', exact: true }).click();
        await page.getByText('排版稿已备份', { exact: true }).waitFor();
        await nav.getByRole('button', { name: /内容草稿/ }).click();
        assert.equal(await textValue(page.getByRole('textbox', { name: '稿件标题', exact: true })), '学生分享实践项目 师生交流推进思路');
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).fill('内容稿第二版');
        assert.equal(await nav.getByRole('button', { name: /选择样式/ }).isDisabled(), true);
        await page.getByRole('button', { name: '确认内容，选择样式', exact: true }).click();
        await page.getByRole('dialog', { name: '内容稿有改动，如何应用到排版稿？' }).getByRole('button', { name: '重新选样式', exact: true }).click();
        const titleConflict = page.getByRole('dialog', { name: '选择冲突段落的版本' });
        await titleConflict.getByText('标题：排版稿单独编辑标题', { exact: true }).waitFor();
        await titleConflict.getByRole('radio', { name: /内容稿.*内容稿第二版/ }).check();
        await titleConflict.getByRole('button', { name: '按所选版本合并' }).click();
        await page.getByRole('button', { name: 'AI 排版', exact: true }).click();
        const savedLayouts = () => page.evaluate(key => [key, key + ':previous'].map(id => {
          const { title, doc, digest } = JSON.parse(localStorage.getItem(id));
          return { title, doc, digest };
        }), layoutKey);
        const beforeLayoutRequest = await savedLayouts();
        assert.deepEqual(beforeLayoutRequest.map(item => item.title), ['内容稿第二版', '排版稿单独编辑标题'],
          'the chosen title belongs to the merged draft and the prior layout remains recoverable');
        await page.getByRole('textbox', { name: '排版风格描述', exact: true }).fill('清爽校园风，绿色点缀，保持正文内容不变。');
        await page.evaluate(() => { window.__wechatQaFailTask = true; });
        await page.getByRole('button', { name: 'AI 自动排版', exact: true }).click();
        await page.getByRole('alert').filter({ hasText: '模拟模型失败' }).waitFor();
        assert.deepEqual(await savedLayouts(), beforeLayoutRequest, 'a failed layout must preserve both versions, including their pictures');
        await page.evaluate(() => { window.__wechatQaFailTask = false; });
        await page.evaluate(() => { window.__newsQaTaskSubmitDelay = 450; });
        await page.getByRole('button', { name: 'AI 自动排版', exact: true }).dblclick();
        await page.waitForFunction(() => Object.keys(localStorage).filter(key => key.includes(':layout:')).length === 2);
        assert.equal(await page.evaluate(() => Boolean(window.__newsQaTaskEarlyPoll)), false, 'do not query a layout before its initial POST is acknowledged');
        await page.reload();
        await page.getByRole('button', { name: '试排 AI 结果' }).click();
        await page.getByRole('button', { name: '使用此排版', exact: true }).click();
        await page.waitForFunction(() => document.getElementById('wxc-title-input')?.value === '内容稿第二版');
        assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':layout:')).length), 2);
        await snapshot('wechat-ai-layout');

        await page.getByRole('button', { name: '查看备份', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '恢复内容稿', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '确认恢复', exact: true }).click();
        await waitForTitle(page, '学生分享实践项目 师生交流推进思路');
        assert.equal(await textValue(page.getByRole('textbox', { name: '稿件标题', exact: true })), '学生分享实践项目 师生交流推进思路');
        assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).title, layoutKey), '内容稿第二版', 'restoring content leaves styled draft intact');
        await page.getByRole('button', { name: '查看备份', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '排版稿', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '恢复排版稿', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '确认恢复', exact: true }).click();
        await page.waitForFunction(() => document.getElementById('wxc-title-input')?.value === '排版稿单独编辑标题');
        await nav.getByRole('button', { name: /内容草稿/ }).click();
        assert.equal(await textValue(page.getByRole('textbox', { name: '稿件标题', exact: true })), '学生分享实践项目 师生交流推进思路', 'restoring styled draft leaves source intact');

        const paragraph = page.getByRole('textbox', { name: '正文段落 1', exact: true });
        await paragraph.click();
        await openBlockAI(page, paragraph);
        const sourceBeforePolish = await textValue(paragraph);
        const floating = page.getByRole('dialog', { name: 'AI 就地改稿', exact: true });
        await floating.waitFor();
        assert.equal(await floating.locator('.news-chat-presets button').count(), 5);
        const neutralColors = await floating.evaluate(element => [getComputedStyle(element).backgroundColor,
          getComputedStyle(element.querySelector('.news-chat-presets button')).color]);
        for (const color of neutralColors) {
          const channels = color.match(/[\d.]+/g).slice(0, 3).map(Number);
          assert.equal(channels[0], channels[1], 'writer chrome has no green tint');
          assert.equal(channels[1], channels[2], 'writer chrome is neutral grayscale');
        }
        const bounds = await floating.boundingBox(), targetBounds = await paragraph.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
        assert.ok(Math.abs(bounds.y - targetBounds.y) < 500, 'popup is anchored near the text, not a separate page section');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '润色', exact: true }).click());
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        assert.equal(await textValue(paragraph), sourceBeforePolish);
        await page.getByRole('button', { name: '采用修改', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent.includes('学生围绕实践项目'));
        const beforeCompletion = await textValue(paragraph);
        await selectText(page, paragraph, 1);
        await confirmNewUsage(page, () => page.getByRole('button', { name: '补全', exact: true }).click());
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        await snapshot('context-completion');
        await page.getByRole('button', { name: '采用修改', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent.includes('补全的衔接'));
        assert.equal(await textValue(paragraph), beforeCompletion.slice(0, 1) + '补全的衔接' + beforeCompletion.slice(1), 'completion preserves both sides of the caret');
        const completionRequest = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':revision:'))
          .map(key => JSON.parse(localStorage.getItem(key)).payload).find(payload => payload.mode === 'complete'));
        assert.equal(completionRequest.target.start, 1);
        assert.ok(completionRequest.source.blocks.length >= 5, 'a one-character target still receives the entire document and photo captions');
        await paragraph.click();
        await openBlockAI(page, paragraph);
        await confirmNewUsage(page, () => page.getByRole('button', { name: '补段落', exact: true }).click());
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('这段再简短一点。');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '继续调整', exact: true }).click());
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        const scopedFollowUp = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':revision:'))
          .map(key => JSON.parse(localStorage.getItem(key)).payload).find(payload => payload.instruction === '这段再简短一点。'));
        assert.equal(scopedFollowUp.mode, 'custom');
        assert.equal(scopedFollowUp.source.blocks.find(block => block.uid === scopedFollowUp.target.uid).text, '新增的活动说明段落。', 'follow-up modifies the inserted suggestion, not the whole manuscript or a second insertion');
        await page.getByRole('button', { name: '采用修改', exact: true }).click();
        await page.waitForFunction(() => [...document.querySelectorAll('.news-edit-paragraph')].some(element => element.textContent === '简短的说明。'));
        const secondParagraph = page.getByRole('textbox', { name: '正文段落 2', exact: true });
        assert.equal(await textValue(secondParagraph), '简短的说明。');

        // A selection spanning paragraphs retains both boundary fragments and does not edit photo captions.
        const firstBeforeRange = await textValue(paragraph), secondBeforeRange = await textValue(secondParagraph);
        const photoCaptions = await page.locator('.news-edit-caption').allTextContents();
        await selectText(page, paragraph, 2, secondParagraph, 3);
        assert.equal(await page.getByRole('button', { name: '补全', exact: true }).isDisabled(), true);
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('保留全文事实，只改我选中的这些文字。');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '精简', exact: true }).click());
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        const ranged = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(':revision:'))
          .map(key => JSON.parse(localStorage.getItem(key)).payload).find(payload => payload.instruction === '保留全文事实，只改我选中的这些文字。'));
        assert.equal(ranged.target.ranges.length, 2);
        assert.equal(ranged.target.ranges[0].start, 2);
        assert.equal(ranged.target.ranges[1].end, 3);
        await snapshot('context-multi-paragraph');
        await page.getByRole('button', { name: '采用修改', exact: true }).click();
        await page.waitForTimeout(100);
        assert.ok((await textValue(paragraph)).startsWith(firstBeforeRange.slice(0, 2)));
        assert.ok((await textValue(secondParagraph)).endsWith(secondBeforeRange.slice(3)));
        assert.deepEqual(await page.locator('.news-edit-caption').allTextContents(), photoCaptions);
        await paragraph.click();
        await openBlockAI(page, paragraph);
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('补一段本次负责人在现场说的原话。');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '补段落', exact: true }).click());
        await page.getByText('请提供本次负责人的现场发言原文。', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: '采用修改', exact: true }).count(), 0, 'missing facts are a clarification, not invented prose');
        await snapshot('context-clarification');
        await page.getByRole('textbox', { name: '改稿要求', exact: true }).fill('负责人说：“大家交流得很充分。”');
        await confirmNewUsage(page, () => page.getByRole('button', { name: '发送', exact: true }).click());
        const clarification = await waitForRevisionRequest(page, '负责人说：“大家交流得很充分。”');
        assert.equal(clarification.mode, 'add_paragraph', 'answering the current fact question retains the original editing action');
        assert.ok(clarification.conversation.some(item => item.text === '补一段本次负责人在现场说的原话。'));
        assert.ok(clarification.conversation.some(item => item.text === '请提供本次负责人的现场发言原文。'));
        assert.equal(await page.locator('.news-chat-message').count(), 0, 'current clarification does not restore a transcript');
        await page.getByRole('button', { name: '采用修改', exact: true }).waitFor();
        await page.getByRole('button', { name: '放弃建议', exact: true }).click();
        await paragraph.click();
        await page.keyboard.press('Escape');
        assert.equal(await floating.isVisible(), false);
        await paragraph.click();
        await page.keyboard.type('人工增补');
        assert.equal(await floating.isVisible(), false, 'manual typing dismisses the popup without taking focus');
        await page.keyboard.press('ControlOrMeta+z');
        await page.waitForFunction(() => !document.querySelector('.news-edit-paragraph')?.textContent.includes('人工增补'));
        assert.equal((await textValue(paragraph)).includes('人工增补'), false, 'native editor undo restores text');

        // Changing workspace under the same account starts from a separate draft library.
        await page.goto(fixtureURL(base, { workspace: '900004', channel: 'wechat', entry: 'library' }));
        await page.getByRole('button', { name: '新建推文', exact: true }).waitFor();
        await page.getByText('还没有推文，点「新建推文」开始排版', { exact: true }).waitFor();
        assert.equal(await page.getByText('内容稿第二版', { exact: true }).count(), 0);

        // A different account in the original workspace has its own blank writer.
        await page.goto(fixtureURL(base, { user: '900004', channel: 'wechat' }));
        await material.waitFor();
        assert.equal(await material.inputValue(), '');
        assert.equal(await page.locator('.news-photo-strip figure').count(), 0);
        assert.equal(await page.locator('.news-result-pane').isVisible(), false);
        const credits = page.getByRole('checkbox', { name: '预留初审、终审署名', includeHidden: true });
        assert.equal(await credits.isChecked(), true);
        assert.equal(await credits.isVisible(), false, 'review credits stay in advanced settings');
        assert.equal(await page.getByRole('button', { name: 'AI 生成结构', exact: true }).count(), 0);
        await page.getByRole('textbox', { name: '详细信息补充', exact: true }).waitFor();
        const articleType = page.getByRole('combobox', { name: '文章类型', exact: true });
        await articleType.waitFor();
        await material.fill('学生进行了现场交流。');
        await page.getByRole('button', { name: '选择参考文章', exact: true }).click();
        const referenceDialog = page.getByRole('dialog').filter({ hasText: '选择参考文章' });
        await referenceDialog.getByRole('checkbox', { name: /校园交流范例/ }).check();
        assert.equal(await referenceDialog.getByRole('checkbox', { name: /未分析的范例/ }).isDisabled(), true);
        await snapshot('wechat-reference');
        await referenceDialog.getByRole('button', { name: '使用参考', exact: true }).click();
        await page.getByRole('button', { name: '选择参考文章', exact: true }).getByText('校园交流范例', { exact: true }).waitFor();
        await articleType.click();
        await page.getByRole('option', { name: '讲座交流', exact: true }).click();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:900004:900003') || '{}').formValues?.contentTemplate === 'lecture');
        await page.reload();
        await articleType.getByText('讲座交流', { exact: true }).waitFor();
        await page.getByRole('button', { name: '选择参考文章', exact: true }).getByText('校园交流范例', { exact: true }).waitFor();
        assert.equal(await page.getByRole('textbox', { name: '内容结构', exact: true }).count(), 0);
        await articleType.click();
        await page.getByRole('option', { name: '自定义结构', exact: true }).click();
        await page.getByRole('textbox', { name: '内容结构', exact: true }).fill('导语\n现场交流\n结尾');
        await page.locator('.news-more-options > summary').click();
        await credits.uncheck();
        await page.getByRole('button', { name: '保存模板', exact: true }).click();
        const templateDialog = page.getByRole('dialog').filter({ hasText: '保存内容模板' });
        await templateDialog.getByPlaceholder('例如：活动报道').fill('校园交流模板');
        await templateDialog.getByRole('checkbox', { name: '共享给当前小组' }).check();
        await templateDialog.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByText('模板已保存', { exact: true }).waitFor();
        await page.waitForFunction(() => {
          const draft = JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v2:900004:900003') || '{}');
          return draft.formValues?.contentTemplate === 'custom' && draft.formValues?.reviewCredits === false;
        });
        await page.reload();
        assert.equal(await page.getByRole('textbox', { name: '内容结构', exact: true }).inputValue(), '导语\n现场交流\n结尾');
        assert.equal(await credits.isChecked(), false);
        await articleType.getByText('校园交流模板 · 小组', { exact: true }).waitFor();
        await seedDraftOnReload(page, 'mamage.aiNewsWriter.draft.v2:900004:900003', {
          formValues: { sourceMaterial: '保留的活动材料' }, channelContent: {
            wechat_article: { title: '旧稿独立标题', markdownText: '旧稿正文没有一级标题。', photos: [] },
          }, activeChannelKey: 'wechat_article', selectedChannels: ['wechat_article'],
        });
        await page.getByRole('textbox', { name: '稿件标题', exact: true }).waitFor();
        await page.getByRole('tab', { name: '编辑', exact: true }).click();
        assert.equal(await page.getByRole('textbox', { name: '稿件标题', exact: true }).inputValue(), '旧稿独立标题');
        assert.equal(await textValue(page.getByRole('textbox', { name: '正文段落 1', exact: true })), '旧稿正文没有一级标题。');
        const legacyBody = page.getByRole('textbox', { name: '正文段落 1', exact: true });
        await legacyBody.click();
        await page.keyboard.press('Home');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        await composePinyin(page, 'zhong', '中', async () => {
          assert.equal(await floating.isVisible(), false, 'composition starts without the AI popup interrupting the editor');
        });
        assert.equal(await textValue(legacyBody), '旧稿中正文没有一级标题。');
        await page.keyboard.press('ControlOrMeta+z');
        await assertRange(legacyBody, 2);
        assert.equal(await textValue(legacyBody), '旧稿正文没有一级标题。');
        const beforeEnter = await textValue(legacyBody);
        await selectText(page, legacyBody, 2);
        await page.keyboard.press('Enter');
        assert.equal(await page.locator('.news-edit-paragraph').count(), 2, 'Enter splits a paragraph using the editor transaction');
        await page.keyboard.press('ControlOrMeta+z');
        await page.waitForFunction(() => document.querySelectorAll('.news-edit-paragraph').length === 1);
        assert.equal(await page.locator('.news-edit-paragraph').count(), 1);
        assert.equal(await textValue(legacyBody), beforeEnter);

        // Twelve separate edits retain exactly ten undo steps, including across reloads.
        const isolatedKey = 'mamage.aiNewsWriter.draft.v2:900004:900003';
        for (let index = 1; index <= 6; index++) {
          await legacyBody.click();
          await page.keyboard.press('ControlOrMeta+a');
          await page.keyboard.insertText(`独立正文修改 ${index}`);
          await page.waitForFunction(({ key, value }) => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.markdownText === value,
            { key: isolatedKey, value: `独立正文修改 ${index}` });
          await page.getByRole('textbox', { name: '稿件标题', exact: true }).fill(`独立标题修改 ${index}`);
          await page.waitForFunction(({ key, value }) => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.title === value,
            { key: isolatedKey, value: `独立标题修改 ${index}` });
        }
        assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.history.length, isolatedKey), 10);
        await page.reload();
        await waitForTitle(page, '独立标题修改 6');
        for (let index = 0; index < 10; index++) {
          await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
          await page.waitForFunction(({ key, length }) => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.history?.length === length,
            { key: isolatedKey, length: 9 - index });
        }
        assert.equal(await page.getByRole('button', { name: '撤销编辑', exact: true }).isDisabled(), true);
        assert.equal(await textValue(page.getByRole('textbox', { name: '稿件标题', exact: true })), '独立标题修改 1');
        assert.equal(await textValue(page.getByRole('textbox', { name: '正文段落 1', exact: true })), '独立正文修改 1');
        await page.getByRole('button', { name: '重做编辑', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent === '独立正文修改 2');
        await page.getByRole('textbox', { name: '正文段落 1', exact: true }).fill('撤销后开始新的编辑');
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.redoHistory?.length === 0, isolatedKey);
        assert.equal(await page.getByRole('button', { name: '重做编辑', exact: true }).isDisabled(), true);
        await page.getByRole('textbox', { name: '正文段落 1', exact: true }).click();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.press('Backspace');
        await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.markdownText === '', isolatedKey);
        assert.equal(await page.getByRole('button', { name: '撤销编辑', exact: true }).isVisible(), true, 'clearing the draft cannot hide its undo control');
        await page.getByRole('button', { name: '撤销编辑', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.news-edit-paragraph')?.textContent === '撤销后开始新的编辑');
        const chatState = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), `${draftKey}:wechat_article:chat`);
        assert.equal(chatState.messages, undefined, 'old transcript is removed from persisted UI state');
        assert.deepEqual(errors, []);
        assert.deepEqual(blocked, []);
        cases.push({ width, simpleStart: true, photoPicker: true, max30: true, refreshRecovery: true,
          oneSubmission: true, readRetry: true, staleReadProtected: true, explicitNames: true, directEditing: true, regenerationHistory: true,
          fastSwitchSaved: true, explicitWechatHandoff: true, isolatedWechatArticles: true, layoutBackupRestore: true,
          isolatedAccounts: true, isolatedWorkspaces: true, contentConfirmation: true,
          chatRevision: true, staleProposalProtected: true, aiLayoutRefresh: true, independentDraftRestore: true,
          scopedActions: true, cursorCompletion: true, paragraphInsertion: true, contextFollowUp: true, missingFactsClarification: true,
          contextualPopup: true, multiParagraphSelection: true, manualUndo: true, compositionGuard: true,
          singleEditNoTranscript: true, freshEditIsolated: true, unifiedAiManualUndo: true, exactTenUndoAcrossRefresh: true, redoBranchReset: true });
      } catch (error) {
        if (process.env.MAMAGE_NEWS_QA_SCREENSHOTS === '1') {
          await page.screenshot({ path: path.join(output, `failure-${width}.png`), fullPage: true });
        }
        console.error(`News usability ${width}px`, await page.locator('body').innerText().then(body => body.slice(-1200)));
        fs.writeFileSync(path.join(output, `failure-state-${width}.json`), JSON.stringify(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage))), null, 2));
        throw error;
      } finally { await context.close(); }
    }
    if (runs('image-pack')) {
      await verifyDraftImagePack(browser, base);
      cases.push({ editedPhotoOrder: true, copiedFigureCaptions: true, actualMediaBytes: true, missingPhotoPreflight: true });
    }
    if (runs('http-copy')) cases.push(await verifyInsecureCopy(browser, base));
    if (!selected.size) fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ passed: true, cases }, null, 2));
    console.log(JSON.stringify({ passed: true, cases }));
  } finally {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(dist, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
