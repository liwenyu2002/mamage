const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://news-task-recovery.fixture';
const wechat = 'wechat_article';

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-task-recovery-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'news-task-recovery-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import useNewsBatchProgress from './useNewsBatchProgress';
        import useWechatDraftRecovery from './useWechatDraftRecovery';
        import AiNewsWriter from './AiNewsWriter';
        window.events = { opened: [], delivered: [], revoked: [] };
        function Fixture() {
          const [scope, setScope] = React.useState('21');
          const [received, setReceived] = React.useState([]);
          const [editorDraft, setEditorDraft] = React.useState(null);
          const headers = React.useMemo(() => ({ 'X-Mamage-Unit-Id': scope, Authorization: 'Bearer fixture-only' }), [scope]);
          const tracking = useNewsBatchProgress(headers, received, jobs => {
            window.events.delivered.push(jobs);
            setReceived(previous => [...previous, ...jobs.map(job => job.jobId)]);
          }, {
            scopeKey: scope,
            onSourcesUnavailable: (jobs, context) => window.events.revoked.push({ jobs, context }),
          });
          const recovery = useWechatDraftRecovery('fixture:' + scope, (draft, id) => {
            window.events.opened.push({ draft, id });
            if (location.search === '?editor') setEditorDraft(draft);
          }, null, headers);
          React.useLayoutEffect(() => {
            window.actions = {
              restore: tracking.restoreBatchTracking, reconnect: tracking.reconnect, setScope, setReceived,
              open: key => recovery.open(recovery.drafts.find(item => item.key === key)),
              reload: recovery.reload,
            };
            window.view = {
              scope, batchId: tracking.batchId, batchStatus: tracking.batchStatus,
              jobs: tracking.channelJobs, error: tracking.trackingError, revalidating: tracking.revalidating,
              drafts: recovery.drafts.map(item => item.key), busy: Boolean(recovery.busy),
            };
          });
          return editorDraft ? <AiNewsWriter currentUser={{ id: 7 }} workspaceId={scope} initialChannelKey="wechat_article"
            draftStorageKey={'fixture-editor:' + scope} initialDraft={editorDraft} /> : null;
        }
        createAppRoot().render(<Fixture />);
      ` : null,
    }],
  });
  return {
    html: `<!doctype html><meta charset="utf-8"><div id="root"></div>
      <div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>
      <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
}

const job = (jobId, status, more = {}) => ({ channelKey: wechat, jobId, status, ...more });
const batch = (batchId, status, jobs, recovery) => ({ batchId, status, jobs, recovery, createdAt: '2026-06-20T10:00:00Z' });
const blocked = { errorCode: 'ACTIVITY_SOURCE_UNAVAILABLE', retryable: false, sourceKind: 'activity', error: '来源已撤回', result: null };

test('news tracking and recovery hooks', { timeout: 35000 }, async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function pageFor(t, handle, local, search = '') {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(6000);
    if (local) await page.addInitScript(draft => localStorage.setItem('fixture:21', JSON.stringify(draft)), local);
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      const asset = app.files.get(url.pathname);
      if (asset) return route.fulfill({ contentType: 'application/javascript', body: asset.code || asset.source });
      return handle(route, url, req.headers()['x-mamage-unit-id']);
    });
    await page.goto(origin + search);
    await page.waitForFunction(() => window.actions);
    return page;
  }

  const unpublished = {
    formValues: { sourceMaterial: '手工写的材料。' }, selectedChannels: [wechat],
    channelContent: { [wechat]: { title: '手工稿', markdownText: '手工正文。', manual: true } },
    selectedPhotos: [{ id: 10, projectId: 71, projectTitle: '陈旧相册', url: '/old-image-10.jpg' },
      { id: 11, projectId: 72, description: '陈旧图注', url: '/old-image-11.jpg' },
      { id: 12, projectId: 71, url: '/old-image-12.jpg' }],
  };
  const stationPhoto = (id, projectId) => ({ id, projectId, url: `/fresh-${id}.jpg`, projectTitle: '当前相册' });
  const openLocalDraft = async page => {
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    await page.evaluate(() => { void window.actions.open('fixture:21'); void window.actions.open('fixture:21'); });
    await page.waitForFunction(() => window.events.opened.length === 1);
  };

  await t.test('unpublished draft checks one scoped photo batch and flags moved and unavailable originals', async t => {
    const reads = [];
    const page = await pageFor(t, (route, url, unit) => {
      if (url.pathname === '/api/photos/station-items') {
        reads.push({ unit, ...route.request().postDataJSON() });
        return route.fulfill({ json: { items: [stationPhoto(10, 72), stationPhoto(11, 72)] } });
      }
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404, json: {} });
    }, unpublished, '?editor');
    await openLocalDraft(page);
    const [{ draft }] = await page.evaluate(() => window.events.opened);
    assert.deepEqual(reads, [{ unit: '21', projection: 'editor', photoIds: [10, 11, 12] }]);
    assert.deepEqual(draft.channelContent, unpublished.channelContent);
    assert.deepEqual(draft.selectedPhotos.map(photo => [photo.id, photo.url, photo.description]), [[11, '/fresh-11.jpg', '']]);
    assert.deepEqual(draft.photoRecovery.moved, [{ id: 10, projectId: 72 }]);
    assert.deepEqual(draft.photoRecovery.unavailable, [12]);
    const notice = page.getByRole('alert', { name: '恢复配图核对' });
    await notice.getByText('1 张配图已迁册，请核对后重新选择。').waitFor();
    await notice.getByRole('button', { name: '核对并重新选择配图' }).waitFor();
  });

  await t.test('a temporary photo read failure preserves the manuscript and retries once on demand', async t => {
    let reads = 0;
    const page = await pageFor(t, (route, url) => {
      if (url.pathname === '/api/photos/station-items') {
        if (++reads === 1) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({ json: { items: [stationPhoto(10, 71)] } });
      }
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404, json: {} });
    }, { ...unpublished, selectedPhotos: unpublished.selectedPhotos.slice(0, 1) }, '?editor');
    await openLocalDraft(page);
    const [{ draft }] = await page.evaluate(() => window.events.opened);
    assert.equal(draft.channelContent[wechat].markdownText, '手工正文。');
    assert.deepEqual(draft.selectedPhotos, []);
    assert.deepEqual(draft.photoRecovery.retry, [{ id: 10, projectId: 71 }]);
    const retry = page.getByRole('button', { name: '重试核对配图' });
    await retry.waitFor();
    assert.equal(reads, 1);
    await retry.evaluate(button => { button.click(); button.click(); });
    await retry.waitFor({ state: 'detached' });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('fixture-editor:21')).selectedPhotos[0]?.url === '/fresh-10.jpg');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fixture-editor:21')));
    assert.equal(saved.channelContent[wechat].markdownText, '手工正文。');
    assert.equal(reads, 2);
  });

  await t.test('switching workspace drops a late local photo recovery result', async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    const page = await pageFor(t, async (route, url) => {
      if (url.pathname !== '/api/photos/station-items') return route.fulfill({ json: { items: [] } });
      entered.resolve();
      await release.promise;
      return route.fulfill({ json: { items: [stationPhoto(10, 71)] } }).catch(() => {});
    }, unpublished);
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    await page.evaluate(() => { void window.actions.open('fixture:21'); });
    await entered.promise;
    await page.evaluate(() => window.actions.setScope('22'));
    await page.waitForFunction(() => window.view.scope === '22' && !window.view.busy);
    release.resolve();
    assert.deepEqual(await page.evaluate(() => window.events.opened), []);
  });

  await t.test('offline polling reconnects and keeps failure codes and revoked acknowledged job identities', async t => {
    const reads = [];
    let offline = true;
    const page = await pageFor(t, (route, url) => {
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      reads.push(Object.fromEntries(url.searchParams));
      if (offline) return route.abort('internetdisconnected');
      return route.fulfill({ json: batch(41, 'partial', [
        job(42, 'succeeded', blocked),
        { channelKey: 'weibo', jobId: 43, status: 'failed', errorCode: 'MODEL_OUTCOME_UNKNOWN', retryable: false, retryCount: 0,
          error: '请核对用量', result: null },
      ]) });
    });
    await page.evaluate(() => { window.actions.setReceived(['42']); window.actions.restore({ batchId: 41, batchStatus: 'running' }); });
    await page.waitForFunction(() => window.view.error === '连接暂时中断');
    assert.deepEqual(reads, [{ progress: '1', received: '42' }]);
    offline = false;
    await page.evaluate(() => window.actions.reconnect());
    await page.waitForFunction(() => window.view.batchStatus === 'partial');
    const result = await page.evaluate(() => ({ ...window.view, events: window.events }));
    assert.equal(result.error, '');
    assert.equal(result.jobs.weibo.retryable, false);
    assert.equal(result.jobs.weibo.retryCount, 0);
    assert.equal(result.jobs.weibo.errorCode, 'MODEL_OUTCOME_UNKNOWN');
    assert.equal(result.jobs[wechat].errorCode, blocked.errorCode);
    assert.equal(result.jobs[wechat].sourceKind, 'activity');
    assert.deepEqual(result.events.revoked.map(event => [event.context.batchId, event.jobs[0].jobId]), [[41, 42]]);
    assert.deepEqual(result.events.delivered, []);
    assert.deepEqual(reads, [{ progress: '1', received: '42' }, { progress: '1', verifySources: '1', received: '42' }]);
  });

  await t.test('explicit incremental revalidation clears its flag without redelivering acknowledged results', async t => {
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const reads = [];
    const done = job(47, 'succeeded', { result: null });
    const page = await pageFor(t, async (route, url) => {
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      reads.push([url.pathname, Object.fromEntries(url.searchParams)]);
      if (url.pathname.endsWith('/46')) {
        entered.resolve();
        await reply.promise;
        return route.fulfill({ json: batch(46, 'succeeded', [done]) });
      }
      return route.fulfill({ json: batch(48, 'failed', [job(49, 'failed', { error: '格式异常' })]) });
    });
    try {
      await page.evaluate(done => {
        window.actions.setReceived([47]);
        window.actions.restore({ batchId: 46, batchStatus: 'succeeded',
          channelJobs: { wechat_article: { jobId: done.jobId, status: done.status, error: null } } }, { revalidate: true });
      }, done);
      await entered.promise;
      assert.equal(await page.evaluate(() => window.view.revalidating), true);
    } finally { reply.resolve(); }
    await page.waitForFunction(() => window.view.batchStatus === 'succeeded' && window.view.revalidating === false);
    assert.deepEqual(await page.evaluate(() => window.events.delivered), []);
    await page.evaluate(() => {
      window.actions.setReceived([]);
      window.actions.restore({ batchId: 48, batchStatus: 'pending' });
    });
    await page.waitForFunction(() => window.view.batchStatus === 'failed');
    assert.deepEqual(reads, [
      ['/api/ai/news/batches/46', { progress: '1', verifySources: '1', received: '47' }],
      ['/api/ai/news/batches/48', { progress: '1' }],
    ]);
  });

  await t.test('changing the workspace cancels late polling and draft-list responses', async t => {
    const oldPoll = Promise.withResolvers();
    const oldList = Promise.withResolvers();
    const pollStarted = Promise.withResolvers();
    const reads = [];
    const page = await pageFor(t, async (route, url, unit) => {
      if (url.pathname.endsWith('/recoverable-drafts')) {
        if (unit === '21') await oldList.promise;
        return route.fulfill({ json: { items: [{ batchId: unit === '21' ? 51 : 61 }] } }).catch(() => {});
      }
      reads.push([unit, url.pathname]);
      if (unit === '21') { pollStarted.resolve(); await oldPoll.promise; }
      const id = unit === '21' ? 51 : 61;
      return route.fulfill({ json: batch(id, 'succeeded', [job(id + 1, 'succeeded', { result: { markdown: unit } })]) }).catch(() => {});
    });
    try {
      await page.evaluate(() => window.actions.restore({ batchId: 51, batchStatus: 'running' }, { revalidate: true }));
      await pollStarted.promise;
      await page.evaluate(() => window.actions.setScope('22'));
      await page.waitForFunction(() => window.view.scope === '22' && window.view.batchId === null &&
        !window.view.revalidating && window.view.drafts.includes('batch:61'));
      await page.evaluate(() => window.actions.restore({ batchId: 61, batchStatus: 'running' }));
      await page.waitForFunction(() => window.view.batchStatus === 'succeeded');
    } finally {
      oldList.resolve();
      oldPoll.resolve();
    }
    assert.deepEqual(reads, [['21', '/api/ai/news/batches/51'], ['22', '/api/ai/news/batches/61']]);
    const result = await page.evaluate(() => ({ drafts: window.view.drafts, ids: window.events.delivered.flat().map(item => item.jobId) }));
    assert.deepEqual(result, { drafts: ['batch:61'], ids: [62] });
  });

  const localDraft = {
    batchId: 71, batchStatus: 'succeeded', channelJobs: { [wechat]: job(72, 'succeeded') },
    formValues: { sourceMaterial: '过期报道', activitySources: [{ eventId: 4 }], highlights: '手填要点' },
    channelContent: { [wechat]: { title: '手改标题', markdownText: '手改正文', sourceJobId: 72 } },
    pendingResults: { [wechat]: { jobId: 72, result: { markdown: '待采用旧稿' } } }, processedJobIds: [72],
    selectedPhotos: [{ id: 88 }], selectedChannels: [wechat],
  };
  const recovery = { sourceStatus: 'unavailable', sourceMessage: '来源已撤回', sourceKind: 'activity', selectedPhotoIds: [],
    form: { sourceMaterial: '', activitySources: [] } };

  await t.test('local recovery checks once, preserves manual work and removes only the revoked offer', async t => {
    const opened = Promise.withResolvers();
    const release = Promise.withResolvers();
    let requests = 0;
    const page = await pageFor(t, async (route, url) => {
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      assert.equal(url.search, '?recover=1&summary=1', 'recover the form without another full copy of each result');
      requests++;
      opened.resolve();
      await release.promise;
      return route.fulfill({ json: batch(71, 'succeeded', [job(72, 'succeeded', { ...blocked, retryCount: 2 })], recovery) });
    }, localDraft);
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    try {
      await page.evaluate(() => { void window.actions.open('fixture:21'); void window.actions.open('fixture:21'); });
      await opened.promise;
    } finally { release.resolve(); }
    await page.waitForFunction(() => window.events.opened.length === 1 && !window.view.busy);
    const { draft } = await page.evaluate(() => window.events.opened[0]);
    assert.equal(requests, 1);
    assert.equal(draft.sourceStatus, 'unavailable');
    assert.equal(draft.sourceMessage, '来源已撤回');
    assert.equal(draft.sourceKind, 'activity');
    assert.deepEqual(draft.channelContent, localDraft.channelContent);
    assert.deepEqual(draft.formValues, { sourceMaterial: '', activitySources: [], highlights: '手填要点' });
    assert.deepEqual(draft.selectedPhotos, []);
    assert.deepEqual(draft.pendingResults, {});
    assert.equal(draft.channelJobs[wechat].retryable, false);
    assert.equal(draft.channelJobs[wechat].retryCount, 2);
    assert.equal(draft.channelJobs[wechat].sourceKind, 'activity');
  });

  await t.test('revoked activity recovery saves the independent publication and later interview notes in the editor', async t => {
    const source = { eventId: 4, assetId: 12, url: 'https://activity.test/12', version: 'a'.repeat(64), excerpts: ['过期报道'] };
    const clip = { kind: 'material', title: '另一篇报道', platformName: '公众号', url: 'https://published.test/9',
      text: '另一篇报道\n\n学生给出了新的方案。', separator: '\n\n' };
    const expected = clip.text + '\n\n采访记录：下周公布结果。';
    const page = await pageFor(t, (route, url) => {
      if (url.pathname.endsWith('/batches/71')) {
        return route.fulfill({ json: batch(71, 'succeeded', [job(72, 'succeeded', blocked)], recovery) });
      }
      return route.fulfill({ json: { items: [] } });
    }, { ...localDraft, selectedPhotos: [], publicationClips: [clip],
      formValues: { activitySources: [source], sourceMaterial: '过期报道\n\n' + source.url + '\n\n' + expected } }, '?editor');
    await openLocalDraft(page);
    await page.waitForFunction(() => localStorage.getItem('fixture-editor:21'));
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fixture-editor:21')));
    assert.equal(saved.formValues.sourceMaterial, expected);
    assert.deepEqual(saved.formValues.activitySources, []);
    assert.deepEqual(saved.publicationClips, [clip]);
    assert.deepEqual(saved.pendingResults, {});
    assert.equal(saved.channelContent[wechat].markdownText, '手改正文');
  });

  await t.test('offline local recovery opens the manual draft and marks it for revalidation', async t => {
    const page = await pageFor(t, (route, url) => url.pathname.endsWith('/recoverable-drafts')
      ? route.fulfill({ json: { items: [] } }) : route.abort('internetdisconnected'), localDraft);
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    await page.evaluate(() => window.actions.open('fixture:21'));
    const { draft } = await page.evaluate(() => window.events.opened[0]);
    assert.equal(draft.sourceStatus, 'unverified');
    assert.equal(draft.revalidateNewsSources, true);
    assert.deepEqual(draft.channelContent, localDraft.channelContent);
    assert.deepEqual(draft.pendingResults, {});
    assert.deepEqual(draft.processedJobIds, []);
  });

  await t.test('a late recovery response cannot replace a concurrent local edit or cross workspaces', async t => {
    let read = Promise.withResolvers();
    let gate = Promise.withResolvers();
    const page = await pageFor(t, async (route, url) => {
      if (url.pathname.endsWith('/recoverable-drafts')) return route.fulfill({ json: { items: [] } });
      read.resolve();
      await gate.promise;
      return route.fulfill({ json: batch(71, 'succeeded', [job(72, 'succeeded', blocked)], recovery) }).catch(() => {});
    }, localDraft);
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    try {
      await page.evaluate(() => { void window.actions.open('fixture:21'); });
      await read.promise;
      await page.evaluate(() => localStorage.setItem('fixture:21', JSON.stringify({ changed: true })));
    } finally { gate.resolve(); }
    await page.waitForFunction(() => !window.view.busy);
    assert.deepEqual(await page.evaluate(() => window.events.opened), []);
    await page.evaluate(draft => {
      localStorage.setItem('fixture:21', JSON.stringify(draft));
      window.dispatchEvent(new StorageEvent('storage', { key: 'fixture:21' }));
    }, localDraft);
    await page.waitForFunction(() => window.view.drafts.includes('fixture:21'));
    gate = Promise.withResolvers();
    read = Promise.withResolvers();
    try {
      await page.evaluate(() => { void window.actions.open('fixture:21'); });
      await read.promise;
      await page.evaluate(() => window.actions.setScope('22'));
      await page.waitForFunction(() => window.view.scope === '22' && !window.view.busy);
    } finally { gate.resolve(); }
    assert.deepEqual(await page.evaluate(() => window.events.opened), []);
  });
});
