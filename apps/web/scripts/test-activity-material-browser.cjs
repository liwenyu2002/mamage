const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const entry = path.resolve(__dirname, '../src/activity-material-fixture.jsx');
const origin = 'http://material.fixture';
const firstVersion = 'a'.repeat(64), secondVersion = 'b'.repeat(64);
const report = { title: '已确认报道', url: 'https://fixture.invalid/report', hasOriginal: true };
const original = '确认前的长文原文';
const revised = '更新后须再次核对的原文';

async function bundle(relatedReports = false) {
  // Use the real scrollable modal styles so a long excerpt cannot size the glass canvas to the entire article.
  const { build } = await import('vite');
  const { output } = await build({
    root: path.resolve(__dirname, '..'), configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: entry, output: { format: 'iife' } } },
    plugins: [{
      name: 'activity-material-fixture',
      resolveId(id) {
        if (id === entry) return entry;
      },
      load(id) {
        if (id !== entry) return;
        if (relatedReports) return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import RelatedReports from './RelatedReports.jsx';
          createRoot(document.getElementById('root')).render(<RelatedReports query="报道" />);
        `;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import ActivityLookup from './ActivityLookup.jsx';
          function Fixture() {
            const [open, setOpen] = React.useState(true);
            return open && <ActivityLookup intent={{ eventId: 10, assetId: 1 }} materialLimit={20000}
              onAppend={(text, sources) => { window.appended = { text, sources }; }}
              onClose={() => setOpen(false)} />;
          }
          createRoot(document.getElementById('root')).render(<Fixture />);
        `;
      },
    }],
  });
  const css = output.find(item => item.fileName.endsWith('.css')).source;
  return `document.head.appendChild(document.createElement('style')).textContent = ${JSON.stringify(css)};
${output.find(item => item.isEntry).code}`;
}

test('material append uses conditional confirmation, rereads changed previews, and accepts legacy responses', async t => {
  const code = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const mode of ['unchanged', 'changed', 'legacy', 'excerpt']) {
    await t.test(mode, async subtest => {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      page.setDefaultTimeout(process.env.CI ? 15000 : 5000);
      subtest.after(() => page.close());
      const requests = [];
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/') return route.fulfill({
          contentType: 'text/html; charset=utf-8', body: '<!doctype html><div id="root"></div><script src="/fixture.js"></script>',
        });
        if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: code });
        if (url.pathname !== '/api/activity-assets/events/10/material') return route.abort();
        const ifVersion = url.searchParams.get('ifVersion');
        requests.push({ ifVersion, versioned: url.searchParams.get('versioned'), assetId: url.searchParams.get('assetId') });
        if (mode === 'legacy') return route.fulfill({ json: { ...report, text: original } });
        if (!ifVersion) {
          const text = mode === 'excerpt' ? original + '\n' + '余'.repeat(21000) + '\n' + report.url : original;
          return route.fulfill({ json: { ...report, text, version: firstVersion } });
        }
        if (mode === 'changed' && ifVersion === firstVersion) {
          return route.fulfill({ json: { ...report, text: revised, version: secondVersion } });
        }
        return route.fulfill({ json: { unchanged: true } });
      });
      await page.goto(origin);
      const append = page.getByRole('button', { name: '追加到写作材料' });
      if (mode === 'excerpt') {
        const choose = page.getByRole('button', { name: '选段追加', exact: true });
        const excerpt = page.getByRole('dialog', { name: '选择报道原文段落' });
        const confirm = excerpt.getByRole('button', { name: '确认选段', exact: true });
        await choose.waitFor();
        assert.equal(await append.isDisabled(), true);
        await choose.click();
        await excerpt.waitFor();
        assert.equal(await confirm.isDisabled(), true);
        await excerpt.getByRole('checkbox', { name: /^余{5}/ }).check();
        await confirm.click();
        await excerpt.waitFor({ state: 'detached' });
        await page.getByRole('alert').getByText(/摘录和来源共超出/).waitFor();
        assert.equal(await append.isDisabled(), true);
        assert.equal(await page.evaluate(() => window.appended), undefined);
        await choose.click();
        await excerpt.getByRole('checkbox', { name: original, exact: true }).check();
        await confirm.click();
        await excerpt.waitFor({ state: 'detached' });
      } else await page.getByText(original, { exact: true }).waitFor();
      await append.click();
      if (mode === 'changed') {
        await page.getByRole('alert').getByText('资料已变化，请重新核对后追加').waitFor();
        await page.getByText(revised, { exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.appended), undefined);
        await append.click();
      }
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      assert.deepEqual(await page.evaluate(() => window.appended), {
        text: mode === 'excerpt' ? original + '\n\n' + report.url : mode === 'changed' ? revised : original,
        sources: [{ eventId: 10, assetId: 1, url: report.url, ...(mode !== 'legacy' && {
          title: report.title, version: mode === 'changed' ? secondVersion : firstVersion, excerpts: [mode === 'changed' ? revised : original],
        }) }],
      });
      assert.ok(requests.every(request => request.versioned === '1' && request.assetId === '1'));
      assert.deepEqual(requests.map(request => request.ifVersion),
        mode === 'legacy' ? [null, null] : mode === 'changed' ? [null, firstVersion, secondVersion] : [null, firstVersion]);
    });
  }
});


test('report reader rechecks a cached photo match before locating it in its own album', async t => {
  const code = await bundle(true);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(process.env.CI ? 15000 : 5000);
  const key = 'd'.repeat(64);
  const calls = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><div id="root"></div><script src="/fixture.js"></script>',
    });
    if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: code });
    const endpoint = url.pathname.replace('/api/activity-assets', '');
    if (endpoint === '/search') return route.fulfill({ json: { events: [{ id: 10, name: '报道活动',
      albums: [{ projectId: 71, title: '会务相册' },
        { projectId: 72, title: '融媒体相册', sectionId: 5, sectionName: '圆桌环节' }], reports: [{ ...report, id: 1 }] }] } });
    if (endpoint === '/albums/72/article-photos') {
      calls.push({ album: 72, ...Object.fromEntries(url.searchParams) });
      const state = url.searchParams.has('cached') ? 'ready' : 'partial';
      return route.fulfill({ json: { matches: [{ id: 1, state, photoIds: [] }] } });
    }
    if (endpoint === '/albums/71/articles/1' || endpoint === '/albums/72/articles/1') return route.fulfill({
      json: { blocks: [{ type: 'image', key, alt: '本册关联图' }, { type: 'image', key: 'e'.repeat(64), alt: '无匹配图' }] },
    });
    if (endpoint.startsWith('/albums/71/articles/1/images/') || endpoint.startsWith('/albums/72/articles/1/images/')) {
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"/>' });
    }
    if (endpoint === '/albums/71/article-photos') {
      calls.push(Object.fromEntries(url.searchParams));
      return route.fulfill({ json: { matches: [{ id: 1, imageMatches: { [key]: 99 } }] } });
    }
    return route.abort();
  });
  await page.goto(origin);
  const title = page.getByRole('button', { name: report.title, exact: true });
  await title.waitFor();
  assert.deepEqual(calls, []);
  await title.click();
  const dialog = page.getByRole('dialog', { name: report.title });
  const match = dialog.getByRole('button', { name: /在本册定位照片.*本册关联图/ });
  await match.waitFor();
  assert.equal(await dialog.getByRole('button', { name: /在本册定位照片/ }).count(), 1);
  assert.deepEqual(calls, [{ cached: '1', assetId: '1' }]);
  const select = dialog.getByRole('combobox', { name: '配图相册' });
  await select.click();
  await page.getByRole('option', { name: /融媒体相册.*圆桌环节/ }).click();
  await dialog.getByText('未找到相同照片', { exact: true }).waitFor();
  assert.equal(await match.count(), 0, 'switching must discard the previous photo links');
  const retry = dialog.getByRole('button', { name: '查找本册照片' });
  await retry.click();
  await dialog.getByText('部分配图暂时无法比对', { exact: true }).waitFor();
  await retry.waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'detached' });
  await page.goForward();
  await dialog.getByText('未找到相同照片', { exact: true }).waitFor();
  assert.equal(await match.count(), 0);
  assert.match(await select.innerText(), /融媒体相册/);
  await select.click();
  await page.getByRole('option', { name: '会务相册' }).click();
  await match.click();
  await page.waitForURL(url => url.searchParams.get('projectId') === '71' && url.searchParams.get('focusPhotoId') === '99');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(calls, [{ cached: '1', assetId: '1' }, { album: 72, cached: '1', assetId: '1' },
    { album: 72, assetId: '1' }, { album: 72, cached: '1', assetId: '1' },
    { cached: '1', assetId: '1' }, { cached: '1', assetId: '1' }]);
});

test('identical excerpts are not appended twice, URL edits retain the pin and removing A preserves B', () => {
  const { appendActivityMaterial, detachActivitySource, editSourceMaterial } = require('../src/utils/newsSourceLinks.js');
  const a = { eventId: 10, assetId: 1, url: report.url, version: firstVersion, excerpts: ['A 摘录'] };
  const b = { eventId: 10, assetId: 2, url: report.url, version: secondVersion, excerpts: ['B 摘录'] };
  const add = (form, ref) => appendActivityMaterial(form, '\n\n' + ref.excerpts[0] + '\n\n' + ref.url, [ref]);
  const both = add(add({ sourceMaterial: '手填材料' }, a), b);
  assert.deepEqual(add(both, a), both);
  assert.equal(add(both, { ...a, version: secondVersion }), null);
  const edited = editSourceMaterial(both, both.sourceMaterial.replaceAll(report.url, '编辑过的链接'));
  assert.deepEqual(edited.activitySources, [a, b]);
  const { form: detached, keptUncertain } = detachActivitySource(both, a);
  assert.equal(keptUncertain, false);
  assert.deepEqual(detached.activitySources, [b]);
  assert.doesNotMatch(detached.sourceMaterial, /A 摘录/);
  assert.match(detached.sourceMaterial, /B 摘录/);
  assert.ok(detached.sourceMaterial.includes(b.url));
});

test('deleting one whole report keeps only the other event at the shared URL', () => {
  const { appendActivityMaterial, editSourceMaterial } = require('../src/utils/newsSourceLinks.js');
  const source = (eventId, assetId, name, version) => ({
    eventId, assetId, url: report.url, version,
    excerpts: [name + '\n\n公众号 · 已确认报道', '存档原文\n同一篇报道正文'],
  });
  const a = source(10, 1, '开幕式', firstVersion);
  const b = source(11, 2, '闭幕式', secondVersion);
  const text = ref => ref.excerpts.join('\n' + ref.url + '\n\n');
  const add = (form, ref) => appendActivityMaterial(form, text(ref), [ref]);
  const both = add(add({ sourceMaterial: '手填材料' }, a), b);
  assert.deepEqual(both.activitySources, [a, b]);
  for (const kept of [a, b]) {
    const material = '手填材料\n\n' + text(kept);
    const edited = editSourceMaterial(both, material);
    assert.equal(edited.sourceMaterial, material);
    assert.deepEqual(edited.activitySources, [kept]);
    assert.equal(add(edited, { ...kept, version: 'c'.repeat(64) }), null);
  }
});

test('shared URL excerpts keep ambiguous identical text, bare links and edits pinned', () => {
  const { appendActivityMaterial, editSourceMaterial } = require('../src/utils/newsSourceLinks.js');
  const a = { eventId: 10, assetId: 1, url: report.url, version: firstVersion, excerpts: ['甲摘录'] };
  const b = { eventId: 11, assetId: 2, url: report.url, version: secondVersion, excerpts: ['乙摘录'] };
  const text = ref => ref.excerpts[0] + '\n\n' + ref.url;
  const add = (form, ref) => appendActivityMaterial(form, text(ref), [ref]);
  const both = add(add({}, a), b);
  assert.deepEqual(editSourceMaterial(both, text(b)).activitySources, [b]);
  for (const material of [report.url, '甲改写\n\n' + text(b), both.sourceMaterial.replace(report.url, '')]) {
    assert.deepEqual(editSourceMaterial(both, material).activitySources, [a, b]);
  }
  const same = { ...b, excerpts: a.excerpts };
  const identical = add(add({}, a), same);
  assert.equal(identical.sourceMaterial, text(a));
  assert.deepEqual(editSourceMaterial(identical, text(a)).activitySources, [a, same]);
  const links = [a, b].map(ref => ({ ...ref, excerpts: [] }));
  const bare = { sourceMaterial: report.url + '\n' + report.url, activitySources: links };
  assert.deepEqual(editSourceMaterial(bare, report.url).activitySources, links);
});

test('removing a source deletes only unique unchanged paragraphs and reports ambiguous text', () => {
  const { appendActivityMaterial, detachActivitySource } = require('../src/utils/newsSourceLinks.js');
  const a = { eventId: 10, assetId: 1, url: report.url, version: firstVersion,
    excerpts: ['甲独有。\n\n共有段。\n\n原文段。\n\n重复段。'] };
  const b = { eventId: 11, assetId: 2, url: 'https://fixture.invalid/other', version: secondVersion, excerpts: ['共有段。'] };
  const add = (form, ref) => appendActivityMaterial(form, `${ref.excerpts[0]}\n${ref.url}`, [ref]);
  const before = add(add({ sourceMaterial: '原有手填。\n\n重复段。' }, a), b);
  const edited = { ...before, sourceMaterial: before.sourceMaterial.replace('原文段。', '手工改写段。') };
  const { form, keptUncertain } = detachActivitySource(edited, a);
  assert.equal(keptUncertain, true);
  assert.deepEqual(form.activitySources, [b]);
  assert.doesNotMatch(form.sourceMaterial, /甲独有|原文段/);
  for (const text of ['原有手填。', '共有段。', '手工改写段。', b.url]) assert.ok(form.sourceMaterial.includes(text));
  assert.equal(form.sourceMaterial.match(/重复段。/g).length, 2);
  assert.ok(!form.sourceMaterial.includes(a.url));
});
