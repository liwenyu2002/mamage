// Run after webpack: node apps/web/scripts/test-studio-entry-budget.cjs [dist] [scenario ...]
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const JSZip = require('jszip');
// Node builds ship different zlib variants, so identical chunks can cross a budget.
// Use JSZip's lockfile-pinned pako for reproducible gzip-5 sizes on every runner.
const { gzip } = createRequire(require.resolve('jszip'))('pako');
const { fixtureDist, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = process.argv[2] || fixtureDist('MAMAGE_STUDIO_DIST');
const wx = 'wechat-composer', channel = 'wechat_article', title = '活动纪实', text = '测试稿正文。';
const long = Array.from({ length: 90 }, (_, i) => '第' + (i + 1) + '段。' + '活动现场记录和采访原文。'.repeat(17))
  .concat('长稿最后一句。').join('\n\n');
const draftKey = 'mamage.aiNewsWriter.draft.v2:7:11';
const workflow = 'mamage.wechat.workflow.v1:7:11';
const articleKey = draftKey + ':article:saved';
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const fixtures = {
  '/api/users/me': { id: 7, name: '本地编辑', activeUnitId: 11, permissions: ['photos.view', 'projects.view', 'ai.generate'] },
  '/api/workspaces': { enabled: true, activeUnitId: 11, units: [{ id: 11, name: '测试组' }] },
  '/api/users/workspace-join/summary': { pendingCount: 0, canReview: false },
  '/api/photos/zip-direct': { jobs: [], items: [] }, '/api/projects/list': { list: [], total: 0, hasMore: false },
  '/api/ai/news/capabilities': { generationAvailable: false,
    channels: [channel, 'press_release', 'report_brief', 'weibo', 'xiaohongshu'].map(key => ({ key })) },
  '/api/ai/news/recoverable-drafts': { items: [] }, '/api/favorites': { list: [], items: [] },
  '/api/wechat-compositions': { items: [], list: [], total: 0 }, '/api/wechat-compositions/content-templates': { items: [] },
  '/api/wechat-style/blocks': { blocks: [] }, '/api/wechat-style/monitor-templates': { blocks: [], templates: [] },
  '/api/wechat-monitor/overview': { accounts: [], jobs: [] }, '/api/wechat-monitor/articles': { items: [], hasMore: false },
  '/api/video-projects': { list: [], items: [], total: 0 },
};

function manuscript(key, markdownText) {
  return { localDraftRevision: 'saved', activeChannelKey: key, selectedChannels: [key],
    channelContent: { [key]: { title, markdownText, manual: true } } };
}
function saved(stage, body = text) {
  const article = { title, markdown: body, photos: [] };
  const doc = [{ uid: 'p', kind: 'para', type: 'body', html: text }];
  const confirmed = { source: { title, doc }, article, signature: JSON.stringify([title, body]) };
  return {
    [workflow + ':active-article']: 'saved', [articleKey]: manuscript(channel, body),
    [workflow + ':article:saved']: { mode: 'ai', stage, ...(stage === 'styles' && { confirmed }) },
    ...(stage === 'styled' && { 'wechat-composer-draft.v2:7:11:ai:article:saved': { v: 5, title, doc, sourceDocument: article } }),
  };
}

// Cumulative response bytes (static text gzip-5, binary and fixture JSON at raw size), code requests, all requests.
const limits = {
  materials: [520000, 27, 35], picker: [530000, 29, 39], zip: [530000, 28, 37],
  article: [600000, 30, 39], word: [710000, 32, 41], preview: [615000, 33, 43],
  library: [600000, 31, 42], pack: [655000, 36, 50], styles: [475000, 26, 35], content: [650000, 35, 45],
  combined: [770000, 39, 55], transfer: [655000, 36, 48], hover: [695000, 36, 49],
  monitor: [375000, 20, 29], video: [405000, 18, 26],
};

// The editor engine and the picker can be anonymous vendor chunks. Match actual code, not the runtime's name map.
function features(url, js) {
  return [
    js.includes('ProseMirror-trailingBreak') && 'pm', js.includes('news-workspace') && 'writer',
    js.includes('app-photo-search-grid') && js.includes('search-photos-title') && 'global-photo-results',
    js.includes('project-card__thumb-grid') && js.includes('project-card__origin') && 'project-cards',
    js.includes('ppk-search-input') && js.includes('ppk-tabs') && 'wechat-photo-picker',
    js.includes('DELIVERY_MEDIA_LIMIT') && !js.includes('wxc-manager-new') && 'media-delivery',
    js.includes('wxc-manager-new') && 'composer', js.includes('news-photo-picker') && js.includes('选择活动照片') && 'picker',
    url.match(/\/bundle\.(photo-preview|news-draft-chat|video-render-copy|privacy-page|wechat-backup-compat)\./)?.[1],
    url.match(/\/bundle\.(news-article-editor|news-photo-picker|news-word-export|news-image-export|news-preview-export|media-delivery|news-word-photos|news-result-comparison|wechat-preview-qr|video-editor|wechat-writing|wechat-monitor)\./)?.[1],
  ].filter(Boolean);
}

async function measure({ browser, base }, { name, route, seed, run }) {
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1400, height: 900 } });
  try {
    await context.addInitScript(data => {
      localStorage.setItem('mamage_jwt_token', 'studio-offline');
      if (sessionStorage.seeded) return;
      for (const [key, value] of Object.entries(data)) localStorage.setItem(key, JSON.stringify(value));
      sessionStorage.seeded = '1';
    }, seed);
    const page = await context.newPage(), errors = [], rows = [], pending = new Set();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => {
      const req = route.request(), { origin, pathname } = new URL(req.url());
      if (origin === base) {
        if (req.method() === 'POST' && pathname === '/api/ai/news/render-preview')
          return route.fulfill({ contentType: 'image/png', body: pixel });
        if (req.method() === 'GET') {
          if (pathname === '/studio-pixel.png') return route.fulfill({ contentType: 'image/png', body: pixel });
          if (Object.hasOwn(fixtures, pathname)) return route.fulfill({ json: fixtures[pathname] });
          if (!pathname.startsWith('/api/')) return route.continue();
        }
      }
      errors.push('Unexpected ' + req.method() + ' ' + pathname);
      return route.abort();
    });
    let last = 0, previous = 0;
    page.on('request', req => {
      pending.add(req);
      if (/prefetch|prerender/.test(req.headers()['sec-purpose'] || req.headers().purpose)) errors.push('Speculative request');
    });
    page.on('requestfailed', req => { pending.delete(req); errors.push('Failed ' + new URL(req.url()).pathname); });
    page.on('response', async response => {
      const url = new URL(response.url()).pathname;
      try {
        assert.ok(response.ok(), response.status() + ' ' + url);
        const body = await response.body(), code = /\.(js|css)$/.test(url);
        const bytes = code || /\.(html|svg)$/.test(url) || response.request().isNavigationRequest()
          ? gzip(body, { level: 5 }).length : body.length;
        const css = url.endsWith('.css') && body.toString();
        if (css && rows.some(row => row.css === css)) errors.push('Duplicate stylesheet ' + url);
        rows.push({ url, bytes, code, css, tags: features(url, url.endsWith('.js') ? body.toString() : '') });
      } catch (error) { errors.push(url + ': ' + error.message); }
      finally { pending.delete(response.request()); last = Date.now(); }
    });

    async function check(stage, budget, allowed, { idle = false, delta = Infinity, restart = false } = {}) {
      const ready = rows.length, start = Date.now();
      // App schedules background panels with a 1600ms idle timeout. Network silence alone can miss them.
      while (pending.size || Date.now() < Math.max(last + 250, start + (idle ? 2050 : 250))) {
        assert.ok(Date.now() - start < 10000, name + ' did not settle: ' + pending.size + ' requests');
        await delay(40);
      }
      assert.deepEqual(errors, []);
      const sum = list => list.reduce((n, r) => n + r.bytes, 0);
      const code = rows.filter(r => r.code), add = rows.slice(previous).filter(r => r.code);
      const tags = new Set(rows.flatMap(r => r.tags)), permitted = allowed.split(' ');
      const [max, files, requests] = limits[budget];
      const stat = { name, stage, budget, max, total: sum(rows), jsCss: sum(code), files: code.length, requests: rows.length,
        afterReady: sum(rows.slice(ready)), addedCode: sum(add), chunks: add.map(r => r.url.slice(1)), pm: tags.has('pm') };
      console.log(JSON.stringify(stat));
      previous = rows.length;
      assert.equal(stat.pm, permitted.includes('pm'), name + '/' + stage + ' ProseMirror');
      assert.deepEqual([...tags].filter(tag => !permitted.includes(tag)), [], name + '/' + stage + ' unrelated bundle');
      assert.ok(stat.total <= max && code.length <= files && rows.length <= requests && stat.addedCode <= delta,
        name + '/' + stage + ' over ' + budget + ' budget ' + limits[budget] + ', code delta ' + delta);
      if (restart) { rows.length = 0; previous = 0; }
    }
    await page.goto(base + '/function/' + route, { waitUntil: 'domcontentloaded' });
    await run(page, check);
  } catch (error) { throw new Error(name + ' failed', { cause: error }); }
  finally { await context.close(); }
}

const cases = [];
const scenario = (name, route, seed, run) => cases.push({ name, route, seed, run });
const button = (p, name) => p.getByRole('button', { name, exact: true });
const field = (p, name) => p.getByRole('textbox', { name, exact: true });
const step = (p, name) => p.getByRole('navigation', { name: '公众号制作进度' }).getByRole('button', { name });
const idle = { idle: true }, noCode = { delta: 0 };
const rich = 'writer pm news-article-editor', library = 'wechat-writing composer';
const content = 'wechat-writing ' + rich, combined = content + ' composer';
const edit = '现场补记';
async function denySave(p, key) {
  await p.evaluate(key => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, value) {
      if (k === key) throw new DOMException('Full', 'QuotaExceededError');
      return save.call(this, k, value);
    };
  }, key);
}
async function expectProtected(p) {
  assert.equal(await p.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
}
async function inputArticle(p, expected = '') {
  const body = p.locator('.news-edit-document.ProseMirror[contenteditable=true]');
  await body.waitFor();
  if (!expected) {
    const heading = field(p, '稿件标题');
    assert.ok(await heading.getAttribute('placeholder'), 'A new manuscript must show where to type its title');
    await heading.fill(title);
  }
  await p.locator('details.news-source-editor summary').click();
  assert.ok(await field(p, '稿件正文').inputValue() === expected, 'Restored article differs from saved text');
  await body.locator('.news-edit-paragraph').last().click();
  await p.keyboard.press('End');
  const marker = expected.includes(edit) ? '接稿后修改' : edit;
  await p.keyboard.insertText(marker);
  await p.waitForFunction(value => document.querySelector('textarea[aria-label="稿件正文"]').value.includes(value), marker);
  assert.ok((await body.innerText()).includes(marker));
}
async function social(p, key, restored = false) {
  if (!restored) await p.locator('.news-note-editor').waitFor();
  if (key === 'xiaohongshu') {
    if (restored) assert.equal(await field(p, '笔记标题').inputValue(), title);
    else await field(p, '笔记标题').fill(title);
  }
  const body = field(p, key === 'weibo' ? '微博正文' : '笔记正文');
  if (restored) assert.equal(await body.inputValue(), text);
  await body.click();
  await body.fill(text + edit);
  assert.equal(await body.inputValue(), text + edit);
}
async function download(p, label, extension) {
  const [file] = await Promise.all([p.waitForEvent('download'), button(p, label).click()]);
  assert.ok(file.suggestedFilename().endsWith(extension));
  return fs.readFile(await file.path());
}
async function applyStyle(p, check, allowed, tried, applied) {
  await p.locator('.wechat-layout-templates > button').first().click();
  await button(p, '整篇试排').click();
  const trial = p.getByRole('dialog', { name: '整篇试排' });
  await trial.waitFor();
  assert.match(await trial.innerText(), /测试稿正文|现场补记/);
  await check('trial', tried, allowed, noCode);
  await button(trial, '使用此排版').click();
  await p.locator('#wxc-title-input').fill('排版可编辑');
  assert.equal(await p.locator('#wxc-title-input').inputValue(), '排版可编辑');
  await check('applied', applied, allowed + ' composer', { idle: true, delta: 125000 });
}

for (const key of ['xiaohongshu', 'weibo']) {
  scenario(key, key, {}, async (p, check) => {
    await social(p, key);
    await check('input', 'materials', 'writer', idle);
    if (key === 'xiaohongshu') {
      const picker = p.getByRole('dialog', { name: '选择活动照片' });
      for (const stage of ['picker', 'reopen']) {
        await button(p, '从图库选图').click();
        await picker.waitFor();
        await check(stage, 'picker', 'writer picker news-photo-picker', { delta: stage === 'picker' ? 9500 : 0 });
        await p.keyboard.press('Escape');
        await picker.waitFor({ state: 'hidden' });
      }
    } else {
      const archive = await JSZip.loadAsync(await download(p, '下载图文包', '.zip'));
      assert.equal(await archive.file('正文.txt').async('string'), text + edit);
      await check('zip', 'zip', 'writer media-delivery', { delta: 6000 });
    }
  });
  const draft = manuscript(key, text);
  draft.channelContent[key].extra = { plainBody: true, hashtags: [], deliveryPhotoIds: [] };
  scenario(key + 'Draft', key, { [draftKey + ':' + key]: draft }, async (p, check) => {
    await social(p, key, true);
    await check('resume', 'materials', 'writer', idle);
  });
}

for (const key of ['news', 'brief']) {
  scenario(key, key, {}, async (p, check) => {
    await button(p, '直接写稿').click({ trial: true });
    await check('no-draft', 'materials', 'writer', idle);
    await button(p, '直接写稿').click();
    await inputArticle(p);
    await check('input', 'article', rich, { idle: true, delta: 85000 });
    if (key === 'news') {
      const doc = await JSZip.loadAsync(await download(p, '导出 Word 文档', '.docx'));
      assert.ok((await doc.file('word/document.xml').async('string')).includes(edit));
      await check('word', 'word', rich + ' news-word-export', { delta: 115000 });
    } else {
      await p.getByRole('tab', { name: '预览', exact: true }).click();
      await button(p, '导出长图').click();
      assert.deepEqual(await download(p, '下载图片', '.png'), pixel);
      await check('preview', 'preview', rich + ' news-preview-export', { delta: 4000 });
    }
  });
}
scenario('unsaved', 'news', {}, async (p, check) => {
  await button(p, '直接写稿').click({ trial: true });
  await denySave(p, draftKey + ':press_release');
  await field(p, '采访记录').fill(text);
  await button(p, '重试保存').waitFor();
  await expectProtected(p);
  await check('materials-only', 'materials', 'writer', idle);
  await p.getByRole('button', { name: /切换编辑类型/ }).click();
  const cancel = p.waitForEvent('dialog').then(dialog => dialog.dismiss());
  await Promise.all([cancel, p.getByRole('menuitemradio', { name: '推文', exact: true }).click()]);
  assert.equal(new URL(p.url()).pathname, '/function/news');
  assert.equal(await field(p, '采访记录').inputValue(), text);
  await check('cancel', 'materials', 'writer', { idle: true, delta: 0 });
});

for (const key of ['news', 'wechat']) {
  const news = key === 'news', storage = news ? draftKey + ':press_release' : articleKey;
  scenario(key + 'Long', news ? 'news' : wx, news ? { [storage]: manuscript('press_release', long) } : saved('content', long),
    async (p, check) => {
      await inputArticle(p, long);
      await p.waitForFunction(([key, marker]) => localStorage.getItem(key).includes(marker), [storage, edit]);
      const value = await field(p, '稿件正文').inputValue();
      const budget = news ? 'article' : 'content', allowed = news ? rich : content;
      await check('resume-long', budget, allowed, { idle: true, restart: true });
      await p.reload({ waitUntil: 'domcontentloaded' });
      await p.locator('details.news-source-editor summary').click();
      assert.ok(await field(p, '稿件正文').inputValue() === value, 'Long article changed after reload');
      await check('reload', budget, allowed, idle);
    });
}

scenario('wechatNew', wx, {}, async (p, check) => {
  await button(p, '新建推文').click({ trial: true });
  await check('library', 'library', library, idle);
  await button(p, '新建推文').click();
  await button(p, 'AI 工作流').click();
  await button(p, '直接写稿').click({ trial: true });
  await check('no-draft', 'hover', library + ' writer', idle);
  await button(p, '直接写稿').click();
  await inputArticle(p);
  await check('input', 'combined', combined, { delta: 85000 });
  await button(p, '确认内容，选择样式').click();
  await applyStyle(p, check, combined, 'combined', 'combined');
});

scenario('manual', wx, {}, async (p, check) => {
  await button(p, '新建推文').click();
  await button(p, '自定义编辑台').click();
  await p.locator('#wxc-title-input').fill(title);
  assert.equal(await p.locator('#wxc-title-input').inputValue(), title);
  await check('input', 'library', library, idle);
});

scenario('write', wx, saved('content'), async (p, check) => {
  await inputArticle(p, text);
  await check('content', 'content', content, idle);
  await button(p, '确认内容，选择样式').click();
  await applyStyle(p, check, content, 'content', 'combined');
});

scenario('styles', wx, saved('styles'), async (p, check) => {
  await p.locator('.wechat-layout-templates > button').first().click({ trial: true });
  await check('styles', 'styles', 'wechat-writing', idle);
  await applyStyle(p, check, 'wechat-writing', 'styles', 'library');
});

scenario('styled', wx, saved('styled'), async (p, check) => {
  const paragraph = p.locator('.cve-para').first();
  assert.equal(await paragraph.innerText(), text);
  await paragraph.fill('排版修改');
  await button(p, '左右对照').click();
  await check('compare', 'library', library, idle);
  await step(p, /内容草稿/).click();
  await denySave(p, articleKey);
  await inputArticle(p, text);
  await p.locator('.wechat-autosave.is-error').waitFor();
  await check('unsaved', 'combined', combined, { delta: 178000 });
  await step(p, /排版稿/).click();
  assert.equal(await paragraph.innerText(), '排版修改');
  await step(p, /内容草稿/).click();
  assert.ok((await field(p, '稿件正文').inputValue()).includes(edit));
  assert.equal(await p.evaluate(key => localStorage.getItem(key).includes('现场补记'), articleKey), false);
  await expectProtected(p);
  await check('retained', 'combined', combined, noCode);
});

scenario('images', wx, saved('content', text + '\n\n![说明](/studio-pixel.png)'), async (p, check) => {
  await p.getByRole('tab', { name: '预览', exact: true }).click();
  await button(p, '图片包').click({ trial: true });
  await check('preview', 'content', content, idle);
  const archive = await JSZip.loadAsync(await download(p, '图片包', '.zip'));
  assert.deepEqual(await archive.file('图01.png').async('nodebuffer'), pixel);
  await check('images', 'pack', content + ' media-delivery', { delta: 6000 });
});

scenario('hover', wx, {}, async (p, check) => {
  await button(p, '新建推文').click({ trial: true });
  await check('library', 'library', library, idle);
  await p.getByRole('button', { name: /切换编辑类型/ }).click();
  const weibo = p.getByRole('menuitemradio', { name: '微博', exact: true });
  await weibo.hover();
  await p.mouse.move(1, 1);
  await delay(400);
  await check('transient', 'library', library, noCode);
  await weibo.hover();
  await delay(600);
  await check('dwell', 'library', library, noCode);
  await weibo.click();
  await social(p, 'weibo');
  await check('selected', 'hover', library + ' writer', { delta: 99000 });
});

scenario('transfer', 'xiaohongshu', {}, async (p, check) => {
  await social(p, 'xiaohongshu');
  await check('input', 'materials', 'writer', idle);
  await button(p, '转到其他平台').click();
  await button(p.getByRole('dialog', { name: '选一个编辑台' }), '公众号推文').click();
  const incoming = p.getByRole('dialog', { name: '取用小红书笔记稿件' });
  await incoming.waitFor();
  await check('offer', 'transfer', 'writer wechat-writing', { delta: 55000 });
  await button(incoming, '直接编辑').click();
  await inputArticle(p, text + edit);
  await check('accepted', 'transfer', content, { idle: true, delta: 82000 });
});

scenario('monitor', wx + '?view=monitor', {}, async (p, check) => {
  await p.getByText('尚未添加监控目标').waitFor();
  await check('monitor', 'monitor', 'wechat-monitor', idle);
});

scenario('video', 'video', {}, async (p, check) => {
  await button(p, '新建工程').click({ trial: true });
  assert.ok(await field(p, '工程名称').isEditable());
  await check('video', 'video', 'video-editor', idle);
});

async function runCases(cases) {
  const requested = process.argv.slice(3);
  const selected = requested.length ? requested.map(name => cases.find(item => item.name === name)) : cases;
  assert.ok(selected.length && selected.every(Boolean), 'Unknown scenario');
  for (let start = 0, batch = 9; start < selected.length; start += batch) {
    const web = await openOfflineWeb(chromium, dist);
    try { for (const item of selected.slice(start, start + batch)) await measure(web, item); }
    finally { await web.close(); }
  }
  console.log('Passed ' + selected.length + ' studio entry budgets');
}
module.exports = { runCases, wx, saved, long, articleKey, denySave, expectProtected, inputArticle };
if (require.main === module) runCases(cases).catch(error => { console.error(error); process.exitCode = 1; });
