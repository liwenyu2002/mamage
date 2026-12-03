const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const loadServer = require('node:module').createRequire(path.resolve(__dirname, '../../server/package.json'));
const sharp = loadServer('sharp');
const { chromium } = process.env.PLAYWRIGHT_MODULE ? require(process.env.PLAYWRIGHT_MODULE) : loadServer('playwright');
const root = process.env.MAMAGE_TEST_DIST || path.resolve(__dirname, '../dist');
const photos = Array.from({ length: 246 }, (_, i) => ({ id: String(1000 - i), photoId: String(1000 - i), projectId: 9, projectName: 'Test album', canEdit:true, editRevision:'fixture-revision',
  url: `https://profiles.test/${i}.svg`, thumbUrl: `https://profiles.test/${i}.svg`, title: `Photo ${i}`, width: 1600, height: 1000 }));
const avatar = color => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="${color}"/></svg>`)}`;
const avatarA = avatar('#c86666'), avatarB = avatar('#6699cc');
let releaseAvatar;
const avatarGate = new Promise(resolve => { releaseAvatar = resolve; });
let releaseProfile, profileGate, holdProfile = false;
let failReferencePage = true, deny = false, failNextPage = true, failAvatar = false, structuredConflict = false;
let releaseFaces, facesStarted;
const facesGate = new Promise(resolve => { releaseFaces = resolve; });
const sawFaces = new Promise(resolve => { facesStarted = resolve; });
const profileRequests = [], pageRequests = [], faceReads = [];
const nameSearches = [], writes = [], profileEdits = [], bindings = [], merges = [];
const server = http.createServer((req, res) => {
  const file = path.join(root, new URL(req.url, 'http://localhost').pathname);
  const target = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(root, 'index.html');
  res.setHeader('Content-Type', { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' }[path.extname(target)] || 'application/octet-stream');
  res.end(fs.readFileSync(target));
});
async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' }); page.setDefaultTimeout(12000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { localStorage.setItem('mamage_jwt_token', 'isolated-person-test'); localStorage.setItem('mamage-entry-pref', 'public'); });
    await page.route('https://profiles.test/**', route => route.fulfill({ contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000"><rect width="1600" height="1000" fill="#c2cbd0"/><circle cx="336" cy="375" r="24" fill="#da3e31"/></svg>' }));
    await page.route('https://profiles.test/broken-avatar.svg', route => route.fulfill({contentType:'image/svg+xml', body:'broken'}));
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url()), endpoint = url.pathname;
      let status = 200, body = {};
      if (endpoint === '/api/users/me') body = { id: 999, name: 'UI test', role: 'superadmin', metadataEditScope:'organization', permissions: ['photos.view', 'photos.edit', 'photos.update', 'faces.label', 'faces.merge', 'projects.update'] };
      else if (endpoint === '/api/workspaces') body = { enabled: false, units: [] };
      else if (endpoint === '/api/faces/103/person') body = {face:{id:103, faceNo:3, personId:null, label:'人脸#3', reviewReason:'前两位候选得分接近'}, relatedPhotos:[]};
      else if (endpoint === '/api/faces/104/person') {
        assert.equal(url.searchParams.get('reviewCandidates'), '1');
        const changed = bindings.some(item => item.reviewCandidate);
        const candidates = [{personId:'3', name:'林乔', department:'宣传部'}, {personId:'4', name:'刘恒', department:'体育部'}];
        body = {face:{id:104, faceNo:4, personId:null, reviewReason:'前两位候选得分接近'},
          relatedPhotos:[], reviewCandidates: changed ? candidates.slice(1) : candidates};
      }
      else if (endpoint === '/api/faces/label') {
        const change = request.postDataJSON(); bindings.push(change);
        if (change.reviewCandidate && change.personId === '3') {
          status = 409; body = { error:'FACE_REVIEW_CHANGED', message:'候选人物已变更' };
        } else if (!change.personId) { status=409; body = {error:'AMBIGUOUS_PERSON_NAME', message:'找到多份同名人物档案，请先核对要关联的人物。',
          candidates:[{personId:'3', name:'刘恒', employeeNo:'E3', department:'宣传部'},{personId:'4', name:'刘恒', employeeNo:'E4', department:'体育部'}]}; }
        else body = {person:{personId:'4', name:'刘恒'}, relatedPhotos:[]};
      }
      else if (endpoint === '/api/persons/1' && request.method() === 'PATCH') {
        writes.push(request.postDataJSON()); status = 409;
        body = { error: 'person name already exists', ...(structuredConflict ? { message: '该姓名已被其他有效人物使用，请先核对。', existingPersonId: '3' } : {}) };
      } else if (endpoint === '/api/persons/4' && request.method() === 'PATCH') {
        profileEdits.push(request.postDataJSON());
        body = {person: {personId:'4', name:'刘恒', employeeNo:'E4', department:'体育部', ...request.postDataJSON()}};
      } else if (endpoint === '/api/persons/merge') {
        merges.push(request.postDataJSON()); status = 409; body = {error:'请返回核对'};
      } else if (endpoint === '/api/persons') {
        nameSearches.push(url.searchParams.get('q'));
        body = { list: [{ personId: '3', name: '刘恒', employeeNo: 'E3', department:'宣传部', faceCount: 4 },
          { personId: '4', name: '刘恒', employeeNo: 'E4', department:'体育部', faceCount: 3 }], hasMore: false };
      } else if (/\/persons\/[134]\/faces$/.test(endpoint)) {
        assert.equal(url.searchParams.get('pageSize'), '4'); assert.equal(url.searchParams.get('compact'), '1');
        const id = endpoint.split('/')[3];
        assert.equal(url.searchParams.get('order'), 'albums');
        const more = url.searchParams.get('page') === '2';
        if (id === '4' && more && failReferencePage) {
          failReferencePage = false; status = 503; body = {error:'第二页暂不可用'};
        } else {
          body = { faces: [{ faceId: id + (more ? '02' : '01'), avatarDataUrl: avatarB, projectName: more ? '秋季交流会' : '新生讲座' }],
            total: id === '4' ? 2 : 1, hasMore: id === '4' && !more };
        }
      }
      else if (endpoint === '/api/projects/9') body = { id: 9, projectName: 'Test album', images: [photos[0]], photos: [photos[0]], photoCount: 1, timelineSections: [] };
      else if (endpoint === '/api/photos/1000') body = photos[0];
      else if (endpoint === '/api/photos/1000/faces') {
        faceReads.push(request.url()); facesStarted(); await facesGate;
        assert.equal(url.searchParams.get('compact'), '1');
        body = { faces: [101, 102, 103, 104].map((id, i) => ({ id, faceId: id, personId: i === 3 ? null : i === 2 ? 33 : i + 1, personName: ['Person A', 'Person B', '过期的缓存姓名'][i], photoId: 1000, faceNo: i + 1, left: .15 + i * .22, top: .25, width: .12, height: .25, unit: 'ratio', imageWidth: 1600, imageHeight: 1000 })) }; }
      else if (/\/faces\/(101|102)\/person$/.test(endpoint)) {
        profileRequests.push(request.url());
        const second = endpoint.includes('/102/');
        if (holdProfile && !second) {
          await profileGate;
          try { await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ person: { personId: '1', name: 'Person A' }, relatedPhotos: photos.slice(0, 24), total: 246, page: 1, hasMore: true }) }); } catch (_) { }
          return;
        }
        if (deny) { status = 403; body = { error: 'Access denied' }; }
        else { const compact = url.searchParams.get('compact') === '1'; body = { person: { personId: second ? '2' : '1', name: second ? 'Person B' : 'Person A' }, avatarFaceId: second ? '102' : '101',
          relatedPhotos: photos.slice(0, second ? 2 : compact ? 24 : 246), ...(compact ? { total: second ? 2 : 246, page: 1, pageSize: 24, hasMore: !second } : { avatarDataUrl: avatarA }) }; }
      } else if (endpoint === '/api/faces/101/avatar') {
        if (failAvatar === 'decode') return route.fulfill({json:{avatarDataUrl:'https://profiles.test/broken-avatar.svg'}});
        if (failAvatar) { await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Avatar unavailable"}' }); return; }
        await avatarGate;
        try { await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ avatarDataUrl: avatarA }) }); } catch (_) { }
        return;
      } else if (endpoint === '/api/faces/102/avatar') body = { avatarDataUrl: avatarB };
      else if (endpoint === '/api/persons/1/photos') {
        pageRequests.push(Number(url.searchParams.get('page')));
        if (failNextPage) { failNextPage = false; status = 503; body = { error: 'Please retry' }; }
        else body = { photos: photos.slice(24, 48), total: 246, page: 2, pageSize: 24, hasMore: true };
      } else if (endpoint === '/api/projects/import-status') body = { statuses: {} };
      else if (endpoint.startsWith('/api/photos/random')) body = { list: [] };
      else if (request.method() !== 'GET') throw new Error(`Unexpected write: ${request.method()} ${endpoint}`);
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/?projectId=9&photoId=1000`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '人脸框', exact: true }).click();
    await sawFaces;
    await page.getByRole('button', {name:'调色',exact:true}).click();
    await page.getByRole('region', {name:'照片调色'}).waitFor();
    await page.waitForTimeout(75);
    releaseFaces();
    assert.equal(faceReads.length,1,'The tone editor and visible overlay must share the pending face request');
    await page.getByRole('button', {name:'关闭调色',exact:true}).click();
    const faceA = page.locator('.viewer-face-box').filter({ hasText: 'Person A' });
    const faceB = page.locator('.viewer-face-box').filter({ hasText: 'Person B' });
    await faceA.waitFor(); const faceBox = await faceA.boundingBox();
    const started = Date.now(); await faceA.click();
    const panel = page.locator('.person-sheet-modal'); await panel.waitFor();
    await page.waitForFunction(() => !document.querySelector('.person-sheet-progress') && document.querySelector('.person-sheet-stats')?.textContent.includes('246'));
    assert.equal(await panel.locator('.person-sheet-card').count(), 24, 'Opening a person must render only the first page');
    assert.equal(new URL(profileRequests[0]).searchParams.get('compact'), '1');
    assert.equal(new URL(profileRequests[0]).searchParams.get('includeAvatar'), '0');
    assert(Date.now() - started < 1500, 'Slow avatar must not block profile details');
    assert.equal(await panel.locator('.person-sheet-loading').count(), 0);
    await page.waitForFunction(() => document.querySelector('.person-sheet-avatar img')?.naturalWidth > 0);
    const fallback = await panel.locator('.person-sheet-avatar').screenshot({animations:'disabled'});
    const { data, info } = await sharp(fallback).removeAlpha().raw().toBuffer({resolveWithObject:true});
    const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    assert.ok(data[center] > 190 && data[center + 1] < 110 && data[center + 2] < 100,
      'The selected face marker must be at the center while its server avatar is loading');

    await panel.getByRole('button', { name: /加载更多/ }).click(); await panel.getByRole('alert').waitFor();
    assert.equal(await panel.locator('.person-sheet-card').count(), 24, 'Keep existing photos if another page fails');
    await panel.getByRole('button', { name: /加载更多/ }).click(); await page.waitForFunction(() => document.querySelectorAll('.person-sheet-card').length === 48);
    assert.deepEqual(pageRequests, [2, 2]);
    await panel.getByRole('button', { name: '关闭', exact: true }).click(); await faceB.click();
    await page.waitForFunction(() => document.querySelector('.person-sheet-stats')?.textContent.includes('2') && document.querySelector('.person-sheet-avatar img')?.src.includes('6699cc'));
    releaseAvatar(); await page.waitForTimeout(100);
    assert.equal(await panel.locator('.person-sheet-avatar img').getAttribute('src'), avatarB, 'Late avatar must not replace another person');
    await page.screenshot({ path: '/tmp/mamage-person-profile-desktop.png', fullPage: true });
    await panel.getByRole('button', { name: '关闭', exact: true }).click();
    assert.deepEqual(await faceA.boundingBox(), faceBox, 'Opening profiles must not change face box placement');
    profileGate = new Promise(resolve => { releaseProfile = resolve; }); holdProfile = true;
    await faceA.click(); await panel.locator('.person-sheet-progress').waitFor();
    await panel.getByRole('button', { name: '关闭', exact: true }).click(); await faceB.click();
    await page.waitForFunction(() => document.querySelector('.person-sheet-stats')?.textContent.endsWith('2') && document.querySelector('.person-sheet-avatar img')?.src.includes('6699cc'));
    releaseProfile(); holdProfile = false; await page.waitForTimeout(100);
    assert.equal(await panel.locator('.person-sheet-card').count(), 2, 'Late profile must not replace another person');
    assert.equal(await panel.locator('.person-sheet-avatar img').getAttribute('src'), avatarB);
    await panel.getByRole('button', { name: '关闭', exact: true }).click();
    failAvatar = true;
    await page.setViewportSize({ width: 390, height: 844 }); await faceA.click();
    await page.waitForFunction(() => document.querySelectorAll('.person-sheet-card').length === 24);
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Mobile profile must not overflow');
    await page.screenshot({ path: '/tmp/mamage-person-profile-mobile.png', fullPage: true });
    await panel.getByRole('button', { name: '关闭', exact: true }).click();
    failAvatar = 'decode';
    await Promise.all([page.waitForResponse('https://profiles.test/broken-avatar.svg'), faceA.click()]);
    await page.waitForFunction(() => {
      const image = document.querySelector('.person-sheet-avatar img');
      return image && !image.src.includes('broken-avatar') && image.naturalWidth > 0;
    });
    for (const modern of [false, true]) {
      structuredConflict = modern;
      await panel.getByPlaceholder('输入人物姓名').fill('刘恒');
      await panel.getByRole('button', { name: '保存姓名', exact: true }).click();
      await panel.locator('.person-sheet-error').waitFor();
      const message = await panel.locator('.person-sheet-error').innerText();
      assert.match(message, /姓名.*(存在|使用)|同名/, 'Duplicate names must explain the conflict in Chinese, including legacy responses');
      assert(!message.includes('person name already exists'), 'Do not expose raw server errors');
      assert.equal(await page.locator('.mamage-toast.is-error').count(), 0, 'Name conflict must not duplicate the inline error with floating toasts');
      assert.match(await panel.locator('.person-sheet-stats').innerText(), /246/, 'Name conflict must not hide the loaded photo total');
      if (modern) await page.screenshot({ path: '/tmp/mamage-person-name-conflict-action-mobile.png', fullPage: true });
      await panel.getByRole('button', { name: '查找同名人物', exact: true }).click();
      await panel.getByRole('button', { name: /刘恒.*#3/ }).waitFor();
      assert.equal(await panel.getByRole('textbox', { name: '搜索待合并人物' }).inputValue(), '刘恒');
      assert(nameSearches.includes('刘恒'), 'Search must start with the conflicting name');
      assert.equal(writes.length, modern ? 2 : 1, 'Conflicts must not automatically merge or retry writes');
      assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Mobile conflict actions must not overflow');
      if (modern) await page.screenshot({ path: '/tmp/mamage-person-name-conflict-mobile.png', fullPage: true });
      if (modern) {
        const first = panel.getByRole('button', {name: /刘恒.*#3/});
        const second = panel.getByRole('button', {name: /刘恒.*#4/});
        await first.click();
        const left = panel.locator('.person-profile-editor').first(), right = panel.locator('.person-profile-editor').last();
        await left.getByRole('button', {name: /^资料/}).click();
        assert.equal(await left.getByRole('textbox', {name: '姓名'}).inputValue(), 'Person A');
        await left.getByRole('button', {name:'取消'}).click();
        await right.getByRole('button', {name: /^资料/}).click();
        await right.getByRole('textbox', {name:'职位/身份'}).fill('甲档案的草稿');
        await second.click();
        assert.equal(await right.locator('input').count(), 0, 'Switching the selected person closes its previous draft');
        await right.getByRole('button', {name: /^资料/}).click();
        assert.equal(await right.getByRole('textbox', {name:'学工号'}).inputValue(), 'E4');
        assert.equal(await right.getByRole('textbox', {name:'职位/身份'}).inputValue(), '');
        await right.getByRole('textbox', {name:'职位/身份'}).fill('指导老师');
        await right.getByRole('button', {name:'保存资料'}).click();
        await right.getByRole('button', {name: /^资料/}).waitFor();
        assert.deepEqual(profileEdits, [{title:'指导老师'}]);
        await right.getByRole('button', {name: /^资料/}).click();
        assert.equal(await right.getByRole('textbox', {name:'职位/身份'}).inputValue(), '指导老师');
        await right.getByRole('button', {name:'取消'}).click();
        const refs = panel.locator('.person-reference-choice');
        assert.equal(await refs.count(), 2);
        assert.equal(await refs.first().getAttribute('aria-pressed'), 'false');
        await panel.getByRole('button', {name:'下一步'}).click();
        await panel.getByRole('button', {name:'确认合并'}).click();
        await panel.locator('.person-merge-submit-error').waitFor();
        assert.deepEqual(merges[0].referenceFaceIds, [], 'Displayed faces alone do not constitute explicit reviews');
        await panel.getByRole('button', {name:'返回', exact:true}).click();
        await refs.first().click();
        const samples = panel.locator('.person-merge-sample').last();
        await samples.getByRole('button', {name:'更多人脸'}).click();
        await samples.getByRole('alert').waitFor();
        assert.equal(await refs.first().getAttribute('aria-pressed'), 'true');
        await samples.getByRole('button', {name:'重试'}).click();
        const older = samples.getByRole('button', {name:/用作人工参考照，秋季交流会/});
        await older.click();
        assert.equal(await refs.count(), 3);
        const referenceDir = path.resolve(__dirname,'../../../.local/person-profile-qa');
        fs.mkdirSync(referenceDir,{recursive:true});
        await panel.getByRole('region',{name:'合并人物'}).screenshot({path:path.join(referenceDir,'explicit-reference-mobile.png'),animations:'disabled'});
        await panel.getByRole('button', {name:'下一步'}).click();
        await panel.getByText('已点选 2 张人工参考照。').waitFor();
        await panel.getByRole('button', {name:'确认合并'}).click();
        await panel.locator('.person-merge-submit-error').waitFor();
        assert.deepEqual(merges[1].referenceFaceIds, ['101','402']);
        assert.equal(merges[1].referenceSelection, 'manual');
        await panel.getByRole('button', {name:'返回', exact:true}).click();
      }
      await panel.getByRole('button', { name: '取消', exact: true }).click();
    }
    await panel.getByRole('button', { name: '关闭', exact: true }).click();
    await page.locator('.viewer-face-box').nth(2).click();
    await panel.getByText('待核对 · 前两位候选得分接近').waitFor();
    assert.equal(await panel.getByPlaceholder('输入姓名并绑定到该人脸').inputValue(), '');
    assert.equal(await panel.getByRole('button', {name:'合并人物'}).count(), 0);
    const reasonDir = path.resolve(__dirname, '../../../.local/person-profile-qa');
    fs.mkdirSync(reasonDir, {recursive:true});
    await panel.screenshot({path:path.join(reasonDir,'unassigned-review-mobile.png'), animations:'disabled'});
    await panel.getByPlaceholder('输入姓名并绑定到该人脸').fill('刘恒');
    await panel.getByRole('button', {name: '保存姓名'}).click();
    const choices = panel.getByRole('region', {name: '选择同名人物'});
    await choices.getByRole('button', {name: /刘恒.*体育部.*E4/}).click();
    await choices.locator('.person-merge-faces img').first().waitFor();
    const artifactDir = path.resolve(__dirname, '../../../.local/person-profile-qa');
    fs.mkdirSync(artifactDir, {recursive: true});
    assert.ok((await choices.boundingBox()).width > 255, 'Disambiguation should use the sheet width on a phone');
    await choices.screenshot({path: path.join(artifactDir, 'same-name-selection-mobile.png'), animations:'disabled'});
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.deepEqual(bindings, [{faceId:'103', personName:'刘恒'}]);
    await choices.getByRole('button', {name: '关联到所选人物'}).click();
    await choices.waitFor({state:'detached'});
    await panel.getByRole('button', {name:'关闭', exact:true}).click();
    assert.deepEqual(bindings.at(-1), {faceId:'103',personId:'4'});
    assert.match(await page.locator('.viewer-face-box').nth(2).innerText(), /刘恒/);
    await page.locator('.viewer-face-box').nth(3).click();
    const suggested = panel.getByRole('region', {name:'核对候选人物'});
    const accept = suggested.getByRole('button', {name:'关联到所选人物'});
    await suggested.waitFor();
    assert.equal(await accept.isEnabled(), false, 'Nothing is selected until the editor chooses a person');
    await suggested.getByRole('button', {name:/林乔.*宣传部/}).click();
    await suggested.locator('.person-merge-faces img').first().waitFor();
    assert.equal(bindings.length, 2, 'Inspecting a candidate does not write a label');
    await suggested.screenshot({path:path.join(artifactDir, 'ai-candidate-comparison-mobile.png'), animations:'disabled'});
    await accept.click();
    await suggested.getByRole('button', {name:/林乔.*宣传部/}).waitFor({state:'detached'});
    await suggested.getByRole('button', {name:/刘恒.*体育部/}).click();
    await suggested.locator('.person-merge-faces img').first().waitFor();
    assert.ok((await suggested.boundingBox()).width >= 255);
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await accept.click();
    await suggested.waitFor({state:'detached'});
    assert.deepEqual(bindings.slice(2), [
      {faceId:'104', personId:'3', reviewCandidate:true}, {faceId:'104', personId:'4', reviewCandidate:true},
    ]);
    await panel.getByRole('button', {name:'关闭',exact:true}).click();
    assert.match(await page.locator('.viewer-face-box').nth(3).innerText(), /刘恒/);
    deny = true;
    const count = profileRequests.length; await faceA.click(); await panel.locator('.person-sheet-error').waitFor(); await page.waitForTimeout(100);
    assert.equal(profileRequests.length, count + 1, 'Permission errors must not retry every legacy route');
    assert(await panel.getByRole('button', {name:'保存姓名'}).isDisabled());
    assert.equal(await panel.getByText('暂无关联照片').count(), 0);
    deny = false;
    await panel.getByRole('button', {name:'重新读取'}).click();
    await page.waitForFunction(() => document.querySelectorAll('.person-sheet-card').length === 24);
    assert(await panel.getByRole('button', {name:'保存姓名'}).isDisabled(), 'An unchanged name should not submit an edit');
    await panel.getByPlaceholder('输入人物姓名').fill('Person A 已核对');
    assert(await panel.getByRole('button', {name:'保存姓名'}).isEnabled());
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ productionApp: true, fixtureOnly: true, firstPage: 24, total: 246, independentAvatar: true, paginationRetry: true, staleAvatarIgnored: true, staleProfileIgnored: true, nameConflict: true, isolatedProfileDrafts: true, disambiguatedLabel: true, manualCandidateReview: true, staleCandidateReload: true, noAutomaticMerge: true, faceGeometryUnchanged: true, mobile: true, errors }));
  } finally { releaseFaces(); releaseAvatar(); releaseProfile?.(); await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
