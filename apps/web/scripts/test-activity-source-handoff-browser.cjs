const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const entry = path.resolve(__dirname, '../src/activity-source-handoff-fixture.jsx');
const origin = 'http://activity-source.fixture';

async function bundle() {
  const { rolldown } = await import('rolldown');
  const build = await rolldown({
    input: entry,
    platform: 'browser',
    transform: { jsx: 'react-jsx' },
    onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); },
    resolve: { extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs'] },
    plugins: [{
      name: 'activity-source-handoff-fixture',
      resolveId(id) {
        if (id === entry) return entry;
        if (id.endsWith('.css')) return '\0fixture-css';
      },
      load(id) {
        if (id === '\0fixture-css') return '';
        if (id !== entry) return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import ActivitySourceReview from './ActivitySourceReview';
          import RelatedReports from './RelatedReports';
          import { request } from './services/request';

          function Fixture() {
            const material = React.useRef(null);
            const [choose, setChoose] = React.useState(false);
            const [failure, setFailure] = React.useState(null);
            async function submit(testCase) {
              const sources = [
                { eventId: 24, assetId: 33, url: 'https://edition.invalid/article' },
                { eventId: 27, assetId: 37, url: 'https://edition.invalid/article' },
              ];
              try {
                await request('/api/ai/news/generate/batch', {
                  method: 'POST', data: { form: { activitySources: sources }, testCase },
                });
              } catch (error) {
                setFailure({ error, sources });
              }
            }
            return <>
              <RelatedReports query="精确报道标题"
                onWrite={(report, channel) => { window.selection = [report.eventId, report.id, channel]; }} />
              <textarea ref={material} aria-label="写作材料" defaultValue="原有采访稿和摘录" />
              <button onClick={() => submit('activity')}>生成</button>
              <button onClick={() => submit('other')}>模拟其他冲突</button>
              {failure && <ActivitySourceReview {...failure}
                onEdit={() => material.current.focus()} onChooseReplacement={() => setChoose(true)} />}
              {choose && <p role="status">已打开报道选择</p>}
            </>;
          }
          createRoot(document.getElementById('root')).render(<Fixture />);
        `;
      },
    }],
  });
  const { output } = await build.generate({ format: 'iife' });
  await build.close();
  return output[0].code;
}

test('exact title chooses its own archived edition; source warnings keep the manuscript intact', async t => {
  const code = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><div id="root"></div><script src="/fixture.js"></script>',
    });
    if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: code });
    if (url.pathname === '/api/activity-assets/search') {
      const sharedUrl = 'https://edition.invalid/article';
      const exact = { id: 33, title: '精确报道标题', url: sharedUrl, matchKinds: ['photo'], matchedPhotoId: 101 };
      return route.fulfill({ json: { events: [
        { id: 27, name: '另一场活动', albums: [{ projectId: 73, title: '精确报道标题' }],
          reports: [{ id: 37, title: '另一版报道', url: sharedUrl, excerpt: '正文提及精确报道标题' }] },
        { id: 24, name: '主会场', albums: [{ projectId: 71, title: '主会场相册' }], reports: [exact] },
        { id: 28, name: '分会场', albums: [{ projectId: 74, title: '分会场相册' }],
          reports: [{ ...exact, id: 38 }] },
      ] } });
    }
    if (url.pathname === '/api/activity-assets/albums/71/articles/33') {
      return route.fulfill({ json: { blocks: [{ type: 'paragraph', text: '精确版本归档正文' }] } });
    }
    if (url.pathname === '/api/activity-assets/albums/74/articles/38') {
      return route.fulfill({ json: { blocks: [{ type: 'paragraph', text: '分会场归档正文' }] } });
    }
    if (url.pathname === '/api/ai/news/generate/batch') {
      const { testCase } = route.request().postDataJSON();
      return route.fulfill({ status: 409, json: testCase === 'activity'
        ? { code: 'ACTIVITY_SOURCE_UNAVAILABLE', message: '有活动报道无法用于写稿，请删除旧报道及引用，或重新选取可用报道后提交。' }
        : { code: 'OTHER_CONFLICT', message: '另外的冲突' } });
    }
    return route.abort();
  });
  await page.goto(origin);
  const results = page.getByRole('region', { name: '相关报道' });
  const first = results.locator('.related-reports__item').first();
  await first.getByRole('button', { name: '主会场相册', exact: true }).waitFor();
  assert.equal(await results.locator('.related-reports__item').count(), 1);
  await first.getByText('配图出镜').waitFor();
  assert.equal(await first.getByRole('button', { name: /配图出镜/ }).count(), 0, 'no preview without a callback');
  await results.getByRole('button', { name: '展开更多' }).press('Enter');
  assert.equal(await results.locator('.related-reports__item').count(), 3);
  const alternate = results.getByRole('group', { name: '精确报道标题 分会场相册', exact: true });
  await alternate.waitFor();
  assert.equal(await first.getByRole('button', { name: '分会场相册', exact: true }).count(), 0);
  await first.locator('h3 button').press('Enter');
  const reader = page.getByRole('dialog');
  await reader.getByText('精确版本归档正文').waitFor();
  await reader.getByRole('button', { name: '用于写稿' }).click();
  assert.deepEqual(await page.evaluate(() => window.selection), [24, 33, undefined]);
  await page.keyboard.press('Escape');
  await reader.waitFor({ state: 'detached' });
  assert.equal(await results.locator('h3 button', { hasText: '精确报道标题' }).count(), 2);

  const readAlternate = alternate.getByRole('button', { name: '精确报道标题', exact: true });
  await readAlternate.press('Enter');
  await reader.getByText('分会场归档正文').waitFor();
  await reader.getByRole('button', { name: '用于写稿' }).click();
  assert.deepEqual(await page.evaluate(() => window.selection), [28, 38, undefined]);
  await page.keyboard.press('Escape');
  await reader.waitFor({ state: 'detached' });
  assert.ok(await readAlternate.evaluate(el => document.activeElement === el));

  const other = results.locator('.related-reports__item').filter({ has: page.getByRole('heading', { name: '另一版报道' }) });
  await other.getByRole('button', { name: '选择写稿平台' }).click();
  await page.getByRole('menuitem', { name: '公众号推文' }).click();
  assert.deepEqual(await page.evaluate(() => window.selection), [27, 37, 'wechat_article']);

  await page.getByRole('button', { name: '生成', exact: true }).click();
  const review = page.getByRole('region', { name: '活动报道可用性' });
  await review.getByRole('alert').filter({ hasText: '原稿已保留' }).waitFor();
  await review.getByText('本次提交带入的报道').waitFor();
  assert.deepEqual(await review.getByRole('listitem').allTextContents(), [
    '报道 33 · https://edition.invalid/article', '报道 37 · https://edition.invalid/article',
  ]);
  assert.equal(await review.getByText('仍可用于写作的来源').count(), 0);
  assert.equal(await review.getByText('已失效的来源').count(), 0);
  const field = page.getByRole('textbox', { name: '写作材料' });
  await review.getByRole('button', { name: '检查写作材料' }).click();
  assert.equal(await field.evaluate(el => el === document.activeElement), true);
  await review.getByRole('button', { name: '重新选取报道' }).click();
  await page.getByRole('status').getByText('已打开报道选择').waitFor();
  assert.equal(await field.inputValue(), '原有采访稿和摘录');
  await page.getByRole('button', { name: '模拟其他冲突' }).click();
  await review.waitFor({ state: 'detached' });
});
