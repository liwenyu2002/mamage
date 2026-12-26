const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const sharp = require('sharp');
const { sandbox } = require('./test_activity_assets_mysql');
const { createMatcher, illustrations, best } = require('../lib/activity_article_photos');

const src = 'https://mmbiz.qpic.cn/mmbiz_jpg/a/640';
const html = `<img data-src="${src}" src="data:placeholder"><img src="${src}">`;
const blocks = JSON.stringify([html]);
const article = { id: 1, revisionId: 1, sectionId: 11, blocks };
const photos = [1, 2].map(id => ({ id, sectionId: 11, thumbUrl: 'thumb/' + id }));

test('only actual WeChat body images, deduplicated, never arbitrary remote links', () => {
  const markup = `<img src="${src}2"><div id="js_content">${html}
    <img src="https://mmbiz.qpic.cn.evil.test/photo"><img src="https://127.0.0.1/img"></div>`;
  assert.deepEqual(illustrations(markup, true), { urls: [src], skipped: true });
  assert.deepEqual(illustrations(html), { urls: [src], skipped: false });
  assert.deepEqual(illustrations(`<div style="background-image:url('/api/wx-img?url=${encodeURIComponent(src)}')"></div>`),
    { urls: [src], skipped: false });
  assert.equal(best([[.96, true, 1], [.95, true, 2]]), null);
  assert.equal(best([[.89, false, 3]]), null);
  assert.equal(best([[.85, true, 1], [.98, true, 3]]), 3);
});

test('coalesces identical views, invalidates after upload, keeps missing data distinct from no matches', async () => {
  const tiny = await sharp({ create: { width: 60, height: 60, channels: 3, background: 'red' } }).png().toBuffer();
  const seen = [];
  const match = createMatcher({ async readThumbnail(p) { seen.push(p.id); return tiny; },
    async download(url) { assert.equal(url, src); return tiny; },
    async compare(q, g) { assert.equal(q.length, 1); return [g.length === 1 ? [] : [[.98, true, 2]]]; } });
  const input = { scope: '1:2', projectId: 1, photos: photos.slice(0, 1),
    articles: [article, { id: 2, url: 'https://example.org/' }, { id: 3, revisionId: 3, blocks: '[]' }] };
  const [a, b] = await Promise.all([match(input), match(input)]);
  assert.deepEqual(a, b);
  assert.deepEqual(seen, [1]);
  assert.deepEqual(a.matches.map(row => row.state), ['ready', 'unavailable', 'empty']);
  assert.deepEqual(a.matches[0].photoIds, []);
  const updated = await match({ ...input, photos });
  assert.deepEqual(updated.matches[0].photoIds, [2]);
  assert.deepEqual(seen, [1, 1, 2]);
});

function hasOpenCV() {
  try {
    execFileSync(process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3',
      ['-c', 'import cv2, numpy'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

test('real visual match against compressed crop in the bound section only', {
  skip: !hasOpenCV() && 'requires opencv-python-headless',
}, async () => {
  const marks = Array.from({ length: 120 }, (_, i) =>
    `<circle cx="${i * 353 % 500}" cy="${i * 197 % 360}" r="${3 + i % 13}" fill="hsl(${i * 49 % 360},60%,${i % 70 + 15}%)"/>`);
  const image = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">
    <rect width="500" height="360" fill="white"/>${marks.join('')}</svg>`)).png().toBuffer();
  const cropped = await sharp(image).extract({ top: 32, left: 90, width: 330, height: 280 })
    .resize(300).jpeg({ quality: 65 }).toBuffer();
  const match = createMatcher({ async readThumbnail() { return image; }, async download() { return cropped; } });
  const input = { scope: '1:2', projectId: 1, articles: [article], photos: [photos[0], { ...photos[1], sectionId: 12 }] };
  assert.deepEqual((await match(input)).matches[0].photoIds, [1]);
  assert.deepEqual((await match({ ...input, photos })).matches[0].photoIds, []); // identical copies are ambiguous
});

test('a recurring gallery corner stamp can differ, a changed subject or one-off graphic cannot', {
  skip: !hasOpenCV() && 'requires opencv-python-headless',
}, async () => {
  const gallery = [], thumbs = new Map();
  const render = async (seed, stamp, change = false) => {
    const marks = Array.from({ length: 155 }, (_, i) =>
      `<circle cx="${(i*353 + seed*i*i*17) % 500}" cy="${(i*197 + seed*i*i*9) % 360}"
        r="${3 + i % 13}" fill="hsl(${i*49 % 360},60%,${i % 70 + 15}%)"/>`);
    const logo = '<rect x="380" y="323" width="102" height="22" fill="#707070"/>' +
      Array.from({ length: 11 }, (_, i) => `<rect x="${385+i*9}" y="326" width="4" height="16" fill="white"/>`).join('');
    const changeMark = '<rect x="228" y="150" width="17" height="16" fill="black"/>';
    return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">
      <rect width="500" height="360" fill="white"/>${marks.join('')}${stamp ? logo : ''}${change ? changeMark : ''}</svg>`)).png().toBuffer();
  };
  for (let id = 1; id <= 10; id++) {
    gallery.push({ id, sectionId: 11, thumbUrl: 'thumb/' + id });
    thumbs.set(id, await render(id, true));
  }
  const match = createMatcher({ async readThumbnail(p) { return thumbs.get(p.id); },
    async download(url) { return render(1, false, url.endsWith('changed')); } });
  const input = { scope: '1:2', projectId: 1, articles: [article,
    { ...article, id: 2, revisionId: 2, blocks: JSON.stringify([`<img src="${src}/changed">`]) }] };
  assert.deepEqual((await match({ ...input, photos: gallery.slice(0, 1) })).matches[0].photoIds, []);
  const { matches } = await match({ ...input, photos: gallery });
  assert.deepEqual(matches.map(m => m.photoIds), [[1], []]);
});

test('album article endpoints respect workspace, source revision, own photos, video and deleted sections', {
  skip: !process.env.MAMAGE_ACTIVITY_TEST_SOCKET && 'requires isolated MySQL',
}, async () => {
  const requests = [];
  await sandbox(async (db, base) => {
    await db.query(`ALTER TABLE photos ADD COLUMN organization_id INT DEFAULT 10, ADD COLUMN unit_id INT DEFAULT 20,
      ADD COLUMN photographer_id INT DEFAULT 7, ADD COLUMN thumb_url TEXT, ADD COLUMN url TEXT, ADD COLUMN type TEXT,
      ADD COLUMN playback_url TEXT;
      INSERT INTO photos(id,project_id,timeline_section_id,photographer_id,type) VALUES
        (1,1,11,7,'image'), (2,1,11,8,'image'), (3,1,12,7,'image'), (4,1,11,7,'video'), (5,2,11,7,'image');
      INSERT INTO activity_events (id,scope_key,name,created_by) VALUES (1,'10:20','一场',7);
      INSERT INTO activity_albums(event_id,project_id,section_id) VALUES(1,1,11);
      INSERT INTO activity_assets(id,event_id,article_id,revision_id,channel,title,source_url,url_hash,state)
      VALUES (1,1,1,1,'公众号','报道','https://mp.weixin.qq.com/s/demo-1','a','linked'),
        (2,1,NULL,NULL,'官网新闻','未确认','https://example.org','b','pending'),
        (3,1,2,2,'公众号','跨小组','https://mp.weixin.qq.com/s/demo-2','c','linked');
      UPDATE wechat_monitor_revisions SET blocks=? WHERE id=1;
      UPDATE wechat_monitor_articles SET current_revision_id=NULL WHERE id=1`, [blocks]);
    const api = (target, headers) => fetch(base + '/api/activity-assets/albums/1/' + target, { headers });
    assert.equal((await api('article-photos', { 'x-test-unit': '30' })).status, 404);
    assert.equal((await api('articles', { 'x-test-denied': '1' })).status, 403);
    const { articles } = await (await api('articles')).json();
    assert.deepEqual(articles.map(a => a.id), [1]);
    assert.equal(articles[0].blocks, undefined);
    assert.equal(requests.length, 0);
    assert.equal((await api('article-photos')).status, 200);
    assert.deepEqual(requests[0].photos.map(p => p.id), [1, 2]);
    assert.equal(requests[0].articles[0].blocks, blocks);
    await api('article-photos', { 'x-test-own': '1' });
    assert.deepEqual(requests[1].photos.map(p => p.id), [1]);
    await db.query('DELETE FROM project_timeline_sections WHERE id=11');
    await api('article-photos');
    assert.deepEqual(requests[2].photos, []);
    assert.equal(requests[2].articles[0].unavailable, true);
  }, new Map(), input => { requests.push(input); return { matches: [] }; });
});
