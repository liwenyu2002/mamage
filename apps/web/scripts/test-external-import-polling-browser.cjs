const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const webpack = require('webpack');
const { openOfflineWeb } = require('./fixtures/offline-web.cjs');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const web = path.resolve(__dirname, '..');

async function buildFixture(directory) {
  const entry = path.join(directory, 'entry.jsx');
  const output = path.join(directory, 'dist');
  const importFrom = file => JSON.stringify(path.join(web, 'src', file));
  fs.writeFileSync(entry, `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import ExternalImportStatus from ${importFrom('ExternalImportStatus.jsx')};
    import { bindTabWorkspace, setToken } from ${importFrom('services/sessionToken.js')};
    import { startExternalImport } from ${importFrom('services/externalImportService.js')};

    setToken('isolated-import-fixture');
    let release = bindTabWorkspace({ 'x-mamage-unit-id': '1' });
    const noop = () => {};
    function Fixture() {
      const [version, refresh] = React.useReducer(n => n + 1, 0);
      window.fixture = {
        refresh,
        async start() {
          await startExternalImport({ projectId: 7, url: 'https://fixture.invalid/album' });
          refresh();
        },
        switchGroup() {
          release();
          release = bindTabWorkspace({ 'x-mamage-unit-id': '2' });
        }
      };
      return <ExternalImportStatus projectId={7} initialPhotoCursor={0} refreshKey={version}
        onPhotos={noop} onSections={noop} onSourceTitle={noop} />;
    }
    createRoot(document.getElementById('fixture')).render(<Fixture />);
  `);
  const compiler = webpack({
    mode: 'development', devtool: false, entry,
    output: { path: output, filename: 'fixture.js' },
    resolve: { modules: [path.join(web, 'node_modules'), 'node_modules'], extensions: ['.js', '.jsx', '.mjs', '.ts', '.tsx'] },
    module: { rules: [
      { test: /\.(jsx|ts|tsx)$/, exclude: /node_modules/, use: { loader: require.resolve('babel-loader'), options: {
        babelrc: false, configFile: false, presets: [[require.resolve('@babel/preset-react'), { runtime: 'automatic' }], require.resolve('@babel/preset-typescript')],
      } } },
      { test: /\.css$/, type: 'asset/source' },
    ] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(() => {
    if (error || stats.hasErrors()) reject(error || Error(stats.toString({ all: false, errors: true })));
    else resolve();
  })));
  fs.writeFileSync(path.join(output, 'index.html'),
    '<!doctype html><meta charset="utf-8"><div id="fixture"></div><script src="/fixture.js"></script>');
  return output;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 125; attempt++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail(label);
}

test('import polling refreshes sources on events and leaves idle job polls lightweight', { timeout: 40000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-import-poll-'));
  let offline, held;
  try {
    offline = await openOfflineWeb(chromium, await buildFixture(directory));
    const context = await offline.browser.newContext({ serviceWorkers: 'block' });
    await context.addInitScript(() => {
      const original = window.setTimeout.bind(window);
      window.setTimeout = (callback, ms, ...args) => original(callback,
        callback.name === 'refresh' && [2500, 6000, 10000, 15000].includes(ms) ? 90 : ms, ...args);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const requests = [];
    let jobs = [];
    let version = '初次';
    let sourceFailure = false;
    let listFailure = false;
    let holdNext = false;
    let access = { ownPhotosOnly: false, canSeeUrl: true };
    const rows = (unit, state) => (unit === '1' ? [11, 12] : [21]).map(id => ({
      id, title: `工作组 ${unit} 来源 ${id} ${state}`, domain: 'fixture.invalid',
      startedAt: '2026-12-26', photoCount: 10000,
      ...(unit !== '1' || access.canSeeUrl ? { url: 'https://fixture.invalid/source' } : {}),
    }));
    await context.route('**/api/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const unit = request.headers()['x-mamage-unit-id'];
      if (pathname === '/api/external-imports/jobs' && request.method() === 'POST') {
        jobs = [{ id: 3, projectId: 7, status: 'running', scanStatus: 'completed', finishedAt: null }];
        version = '发起后';
        return route.fulfill({ json: { jobId: 3 } });
      }
      if (pathname === '/api/external-imports/jobs') {
        const view = searchParams.get('view');
        requests.push({ unit, view });
        const currentJobs = unit === '1' ? jobs : [];
        const sources = rows(unit, version);
        if (view === 'jobs') {
          if (listFailure) { listFailure = false; return route.fulfill({ status: 500, json: { message: 'fixture list failure' } }); }
          if (unit === '1') return route.fulfill({ json: { jobs: currentJobs, sourceAccess: access } });
        }
        if (view === 'sources' && unit === '1') {
          if (sourceFailure) { sourceFailure = false; return route.fulfill({ status: 500, json: { message: 'fixture source failure' } }); }
          if (holdNext) {
            holdNext = false;
            held = deferred();
            await held.promise;
            try { return await route.fulfill({ json: { sources, sourceAccess: access } }); }
            catch (error) {
              if (!request.failure() && !/already handled|closed/i.test(error.message)) throw error;
              return;
            }
          }
          return route.fulfill({ json: { sources, sourceAccess: access } });
        }
        // The second workspace uses an older server which ignores the view parameter.
        return route.fulfill({ json: { jobs: currentJobs, sources } });
      }
      if (pathname === '/api/external-imports/jobs/3') {
        return route.fulfill({ json: { ...jobs[0], sourceTitle: 'Fixture import', counts: { done: 10000 } } });
      }
      if (pathname === '/api/external-imports/jobs/3/updates') {
        return route.fulfill({ json: { photos: [], sections: [], hasMore: false } });
      }
      return route.abort('blockedbyclient');
    });

    const reads = (view, unit = '1') => requests.filter(request => request.view === view && request.unit === unit).length;
    const source = name => page.getByText(name, { exact: true });
    await page.goto(offline.base);
    await source('工作组 1 来源 11 初次').waitFor();
    await source('工作组 1 来源 12 初次').waitFor();
    await waitFor(() => reads('jobs') >= 4, 'idle job polling did not continue');
    assert.equal(reads('sources'), 1);

    await page.evaluate(() => window.fixture.start());
    await source('工作组 1 来源 11 发起后').waitFor();
    await page.getByText('正在转存', { exact: true }).waitFor();
    jobs = [{ ...jobs[0], status: 'completed', finishedAt: '2026-12-26T12:00:00Z' }];
    version = '完成后';
    await source('工作组 1 来源 11 完成后').waitFor();
    await waitFor(() => reads('jobs') >= 7, 'terminal job polling did not continue');
    const settledReads = reads('sources');
    const jobReads = reads('jobs');
    await waitFor(() => reads('jobs') >= jobReads + 3, 'terminal idle job polling did not continue');
    assert.equal(reads('sources'), settledReads);

    listFailure = true;
    version = '轮询恢复';
    await source('工作组 1 来源 11 轮询恢复').waitFor();
    sourceFailure = true;
    version = '来源恢复';
    await page.evaluate(() => window.fixture.refresh());
    await source('工作组 1 来源 11 来源恢复').waitFor();
    await page.getByRole('alert').waitFor({ state: 'detached' });

    assert.equal(await page.getByRole('link', { name: '来源', exact: true }).count(), 2);
    access = { ownPhotosOnly: true, canSeeUrl: false };
    version = '权限收窄';
    await source('工作组 1 来源 11 权限收窄').waitFor();
    assert.equal(await page.getByRole('link', { name: '来源', exact: true }).count(), 0);

    holdNext = true;
    version = '旧组迟到';
    await page.evaluate(() => window.fixture.refresh());
    await waitFor(() => held, 'old workspace source request did not start');
    version = '新组';
    await page.evaluate(() => window.fixture.switchGroup());
    await source('工作组 2 来源 21 新组').waitFor();
    held.resolve();
    await waitFor(() => reads('jobs', '2') >= 3, 'new workspace job polling did not continue');
    assert.equal(await page.getByText(/工作组 1 来源/).count(), 0);
    assert.equal(reads('sources', '2'), 1);
    assert.ok(requests.every(request => request.view === 'jobs' || request.view === 'sources'));
    assert.deepEqual(errors, []);
  } finally {
    held?.resolve();
    if (offline) await offline.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
