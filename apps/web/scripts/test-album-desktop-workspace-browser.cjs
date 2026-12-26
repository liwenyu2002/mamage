const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const origin = 'http://album-desktop.fixture';
const root = path.resolve(__dirname, '..');

async function buildFixture() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/album-desktop-workspace-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'album-desktop-workspace-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import AlbumDesktop from './AlbumDesktop';
          import './global.css';
          const app = createAppRoot();
          app.render(<AlbumDesktop currentUser={{ id: 7 }}
            workspaceInfo={{ activeUnitId: 2, units: [{ id: 2, name: '测试小组' }] }}
            folderStyle="classic" onOpen={() => {}} />);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const styles = output.filter(item => item.fileName.endsWith('.css'))
    .map(item => `<link rel="stylesheet" href="/${item.fileName}">`).join('');
  const entry = output.find(item => item.isEntry);
  return {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div><script type="module" src="/${entry.fileName}"></script>`,
    files: new Map(output.map(item => ['/' + item.fileName, item])),
  };
}

async function main() {
  const { html, files } = await buildFixture();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const group = (id, name, projectIds, extra) => ({ id, name, projectIds, kind: 'manual', canEdit: true, ...extra });
    const album = (id, name, extra) => ({ id, name, count: 0, year: '2026', ...extra });
    const state = {
      albums: [album(10, 'Query Match'), album(11, 'Locked Match')],
      groups: [
        group('smart', 'Smart Folder', [], { kind: 'smart', rule: { year: '2026' } }),
        group('original', 'Original Folder', [10]),
        group('locked', 'Locked Folder', [11], { canEdit: false }),
        group('target', 'Target Folder', []),
      ],
      sharedAlbums: [album(20, 'Old Share', { isShared: true })], sharedFolders: [],
      sharingStatuses: { albums: {}, folders: {} },
      scope: { userId: 7, organizationId: 1, unitId: 2 },
      preferences: { pins: [], recentItems: [], colors: {} },
      canOrganize: true, workspaceRevision: 1, userRevision: 1,
    };
    const writes = [];
    let desktopReads = 0;
    await page.route('**/*', async route => {
      const { origin: requestedOrigin, pathname } = new URL(route.request().url());
      if (requestedOrigin !== origin) return route.abort();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const file = files.get(pathname);
      if (file) return route.fulfill({
        contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
        body: file.code || file.source,
      });
      if (pathname === '/api/album-desktop') {
        desktopReads++;
        return route.fulfill({ json: state });
      }
      if (pathname === '/api/album-desktop/state' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        writes.push(body);
        if (body.groups) { state.groups = body.groups; state.workspaceRevision++; }
        return route.fulfill({ json: { workspaceRevision: state.workspaceRevision, userRevision: state.userRevision } });
      }
      return route.fulfill({ json: [] });
    });

    await page.goto(origin + '/?folder=smart');
    const smart = page.getByRole('region', { name: 'Smart Folder内容' });
    const openMove = async name => {
      await smart.getByRole('button', { name: '文件操作 ' + name, exact: true }).click();
      await page.getByRole('menuitem', { name: '移动到…', exact: true }).click();
      return page.getByRole('dialog', { name: '移动相册到…' });
    };
    const picker = await openMove('Query Match');
    await picker.getByRole('button', { name: /Target Folder/ }).click();
    await picker.getByRole('button', { name: '移动', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].groups.map(({ id, projectIds }) => [id, projectIds]),
      [['smart', []], ['original', []], ['locked', [11]], ['target', [10]]]);

    const lockedPicker = await openMove('Locked Match');
    assert.equal(await lockedPicker.getByRole('button', { name: /Target Folder/ }).isDisabled(), true);
    await lockedPicker.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(writes.length, 1);

    await page.goto(origin + '/?folder=all&view=shared');
    const received = page.getByRole('tabpanel', { name: /分享给我的/ });
    await received.getByText('Old Share', { exact: true }).waitFor();
    const readsBeforeRefresh = desktopReads;
    state.sharedAlbums = [
      album(21, 'New Share', { isShared: true }),
      album(22, 'Folder Only Share', { isShared: true, viaFolderOnly: true }),
    ];
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await received.getByText('New Share', { exact: true }).waitFor();
    assert.equal(await received.getByText('Old Share', { exact: true }).count(), 0);
    assert.equal(await received.getByText('Folder Only Share', { exact: true }).count(), 0);
    assert.equal(desktopReads, readsBeforeRefresh + 1);
    console.log('PASS: classic smart-folder move, read-only membership and refreshed received album list');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
