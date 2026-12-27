// node --require ./scripts/run-regression.cjs scripts/test-xhs-local-images-browser.cjs
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(join(__dirname, '../../server/package.json'))('playwright');

async function run() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const origin = 'http://127.0.0.1';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      const name = url.pathname.slice(1);
      const file = name.includes('.') ? name : name + '.js';
      if (!['xhsLocalImages.js', 'newsWriterState.js', 'recordId.js', 'projectCalendar.js'].includes(file) &&
          !/^[\w-]+\.mjs$/.test(file)) return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: readFileSync(join(__dirname, '../src/utils', file)) });
    });
    await page.goto(origin);
    await page.evaluate(async () => {
      const { saveXhsLocalImages: save, importXhsLocalImages: add, readXhsLocalImage: read,
        cleanupXhsLocalImages: cleanup } = await import('/xhsLocalImages.js');
      const { newsDraftKey } = await import('/newsWriterState.js');
      const { normalizeXhsPages } = await import('/xhsPages.mjs');
      const scope = { userId: 7, workspaceId: 12 };
      const assert = (ok, message) => { if (!ok) throw new Error(message); };
      async function rejects(action, expected) {
        try { await action; } catch (error) {
          assert(expected.test(error.message), 'Unexpected rejection: ' + error.message);
          return;
        }
        throw new Error('Expected failure matching ' + expected);
      }

      // Generate fixtures in memory. No file picker, media requests or screenshots.
      const canvas = document.createElement('canvas');
      canvas.width = 37;
      canvas.height = 53;
      canvas.getContext('2d').fillRect(5, 6, 8, 9);
      const files = await Promise.all(['png', 'jpeg', 'webp'].map(async ext => {
        const type = 'image/' + ext;
        const blob = await new Promise(resolve => canvas.toBlob(resolve, type));
        return new File([blob], '海报.' + ext, { type });
      }));
      const pages = await save(files, scope);
      assert(normalizeXhsPages(pages)?.length === files.length, 'valid local pages');
      assert(new Set(pages.map(p => p.id)).size === 3 && !localStorage.length, 'unique IDs and no localStorage writes');
      for (const [i, file] of files.entries()) {
        const p = pages[i];
        assert(p.kind === 'local' && p.mime === file.type && p.name === file.name && p.size === file.size, 'ordered metadata');
        const result = await read(p, { userId: '7', workspaceId: '12' });
        const bytes = new Uint8Array(await file.arrayBuffer());
        assert(result.type === file.type && result.size === file.size &&
          new Uint8Array(await result.arrayBuffer()).every((b, n) => b === bytes[n]), 'original bytes');
      }
      const [png, jpg, webp] = files;
      const [cover, undo, redo] = pages;
      // Releasing an interrupted import must leave the entire previous draft intact.
      let discarded;
      await add([png, jpg], scope, added => { discarded = added; return false; });
      assert(discarded.length === 2, 'whole batch declined after leaving the editor');
      for (const page of discarded) await rejects(read(page, scope), /重新添加/);
      for (const page of pages) await read(page, scope);
      await rejects(read(cover, { ...scope, userId: 8 }), /重新添加/);
      await rejects(read(cover, { ...scope, workspaceId: 13 }), /重新添加/);
      await rejects(read({ ...cover, mime: 'image/webp' }, scope), /重新添加/);
      await rejects(read({ ...cover, size: cover.size + 1 }, scope), /重新添加/);
      await rejects(save([png], { userId: 7 }), /工作空间/);
      await rejects(read(cover, { workspaceId: 12 }), /登录/);
      const legacy = { userId: 7, workspaceId: null };
      const [old] = await save([png], legacy);
      await read(old, { ...legacy, workspaceId: 'legacy' });
      await rejects(read(old, scope), /重新添加/);

      const mib = 1024 * 1024;
      const large = new Blob([new Uint8Array(16 * mib)]);
      await rejects(save([new Blob([large, 'x'])], scope), /16 MiB/);
      await rejects(save(Array(7).fill(large), scope), /96 MiB/);
      await rejects(save(Array(31).fill(png), scope), /30/);
      const edit = async (file, change) => {
        const bytes = await file.arrayBuffer();
        change(new DataView(bytes), new Uint8Array(bytes));
        return new Blob([bytes], { type: file.type });
      };
      await rejects(save([png, new Blob(['<svg/>'], { type: 'image/png' })], scope), /格式/);
      await rejects(save([new Blob([jpg], { type: 'image/png' })], scope), /格式/);
      await rejects(save([jpg.slice(0, -2)], scope), /格式/);
      await rejects(save([await edit(png, view => view.setUint32(16, 12001))], scope), /尺寸/);
      await rejects(save([await edit(png, view => { view.setUint32(16, 5100); view.setUint32(20, 5100); })], scope), /尺寸/);
      const tag = text => new TextEncoder().encode(text);
      await rejects(save([await edit(png, (_, bytes) => bytes.set(tag('acTL'), 37))], scope), /动图/);
      await rejects(save([await edit(webp, (_, bytes) => bytes.set(tag('ANIM'), 12))], scope), /动图/);
      // Intact PNG signature and dimensions but undecodable pixels.
      await rejects(save([await edit(png, (_, bytes) => bytes.fill(0, 41, bytes.length - 12))], scope), /格式/);

      const originalAdd = IDBObjectStore.prototype.add;
      let writes = 0;
      IDBObjectStore.prototype.add = function (...args) {
        if (++writes === 2) throw new DOMException('test', 'QuotaExceededError');
        return originalAdd.apply(this, args);
      };
      try { await rejects(save([png, jpg], scope), /存储/); }
      finally { IDBObjectStore.prototype.add = originalAdd; }
      assert(writes === 2, 'failure injected after first write');

      const version = p => ({ extra: { xhsPages: [p] } });
      const key = newsDraftKey(7, 12, 'press_release');
      localStorage.setItem(key, JSON.stringify({ channelContent: { xiaohongshu: {
        ...version(cover), history: [version(undo)], redoHistory: [version(redo)],
      } } }));
      const [[live], [unused]] = await Promise.all([save([png], scope), save([png], scope)]);
      const options = { ...scope, activeDraft: version(live) };
      const base = newsDraftKey(7, 12);
      localStorage.setItem(base, '{');
      await rejects(cleanup(options), /核对/);
      await read(unused, scope);
      localStorage.removeItem(base);
      assert(await cleanup(options) === 1, 'no partial writes, only unused image removed');
      await rejects(read(unused, scope), /重新添加/);
      for (const p of [...pages, live]) await read(p, scope);
      await read(old, legacy);
      localStorage.removeItem(key);
      assert(await cleanup(options) === 3, 'reclaim after draft is removed');
      await read(live, scope);

      const legacyKey = newsDraftKey(7, null, 'xiaohongshu');
      localStorage.setItem(legacyKey, JSON.stringify({ channelContent: { xiaohongshu: { history: [version(old)] } } }));
      const [orphan] = await save([jpg], legacy);
      assert(await cleanup({ ...legacy, workspaceId: 'legacy', activeDraft: {} }) === 1, 'legacy protects history');
      await rejects(read(orphan, legacy), /重新添加/);
      await read(old, legacy);
      localStorage.removeItem(legacyKey);
      assert(await cleanup({ ...legacy, activeDraft: {} }) === 1, 'null and legacy share one scope');
      await rejects(read(old, legacy), /重新添加/);
      await read(live, scope);

      // Seed only the accounting keys, avoiding a 96 MiB fixture in the test.
      const nearFull = { userId: 7, workspaceId: 15 };
      await new Promise((resolve, reject) => {
        const open = indexedDB.open('mamage-xhs-local-images');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('images', 'readwrite');
          for (let i = 0; i < 6; i++) {
            tx.objectStore('images').add(png, [7, 15, 'seed' + i, 16 * mib - (i ? 0 : png.size)]);
          }
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          open.result.close();
        };
      });
      const results = await Promise.allSettled([save([png], nearFull), save([png], nearFull)]);
      assert(results.filter(r => r.status === 'fulfilled').length === 1, 'only one concurrent import fits');
      const full = results.find(r => r.status === 'rejected').reason;
      assert(full.code === 'XHS_STORAGE_FULL' && /96 MiB/.test(full.message), 'scoped capacity enforced');
      await read(results.find(r => r.status === 'fulfilled').value[0], nearFull);
      await save([png], scope);
    });
    console.log('Xiaohongshu local image storage passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
