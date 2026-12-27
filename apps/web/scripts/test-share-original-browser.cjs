const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const dist = path.resolve(process.env.MAMAGE_SHARE_QA_DIST || path.join(__dirname, '../dist'));
const JSZip = require('jszip');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const focused = locator => locator.evaluate(element => element === document.activeElement);

async function main() {
  const images = {
    '/api/image/original.jpg': await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#547b9e' } }).jpeg().toBuffer(),
    '/api/image/thumb.jpg': await sharp({ create: { width: 160, height: 106, channels: 3, background: '#547b9e' } }).jpeg().toBuffer(),
    '/api/image/public.jpg': await sharp({ create: { width: 1000, height: 666, channels: 3, background: '#547b9e' } }).jpeg().toBuffer(),
  };
  const video = require('node:child_process').execFileSync(process.env.FFMPEG_PATH || 'ffmpeg',
    ['-v','error','-f','lavfi','-i','color=c=blue:s=160x96:r=4','-t','1','-c:v','libx264',
      '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const zipFixture = await new JSZip().file('中文相册/原图.jpg', images['/api/image/original.jpg'])
    .file('中文相册/缺失原图（高清版）.jpg', images['/api/image/public.jpg'])
    .generateAsync({ type: 'nodebuffer' });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const { pathname } = url;
    if (/^\/api\/share\/(?:paged|test-original)\/download$/.test(pathname)) {
      const [type, filename, bytes] = ({
        'fixture-download': ['application/zip', '中文相册.zip', zipFixture],
        'fixture-original': ['image/jpeg', '测试照片1.jpg', images['/api/image/original.jpg']],
        'fixture-rendition': ['image/jpeg', '缺失原图（高清版）.jpg', images['/api/image/public.jpg']],
        'fixture-video': ['video/mp4', '校园比赛.mp4', video],
      })[url.searchParams.get('ticket')] || [];
      if (!bytes) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` });
      res.end(bytes);
      return;
    }
    if (pathname === '/api/image/stream') { res.setHeader('Content-Type', 'video/mp4'); res.end(video); return; }
    if (images[pathname]) { res.setHeader('Content-Type', 'image/jpeg'); res.end(images[pathname]); return; }
    const file = path.join(dist, pathname);
    const entry = pathname.startsWith('/share/') ? 'public-share.html' : 'index.html';
    const target = file.startsWith(dist + '/') && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, entry);
    res.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fixtureOrigin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 390, 320]) {
      const context = await browser.newContext({ viewport: { width, height: 950 }, acceptDownloads: true });
      try {
        await context.addInitScript(dark => {
          localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark }));
        }, width !== 390);
        const requested = [], errors = [], popups = [];
        let releaseOldSearch, oldSearchStarted;
        const oldSearch = new Promise(resolve => { oldSearchStarted = resolve; });
        let searchCount = 0, retryDetail = false;
        const details = [], pageQueries = [], selections = [];
        let removedPhoto = false;
        const downloadChecks = [];
        const outsidePage = { id: 107, type: 'normal', title: '后页照片.jpg', url: '/api/image/original.jpg', thumbUrl: '/api/image/thumb.jpg' };
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin !== fixtureOrigin) return route.abort();
          if (!url.pathname.startsWith('/api/') || url.pathname.endsWith('/download')) return route.continue();
          requested.push(url.pathname);
          if (url.pathname === '/api/share/paged/download-ticket') {
            const selection = route.request().postDataJSON();
            selections.push(selection);
            if (selection.format === 'file') return route.fulfill({ json: { ticket: 'fixture-original' } });
            if (selection.photoIds.includes(3)) {
              removedPhoto = true;
              return route.fulfill({ status: 404, json: { error: 'PHOTO_NOT_FOUND' } });
            }
            return route.fulfill({ json: { ticket: 'fixture-download', highQualityCount: 1 } });
          }
          if (url.pathname === '/api/share/test-original/download-ticket') {
            const { photoIds, format } = route.request().postDataJSON();
            assert.equal(format, 'file');
            const ticket = { 1: 'fixture-original', 2: 'fixture-rendition', 4: 'fixture-video' }[photoIds[0]];
            return route.fulfill({ json: { ticket, highQualityCount: photoIds[0] === 2 ? 1 : 0 } });
          }
          if (url.pathname === '/api/share/paged') {
            if (url.searchParams.has('photoId')) {
              const id = Number(url.searchParams.get('photoId'));
              downloadChecks.push(id);
              return route.fulfill({ json: { photos: removedPhoto && id === 3 ? [] : [
                { id, title: '第' + id + '张', url: '/api/image/original.jpg', thumbUrl: '/api/image/thumb.jpg' },
              ] } });
            }
            const cursor = url.searchParams.get('cursor');
            pageQueries.push([cursor, url.searchParams.get('includeTimeline')]);
            const ids = cursor ? [3, 4] : [1, 2];
            return route.fulfill({json: {title: '翻页测试', limit: 2, hasMore: !cursor, nextCursor: cursor ? null : 'next-page',
              photos: ids.map(id => ({id, title: '第' + id + '张', url: '/api/image/original.jpg', thumbUrl: '/api/image/thumb.jpg'}))}});
          }
          if (url.pathname === '/api/faces/find-me/share') {
            const attempt = ++searchCount;
            if (attempt === 1) {
              oldSearchStarted();
              await new Promise(resolve => { releaseOldSearch = resolve; });
            }
            const ids = attempt === 1 ? [2] : attempt === 2 ? [107, 1] : [1];
            return route.fulfill({json: { matches: ids.map(photoId => ({photoId, title: '匹配照片' + photoId, thumbUrl: '/api/image/thumb.jpg'})) }});
          }
          if (url.pathname === '/api/share/test-original' && url.searchParams.has('photoId')) {
            const id = url.searchParams.get('photoId');
            details.push(id);
            if (retryDetail) { retryDetail = false; return route.fulfill({status: 503, json: {}}); }
            return route.fulfill({json: {photos: id === '107' ? [outsidePage] : []}});
          }
          if (url.pathname === '/api/image/stream') return route.fulfill({contentType: 'video/mp4', body: video});
          if (images[url.pathname]) return route.fulfill({ contentType: 'image/jpeg', body: images[url.pathname] });
          if (url.pathname === '/api/share/test-original') return route.fulfill({ json: { code:'test-original', shareType:'project', title:'测试相册',
            photos:[1, 2].map(id => ({ id, type:'normal', title:`测试照片${id}.jpg`,
              url:'/api/image/original.jpg', thumbUrl:'/api/image/thumb.jpg', publicDownloadUrl:'/api/image/public.jpg' })).concat([
                {id: 3, type: 'video', url: '/api/image/thumb.jpg?legacy', thumbUrl: '/api/image/thumb.jpg', title: '校园比赛'},
                {id: 4, type: 'video', url: '/api/image/thumb.jpg?legacy', thumbUrl: '/api/image/thumb.jpg', playbackUrl: '/api/image/stream', title: '校园比赛'},
              ]) } });
          return route.fulfill({ status:404, json:{} });
        });
        const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
        page.on('popup', popup => popups.push(popup));
        await page.goto(`http://127.0.0.1:${server.address().port}/share/test-original`);
        const photo = page.getByRole('button', { name:'查看第 1 张照片', exact:true }); await photo.waitFor();
        await photo.locator('img').evaluate(image => image.decode());
        assert.equal(await photo.locator('img').evaluate(image => image.naturalWidth),160);
        assert.equal(requested.includes('/api/image/original.jpg'),false,'loading the gallery never preloads the full image');
        await photo.click();
        const viewer = page.getByRole('dialog', { name:'照片查看器' }), media = viewer.locator('img.sv-media');
        const close = viewer.getByRole('button', { name: '关闭', exact: true });
        assert.equal(await viewer.getAttribute('aria-modal'), 'true');
        assert.equal(await focused(close), true, 'opening a viewer focuses its close button');
        await page.keyboard.press('Shift+Tab');
        const last = viewer.getByRole('button', { name: width > 768 ? '下一张' : '下载', exact: true });
        assert.equal(await focused(last), true);
        await page.keyboard.press('Tab');
        assert.equal(await focused(close), true, 'Tab wraps instead of reaching the background gallery');
        await page.keyboard.press('ArrowRight');
        await page.waitForURL(url => url.searchParams.get('previewId') === '2');
        await page.keyboard.press('ArrowLeft');
        await page.waitForURL(url => url.searchParams.get('previewId') === '1');
        await media.evaluate(image => image.decode());
        assert.equal(await media.evaluate(image => image.naturalWidth),160);
        await viewer.getByRole('button', { name:'原图', exact:true }).click();
        await page.waitForFunction(() => document.querySelector('img.sv-media')?.naturalWidth === 2400);
        assert.equal(await media.evaluate(image => image.naturalHeight),1600);
        const downloadEvent = page.waitForEvent('download');
        await viewer.getByRole('button', { name:'下载', exact:true }).click();
        const download = await downloadEvent, chunks = [];
        for await (const chunk of await download.createReadStream()) chunks.push(chunk);
        assert.equal(digest(Buffer.concat(chunks)),digest(images['/api/image/original.jpg']),'download bytes must match the actual original');
        assert.equal(new URL(download.url()).pathname,'/api/share/test-original/download');
        assert.equal(download.suggestedFilename(), '测试照片1.jpg');
        assert.equal(popups.length,0,'download must not open another window');
        await page.keyboard.press('ArrowRight');
        await page.waitForURL(url => url.searchParams.get('previewId') === '2');
        const renditionEvent = page.waitForEvent('download');
        await viewer.getByRole('button', { name: '下载', exact: true }).click();
        const rendition = await renditionEvent;
        assert.equal(rendition.suggestedFilename(), '缺失原图（高清版）.jpg');
        assert.deepEqual(fs.readFileSync(await rendition.path()), images['/api/image/public.jpg']);
        await viewer.getByRole('status').getByText('原图缺失，本次下载高清版。').waitFor();
        await page.keyboard.press('ArrowLeft');
        await page.waitForURL(url => url.searchParams.get('previewId') === '1');
        await page.keyboard.press('Escape');
        await viewer.waitFor({ state: 'detached' });
        assert.equal(await focused(photo), true, 'closing the viewer restores the triggering photo');
        await page.getByRole('button', {name: '查看第 3 张视频'}).click();
        await viewer.getByText('暂无可播放的视频').waitFor({timeout: 3500});
        assert.equal(await viewer.locator('video').count(), 0, 'A poster is not a playable video');
        assert.ok(await viewer.getByRole('button', {name: '下载', exact: true}).isDisabled());
        await page.keyboard.press('ArrowRight');
        await viewer.locator('video').waitFor();
        assert.equal(new URL(await viewer.locator('video').evaluate(el => el.src)).pathname, '/api/image/stream');
        const videoDownload = page.waitForEvent('download');
        await viewer.getByRole('button', {name: '下载', exact: true}).click();
        const movie = await videoDownload;
        const movieBytes = [];
        for await (const chunk of await movie.createReadStream()) movieBytes.push(chunk);
        assert.equal(digest(Buffer.concat(movieBytes)), digest(video));
        assert.equal(movie.suggestedFilename(), '校园比赛.mp4');
        await page.keyboard.press('Escape');
        const launch = page.getByRole('button', {name: '拍照找我', exact: true});
        const findMe = page.getByRole('dialog', {name: '拍照找我'});
        const search = async name => {
          await findMe.locator('input[type=file]:not([capture])').setInputFiles({name, mimeType: 'image/jpeg', buffer: images['/api/image/thumb.jpg']});
          await findMe.getByRole('button', {name: '开始找我'}).click();
        };
        await launch.click(); await search('first.jpg'); await oldSearch;
        await findMe.getByRole('button', {name: '关闭', exact: true}).click();
        await launch.click(); await search('second.jpg');
        const second = findMe.getByRole('button', {name: '匹配照片107', exact: true});
        await second.waitFor();
        releaseOldSearch();
        await page.waitForFunction(() => !document.querySelector('.findme-note[role=status]'));
        await second.click();
        await viewer.getByText('后页照片.jpg', {exact: true}).waitFor({timeout: 4000});
        assert.equal(await viewer.locator('.sv-counter').innerText(), '1 / 2 · 找我结果');
        await page.keyboard.press('ArrowRight');
        await viewer.getByText('测试照片1.jpg', {exact: true}).waitFor();
        assert.equal(await viewer.locator('.sv-counter').innerText(), '2 / 2 · 找我结果');
        await page.keyboard.press('ArrowRight');
        assert.equal(new URL(page.url()).searchParams.get('previewId'), '1');
        await page.keyboard.press('Escape');
        await launch.click(); await search('single.jpg');
        await findMe.getByRole('button', {name: '匹配照片1', exact: true}).click();
        assert.equal(await viewer.locator('.sv-counter').innerText(), '1 / 1 · 找我结果');
        await page.keyboard.press('Escape');
        retryDetail = true;
        await page.goto(page.url().split('?')[0] + '?previewId=107');
        await viewer.getByRole('button', {name: '重试'}).click();
        await viewer.getByText('后页照片.jpg', {exact: true}).waitFor();
        await page.keyboard.press('Escape');
        await photo.waitFor();
        await page.goto(page.url().split('?')[0] + '?previewId=108');
        await viewer.getByText('这张照片已移出分享或已删除').waitFor();
        assert.deepEqual(details, ['107', '107', '107', '108'], 'each off-page lookup requests only the selected ID');
        const galleryUrl = 'http://127.0.0.1:' + server.address().port + '/share/paged';
        await page.goto(galleryUrl);
        const layouts = page.getByRole('radiogroup', { name: '照片排列方式' });
        const masonry = layouts.getByRole('radio', { name: '瀑布流视图' });
        await masonry.click();
        assert.equal(await masonry.getAttribute('aria-checked'), 'true');
        await page.locator('.share-gallery-masonry').waitFor();
        await layouts.getByRole('radio', { name: '宫格视图' }).click();
        await page.locator('.share-gallery-grid').waitFor();
        await page.getByRole('button', { name: '选择', exact: true }).click();
        const first = page.getByRole('checkbox', { name: '选择第 1 张照片', exact: true });
        const dock = page.getByRole('toolbar', { name: '下载所选作品' });
        assert.ok(await first.evaluate(checkbox => {
          const canvas = checkbox.querySelector('canvas');
          const style = getComputedStyle(canvas);
          const button = checkbox.getBoundingClientRect();
          const paint = canvas.getBoundingClientRect();
          const card = checkbox.closest('.share-photo').getBoundingClientRect();
          return style.position === 'absolute' && style.pointerEvents === 'none' &&
            paint.left < button.left && paint.top < button.top &&
            button.right <= card.right && button.top >= card.top;
        }), 'the standalone public entry positions the shared checkbox canvas over its button');
        assert.ok(await dock.evaluate(toolbar => {
          const bounds = toolbar.getBoundingClientRect();
          const actions = [...toolbar.querySelectorAll('button')].map(button => button.getBoundingClientRect());
          return bounds.left >= 0 && bounds.right <= innerWidth &&
            actions.every((button, i) => button.right <= bounds.right && (!i || actions[i - 1].right <= button.left));
        }), 'the selection toolbar fits without overlapping buttons');
        await first.click();
        assert.equal(await first.getAttribute('aria-checked'), 'true');
        assert.equal(await viewer.count(), 0);
        await dock.getByText('已选 1 项').waitFor();
        const singleSelectedDownload = page.waitForEvent('download');
        await dock.getByRole('button', { name: '下载', exact: true }).click();
        assert.deepEqual(fs.readFileSync(await (await singleSelectedDownload).path()), images['/api/image/original.jpg']);
        await page.getByRole('button', {name: '加载更多照片'}).click();
        const fourth = page.getByRole('checkbox', { name: '选择第 4 张照片', exact: true });
        await page.getByRole('checkbox', { name: '选择第 3 张照片', exact: true }).click();
        await fourth.click();
        await dock.getByText('已选 3 项').waitFor();
        const downloadRequests = [];
        const onDownload = request => {
          if (new URL(request.url()).pathname === '/api/share/paged/download') downloadRequests.push(request);
        };
        page.on('request', onDownload);
        await dock.getByRole('button', { name: '下载', exact: true }).click();
        await page.getByRole('alert').filter({ hasText: /已保留其余 2 项.*再次点击下载/ }).waitFor();
        await dock.getByText('已选 2 项').waitFor();
        assert.equal(await page.getByRole('checkbox', { name: '选择第 2 张照片', exact: true }).isChecked(), false);
        assert.deepEqual(downloadChecks.slice().sort((a, b) => a - b), [1, 3, 4]);
        assert.deepEqual(downloadRequests, [], 'Removing stale IDs must not start a smaller archive silently');
        const selectedZipEvent = page.waitForEvent('download');
        await dock.getByRole('button', { name: '下载', exact: true }).click();
        const selectedZip = await selectedZipEvent;
        assert.equal(selectedZip.suggestedFilename(), '中文相册.zip');
        const archive = await JSZip.loadAsync(fs.readFileSync(await selectedZip.path()));
        assert.deepEqual(await archive.file('中文相册/原图.jpg').async('nodebuffer'), images['/api/image/original.jpg']);
        assert.deepEqual(await archive.file('中文相册/缺失原图（高清版）.jpg').async('nodebuffer'), images['/api/image/public.jpg']);
        await page.getByRole('status').getByText('1 项原图缺失，压缩包中已标记为高清版。').waitFor();
        assert.deepEqual(selections, [{ photoIds: [1], format: 'file' },
          { photoIds: [1, 3, 4], format: 'zip' }, { photoIds: [1, 4], format: 'zip' }]);
        page.off('request', onDownload);
        await dock.getByRole('button', { name: '全选', exact: true }).click();
        await dock.getByText('已选 3 项').waitFor();
        await dock.getByRole('button', { name: '完成', exact: true }).click();
        await page.getByRole('button', {name: '查看第 3 张照片'}).waitFor();
        assert.equal(await page.getByRole('button', {name: '加载更多照片'}).count(), 0);
        assert.equal(await page.locator('.share-gallery-toolbar strong').innerText(), '作品 3');
        assert.deepEqual(pageQueries, [[null, null], ['next-page', '0']]);
        assert.deepEqual(errors,[]);
        console.log(JSON.stringify({width,thumb:160,original:2400,originalDownload:true,videoDownload:true,
          selectedDownload:true,pagedFaceMatches:true,fullLastPage:true,directPreviewRetry:true,newWindow:false,passed:true}));
      } finally { await context.close(); }
    }
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
