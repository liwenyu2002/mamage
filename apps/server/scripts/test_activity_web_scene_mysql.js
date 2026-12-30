const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const sharp = require('sharp');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { runBatch } = require('../lib/activity_web_worker');
const { visualMatches } = require('../lib/activity_web_visual');
const { reduceImage } = require('../lib/activity_article_photos');
const { groupRevision } = require('../lib/activity_web_group');
const { albumSample } = require('../lib/queries/activity_web_album');

const scope = '10:20', feedKey = 'a'.repeat(64), version = 'b'.repeat(64);
const scopes = new Map([[scope, { organization: '海岚大学', projects: [1], dailyLimit: 2 }]]);
const feeds = new Map([[scope, new Map([[feedKey, {}]])]]);
const name = '蓝鲸', date = '2026-06-01', publishedAt = '2026-06-02';
const url = 'https://mp.weixin.qq.com/s/hailan-study-visit';
const title = '海岚大学师生走进科技园，探访海洋实验室';
const revisedTitle = '海岚大学师生走进科技园，体验水下机器人';
const revisedVersion = 'd'.repeat(64);
const seriesQuery = '海岚大学 逐浪探海 2026年6月1日';
const evidence = '2026年6月1日，海岚大学师生走进蓝鲸科技园开展研学活动';

async function seed(db) {
  await addPhotoFields(db);
  const desktop = readFileSync(join(__dirname, 'migrations/20261013_002_album_desktop.sql'), 'utf8');
  await db.query(desktop.split(';')[0]);
  const groups = [{ id: 'ocean', kind: 'manual', name: '逐浪探海系列活动', projectIds: [1, 2] }];
  await db.query('INSERT INTO album_desktop_workspaces(organization_id,unit_key,state) VALUES (10,20,?)',
    [JSON.stringify({ groups })]);
  await db.query(`UPDATE projects SET name=?,event_date=?,created_at='2026-06-01' WHERE id=1;
    INSERT INTO photos(id,project_id,thumb_url,capture_time) VALUES (1,1,'thumb-1',?),(2,1,'thumb-2',?);
    UPDATE photos SET activity_media_version=1 WHERE project_id=1`, [name, date, date, date]);
  for (const [workspace, key, link] of [
    [scope, feedKey, url], [scope, 'c'.repeat(64), url + '-inactive'], ['10:30', feedKey, url + '-other'],
  ]) {
    await db.query(`INSERT INTO activity_intel_articles
      (scope_key,feed_key,url_hash,version,channel,title,source_url,published_at,summary,plain_text)
      VALUES (?,?,SHA2(?,256),?,'公众号','海岚大学校园动态',?,?,'订阅摘要','逐浪探海第六站：探访海洋实验室')`,
    [workspace, key, link, version, link, publishedAt]);
  }
}

function sceneTest(description, run, reviewScopes = scopes) {
  test(description, activityDbTest, () => sandbox(async (pool, base) => {
    const db = await pool.getConnection();
    async function api(path, body, status = body ? 201 : 200) {
      const res = await fetch(base + '/api/activity-assets' + path, { method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, status, path);
      return res.json();
    }
    const articles = () => api('/albums/1/articles');
    const setVersion = value => db.query(
      'UPDATE activity_intel_articles SET version=? WHERE scope_key=? AND feed_key=? AND source_url=?',
      [value, scope, feedKey, url]);
    async function unbound(visible) {
      const album = await api('/albums/1');
      assert.deepEqual(album.events, []);
      const hints = album.monitorHints || [];
      assert.deepEqual(hints.map(item => item.url), visible ? [url] : []);
      const rail = await articles();
      assert.equal(rail.pendingWeb ?? 0, visible ? 1 : 0);
      assert.deepEqual(rail.articles, []);
      return hints[0];
    }
    async function poll(day, expectedVersion = version) {
      const queries = [], fetched = [], compared = [], verified = [];
      const result = await runBatch({ db, scopes, feeds, clock: () => Date.parse(day),
        provider: {
          search: async query => { queries.push(query); return []; },
          verify: async (event, confirmed, rows) => {
            verified.push(rows.map(row => row.title));
            return [{ index: 0, sameEvent: true, evidence }];
          },
        },
        fetchArticle: async row => {
          fetched.push([row.url, row.feed?.version]);
          if (row.url !== url) throw Error('Unexpected feed URL');
          return { title: row.feed?.version === revisedVersion ? revisedTitle : title, publishedAt, blocks: [
            { type: 'paragraph', text: evidence + '。学生在工程师指导下操作水下机器人，记录传感器数据。' },
            { type: 'image', url: 'https://example.org/visit.jpg' },
          ] };
        },
        comparePhotos: async ({ onScene, pages, photos }) => {
          compared.push(photos.map(photo => photo.id));
          onScene(pages[0].url, [1, 2]);
          return new Map();
        },
      });
      assert.equal(queries.length, 1);
      assert.deepEqual(fetched, expectedVersion ? [[url, expectedVersion]] : []);
      assert.deepEqual(compared, expectedVersion ? [[1, 2]] : []);
      const expectedTitle = expectedVersion === revisedVersion ? revisedTitle : title;
      assert.deepEqual(verified, expectedVersion ? [[expectedTitle]] : []);
      assert.equal(result.failed, 0);
      assert.equal(result.added, expectedVersion ? 1 : 0);
      return queries[0];
    }
    try {
      await seed(db);
      await run({ db, api, articles, setVersion, unbound, poll });
    } finally { db.release(); }
  }, feeds, null, new Map(), null, reviewScopes));
}

const hour = 3600000;
const initialDay = '2026-06-04';
async function createGroupTable(db) {
  await db.query(`CREATE TABLE photo_faces (
    id INT PRIMARY KEY, project_id INT, organization_id INT, photo_id INT, model_name VARCHAR(80),
    model_version VARCHAR(80), status VARCHAR(32), updated_at DATETIME, bbox_unit VARCHAR(30),
    bbox_x DOUBLE, bbox_y DOUBLE, bbox_w DOUBLE, bbox_h DOUBLE, detection_score DOUBLE, normalized_embedding JSON
  )`);
}

async function insertGroup(db, count) {
  for (let id = 1; id <= count; id++) {
    await db.query(`INSERT INTO photo_faces VALUES (?,1,10,1,'buffalo_l',NULL,'detected',NOW(),
      'ratio',?,0.3,0.10,0.12,0.92,JSON_ARRAY())`, [id, 0.12 * id]);
  }
}

async function lateGroups(db, poll) {
  await createGroupTable(db);
  // Simulate a saved edition from before this workspace opted into group matching.
  await poll(initialDay);
  const start = Date.parse(initialDay);
  const settings = { ...scopes.get(scope), dailyLimit: 1 };
  let comparisons = 0;
  return async function probe(after, { groupFaces = true, revision } = {}) {
    const before = comparisons;
    const result = await runBatch({ db, feeds, clock: () => start + after,
      scopes: new Map([[scope, { ...settings, groupFaces }]]),
      provider: { search: () => assert.fail('quota already used'), verify: () => assert.fail('text already verified') },
      fetchArticle: () => assert.fail('edition already cached'),
      comparePhotos: async ({ pages, onScene, verifyGroup }) => {
        comparisons++;
        assert.deepEqual(pages.map(page => page.url), [url]);
        assert.equal(typeof verifyGroup, 'function');
        onScene(url, [1, 2], revision);
        return new Map();
      },
    });
    assert.deepEqual(result, { searched: 0, added: 0, failed: 0 });
    assert.equal(comparisons - before, revision ? 1 : 0);
    const [[row]] = await db.query("SELECT JSON_EXTRACT(blocks,'$[0].activityWebEvidence') AS evidence FROM activity_web_candidates");
    const { groupAttempts, groupNext, groupRevision: stored } = row.evidence;
    return [groupAttempts, groupNext && groupNext - start, stored];
  };
}

sceneTest('合影的人脸记录晚到时，先查授权和本地状态，预算用完也仅补核一次有效版本',
  async ({ db, poll, setVersion, unbound }) => {
    const probe = await lateGroups(db, poll);
    const empty = [undefined, undefined, undefined];
    assert.deepEqual(await probe(60_000, { groupFaces: false }), empty);
    await setVersion(revisedVersion);
    assert.deepEqual(await probe(120_000), empty);
    await setVersion(version);
    assert.deepEqual(await probe(hour), [1, 13 * hour, undefined]);
    await insertGroup(db, 4);
    const revision = await groupRevision(db, { scope, projectId: 1, sectionId: null }, [1, 2]);
    assert.match(revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(await probe(2 * hour), [1, 13 * hour, undefined]);
    assert.deepEqual(await probe(13 * hour, { revision }), [undefined, undefined, revision]);
    assert.deepEqual(await probe(14 * hour), [undefined, undefined, revision]);
    // The browser in this fixture has no face-search grant. Only geometry is visible.
    assert.doesNotMatch((await unbound(true)).reason, /人脸|站位/);
  });

sceneTest('连续两次等不到图库合影记录时，停止补核且不重复读取报道配图',
  async ({ db, poll, unbound }) => {
    const probe = await lateGroups(db, poll);
    assert.deepEqual(await probe(hour), [1, 13 * hour, undefined]);
    assert.deepEqual(await probe(13 * hour), [2, undefined, undefined]);
    assert.deepEqual(await probe(14 * hour), [2, undefined, undefined]);
    await unbound(true);
  });

sceneTest('同册两篇报道同时刷新，未获合影名额的报道不扣次数且下轮优先补核',
  async ({ db, poll }) => {
    await poll(initialDay);
    await createGroupTable(db);
    await insertGroup(db, 4);
    const start = Date.parse(initialDay), stronger = url + '-robot';
    const otherImage = 'https://example.org/robot.jpg';
    // The older scene is due for a group check. The newer story retries an incomplete comparison.
    await db.query(`INSERT INTO activity_web_candidates
      (candidate_key,scope_key,project_id,event_id,fingerprint,title,source_url,published_at,reason,
       plain_text,blocks,partial,discovered_at)
      SELECT SHA2(?,256),scope_key,project_id,event_id,fingerprint,?,?,published_at,reason,plain_text,
        JSON_SET(JSON_REMOVE(blocks,'$[0].activityWebEvidence.feed'),'$[1].url',?,
          '$[0].activityWebEvidence.retryAt',?),partial,discovered_at+1 FROM activity_web_candidates;
      INSERT INTO activity_web_photo_evidence(candidate_key,photo_refs) VALUES (SHA2(?,256),JSON_ARRAY())`,
    [stronger, revisedTitle, stronger, otherImage, start + hour, stronger]);
    const local = new Map([[scope, { ...scopes.get(scope), dailyLimit: 1, groupFaces: true }]]);
    const solid = grey => sharp({ create: { width: 320, height: 220, channels: 3,
      background: { r: grey, g: grey, b: grey } } }).png().toBuffer();
    const [weak, strong] = await Promise.all([solid(20), solid(80)]);
    async function refresh(hours) {
      const checked = [], compared = [];
      const stats = await runBatch({ db, feeds, scopes: local, clock: () => start + hours * hour,
        provider: { search: () => assert.fail('quota used'), verify: () => assert.fail('already verified') },
        fetchArticle: () => assert.fail('already cached'),
        comparePhotos: input => visualMatches({ ...input,
          verifyGroup: input.verifyGroup && ((ids, bytes, ...rest) => {
            checked.push(bytes === strong ? stronger : url);
            // Exercise the worker budget but never send a buffer to inference.
            return input.verifyGroup(ids, null, ...rest);
          }),
        }, {
          downloadWebImage: src => src === otherImage ? strong : weak,
          readThumbnail: photo => photo.id === 1 ? weak : strong,
          compare: queries => queries.map(({ group }) => {
            const source = input.pages[group].url;
            compared.push(source);
            return source === stronger ? [[.94, false, 1], [.92, false, 2]] : [[.82, false, 1], [.8, false, 2]];
          }),
        }),
      });
      assert.deepEqual(stats, { searched: 0, added: 0, failed: 0 });
      assert.ok(checked.length <= 1);
      const [rows] = await db.query(`SELECT source_url AS url,JSON_EXTRACT(blocks,'$[0].activityWebEvidence') AS metadata
        FROM activity_web_candidates`);
      return { checked, compared, state: new Map(rows.map(row => [row.url, row.metadata])) };
    }
    const first = await refresh(1);
    assert.deepEqual(first.compared.sort(), [url, stronger]);
    assert.equal(first.checked.length, 1);
    const waiting = first.checked[0] === stronger ? url : stronger;
    const pending = first.state.get(waiting);
    assert.equal(pending.groupAttempts ?? 0, 0, '未实际核验的报道不得扣次');
    assert.ok((pending.groupNext ?? 0) <= start + 2 * hour);
    const second = await refresh(2);
    assert.deepEqual(second.checked, [waiting]);
    assert.equal(second.state.get(waiting).groupAttempts, 1);
    assert.equal(second.state.get(waiting).groupNext, start + 14 * hour);
    assert.ok(!(await refresh(13)).checked.includes(waiting));
    const last = await refresh(14);
    assert.deepEqual(last.checked, [waiting]);
    assert.equal(last.state.get(waiting).groupAttempts, 2);
    assert.equal(last.state.get(waiting).groupNext, undefined);
    assert.ok(!(await refresh(15)).checked.includes(waiting));
    const [[pollRow]] = await db.query('SELECT quota_used FROM activity_web_polls');
    assert.equal(pollRow.quota_used, 1);
  });

const groupScopes = new Map([[scope, { ...scopes.get(scope), groupFaces: true }]]);
sceneTest('仅存一张合影的两字相册可核对订阅报道，撤回授权或原图改变即失效',
  async ({ db, api, unbound }) => {
    await createGroupTable(db);
    await db.query(`DELETE FROM photos WHERE id=2;
      CREATE TABLE face_search_grants (organization_id INT,user_id INT,college_wide INT,can_manage INT);
      INSERT INTO face_search_grants VALUES(10,7,1,0)`);
    const job = { scope, projectId: 1, sectionId: null };
    await insertGroup(db, 6);
    const revision = await groupRevision(db, job, [1]);
    assert.match(revision, /^[a-f0-9]{64}$/);
    const queries = [], excerpts = [];
    const result = await runBatch({ db, scopes: groupScopes, feeds, clock: () => Date.parse(initialDay),
      provider: {
        search: async query => { queries.push(query); return []; },
        verify: async (target, confirmed, rows) => {
          excerpts.push(...rows);
          return [{ index: 0, sameEvent: true, evidence }];
        },
      },
      fetchArticle: async () => ({ title, publishedAt, blocks: [{ type: 'paragraph', text: evidence },
        { type: 'image', url: 'https://campus.example.org/group.jpg' }] }),
      comparePhotos: async ({ pages, onScene, verifyGroup }) => {
        assert.equal(typeof verifyGroup, 'function');
        onScene(pages[0].url, [1], revision);
        return new Map();
      },
    });
    assert.deepEqual(result, { searched: 1, added: 1, failed: 0 });
    assert.deepEqual(queries, [seriesQuery]);
    assert.equal(excerpts.length, 1);
    assert.equal(excerpts[0].signals.scenePhotos, 1);
    assert.equal(excerpts[0].signals.photos, 0);
    assert.doesNotMatch(JSON.stringify(excerpts), /groupRevision|face|embedding|站位|人脸|相似度|\.jpg/i);
    const hint = await unbound(true);
    assert.match(hint.reason, /多人及站位相符/);
    assert.doesNotMatch(hint.reason, /刊用|本册匹配/);
    await db.query('UPDATE face_search_grants SET college_wide=0');
    await unbound(false);
    await api('/albums/1/articles', { reportKey: hint.reportKey }, 409);
    await db.query('UPDATE face_search_grants SET college_wide=1');
    await unbound(true);
    async function scheduled(day, expectedReads, { timeout = false, searches = 1 } = {}) {
      const reads = [];
      const stats = await runBatch({ db, scopes: groupScopes, feeds, clock: () => Date.parse(day),
        provider: { search: async () => [], verify: () => assert.fail('cached excerpt') },
        fetchArticle: () => assert.fail('cached edition'),
        comparePhotos: async ({ pages, onScene, onGroupDeferred }) => {
          reads.push(...pages.map(page => page.url));
          if (timeout) onGroupDeferred(url, false);
          else onScene(url, [1], await groupRevision(db, job, [1]));
          return new Map();
        },
      });
      assert.deepEqual(stats, { searched: searches, added: 0, failed: 0 });
      assert.deepEqual(reads, expectedReads);
    }
    await scheduled('2026-06-05', []);
    await db.query('UPDATE photo_faces SET bbox_x=0.11 WHERE id=1');
    await unbound(false);
    await api('/albums/1/articles', { reportKey: hint.reportKey }, 409);
    await scheduled('2026-06-06', [url], { timeout: true });
    await unbound(false);
    await api('/albums/1/articles', { reportKey: hint.reportKey }, 409);
    await scheduled('2026-06-06T00:29:00Z', [], { searches: 0 });
    await scheduled('2026-06-06T00:31:00Z', [url], { searches: 0 });
    assert.equal((await unbound(true)).reportKey, hint.reportKey);
    await scheduled('2026-06-07', []);
  }, groupScopes);

sceneTest('长稿中间的合影在轮换时被发现，换图及超时后仍优先复查同一版配图',
  async ({ db, unbound }) => {
    const images = Array.from({ length: 29 }, (_, i) => ({ type: 'image', url: 'https://campus.example.org/photo-' + i + '.jpg' }));
    const [target, other, first, second] = await Promise.all([10, 70, 130, 180].map(grey =>
      sharp({ create: { width: 320, height: 220, channels: 3, background: { r: grey, g: grey, b: grey } } }).png().toBuffer()));
    const data = await reduceImage(target), reads = [], snippets = [];
    async function run(day, outage = false) {
      const downloads = [];
      const result = await runBatch({ db, feeds, scopes, clock: () => Date.parse(day),
        provider: {
          search: async () => [],
          verify: async (target, confirmed, rows) => {
            snippets.push(...rows);
            return [{ index: 0, sameEvent: true, evidence }];
          },
        },
        fetchArticle: async () => ({ title, publishedAt, blocks: [{ type: 'paragraph', text: evidence }, ...images] }),
        comparePhotos: input => visualMatches(input, {
          downloadWebImage(src) {
            downloads.push(src);
            if (src !== images[3].url) return other;
            if (outage) throw Error('publisher temporarily unavailable');
            return target;
          },
          readThumbnail: photo => photo.id === 1 ? first : second,
          compare: queries => queries.map(q => q.data === data ? [[.82, false, 1], [.8, false, 2]] : []),
        }),
      });
      assert.ok(downloads.length <= 16);
      reads.push(downloads.includes(images[3].url));
      return result;
    }
    assert.deepEqual(await run(initialDay), { searched: 1, added: 0, failed: 0 });
    await unbound(false);
    assert.deepEqual(await run('2026-06-05'), { searched: 1, added: 1, failed: 0 });
    const hint = await unbound(true);
    assert.match(hint.reason, /疑似同场/);
    const [[row]] = await db.query("SELECT JSON_EXTRACT(blocks,'$[0].activityWebEvidence.illustrations') AS picks FROM activity_web_candidates");
    assert.deepEqual(row.picks, [3]);
    await db.query('UPDATE photos SET activity_media_version=2 WHERE id=1');
    await unbound(false);
    assert.deepEqual(await run('2026-06-05T01:00:00Z', true), { searched: 0, added: 0, failed: 0 });
    await unbound(false);
    await run('2026-06-05T01:31:00Z');
    assert.equal((await unbound(true)).reportKey, hint.reportKey);
    assert.deepEqual(reads, [false, true, true, true]);
    assert.equal(snippets.length, 1);
    assert.doesNotMatch(JSON.stringify([snippets, hint]), /illustrations|activityWebEvidence|photo-3\.jpg/);
  });

for (const count of [1, 2]) sceneTest(
  '大相册下一轮发现' + (count === 1 ? '单张相似配图' : '近似合影') + '，换轮后仍按命中照片核对，更新其他照片不重读配图',
  async ({ db, api, unbound }) => {
    await db.query('INSERT INTO photos(id,project_id,thumb_url,capture_time,activity_media_version) VALUES ?',
      [Array.from({ length: 767 }, (_, n) => [n + 3, 1, 'thumb-' + (n + 3), date, 1])]);
    const job = { scope, projectId: 1, sectionId: null };
    const first = new Set((await albumSample(db, job)).map(p => p.id));
    const later = (await albumSample(db, job, { round: 1 })).map(p => p.id).filter(id => !first.has(id));
    const hits = later.slice(0, count);
    assert.equal(hits.length, count);
    const reads = [];
    async function run(day) {
      return runBatch({ db, feeds, scopes, clock: () => Date.parse(day),
        provider: {
          search: async () => [],
          verify: async (target, confirmed, rows) => {
            if (count === 1) {
              assert.equal(rows[0].signals.photos, 1);
              assert.equal(rows[0].signals.sampled, true);
            } else assert.equal(rows[0].signals.scenePhotos, 2);
            assert.doesNotMatch(JSON.stringify(rows), /pins|thumb-|sceneRefs/);
            return [{ index: 0, sameEvent: true, evidence }];
          },
        },
        fetchArticle: async () => ({ title, publishedAt, blocks: [{ type: 'paragraph', text: evidence },
          { type: 'image', url: 'https://campus.example.org/group.jpg' }] }),
        comparePhotos: async ({ pages, photos, onScene }) => {
          const ids = new Set(photos.map(p => p.id));
          assert.equal(ids.size, 256);
          reads.push(ids);
          if (hits.every(id => ids.has(id))) {
            if (count === 1) return new Map([[pages[0].url, hits]]);
            onScene(pages[0].url, hits);
          }
          return new Map();
        },
      });
    }
    assert.deepEqual(await run(initialDay), { searched: 1, added: 0, failed: 0 });
    await unbound(false);
    assert.deepEqual(await run('2026-06-05'), { searched: 1, added: 1, failed: 0 });
    const hint = await unbound(true);
    assert.equal(hint.pins, undefined);
    assert.match(hint.reason, count === 1 ? /抽样相似 · 1 张配图/ : /疑似同场/);
    assert.doesNotMatch(hint.reason, /本册匹配|刊用/);
    await run('2026-06-06');
    assert.equal(reads.length, 2, 'a new pass must not invalidate an unchanged recommendation');
    assert.equal((await unbound(true)).reportKey, hint.reportKey);
    await db.query('UPDATE photos SET activity_media_version=2 WHERE id=?', [later[2]]);
    await run('2026-06-06T01:00:00Z');
    assert.equal(reads.length, 2, 'an unrelated change outside the first sample is inexpensive');
    await db.query('UPDATE photos SET activity_media_version=3 WHERE id=?', [hits[0]]);
    await unbound(false);
    await api('/albums/1/articles', { reportKey: hint.reportKey }, 409);
    assert.deepEqual(await run('2026-06-06T02:00:00Z'), { searched: 0, added: 0, failed: 0 });
    assert.equal(reads.length, 3);
    assert.ok(hits.every(id => reads[2].has(id)));
    assert.equal((await unbound(true)).reason, hint.reason);
    await db.query('UPDATE photos SET project_id=2 WHERE id=?', [hits.at(-1)]);
    await unbound(false);
    await db.query('UPDATE photos SET project_id=1 WHERE id=?', [hits.at(-1)]);
    // Both moves advanced the media version. Only a new comparison can restore the hint.
    await unbound(false);
    assert.deepEqual(await run('2026-06-06T03:00:00Z'), { searched: 0, added: 0, failed: 0 });
    assert.equal(reads.length, 4);
    const { reportKey } = await unbound(true);
    assert.equal((await api('/albums/1/articles', { reportKey })).state, 'linked');
  });

sceneTest('两字相册搜索落空，公开目录三幅相似配图仅供核对，跨年、无相似图或换帧均不采信',
  async ({ db, api, unbound }) => {
    await db.query("INSERT INTO photos(id,project_id,thumb_url,capture_time) VALUES (3,1,'thumb-3',?)", [date]);
    const listings = ['https://campus.example.org/news'];
    const unrelated = url + '-notice', archive = url + '-archive', prior = evidence.replace('2026', '2025');
    const links = [unrelated, archive, url];
    const verified = [];
    const result = await runBatch({ db, clock: () => Date.parse(initialDay),
      scopes: new Map([[scope, { ...scopes.get(scope), listings }]]),
      provider: {
        search: async query => { assert.equal(query, '海岚大学 2026年6月1日 活动'); return []; },
        verify: async (target, confirmed, rows) => {
          verified.push(...rows);
          return rows.map(({ plainText }, index) => ({ index, sameEvent: true, evidence: plainText }));
        },
      },
      readListings: async urls => {
        assert.deepEqual(urls, listings);
        return links.map(url => ({ url, publishedAt }));
      },
      fetchArticle: async row => ({ title, publishedAt, blocks: [
        { type: 'paragraph', text: row.url === archive ? prior : evidence },
        ...[1, 2, 3].map(id => ({ type: 'image', url: row.url + '/' + id + '.jpg' })),
      ] }),
      comparePhotos: async ({ pages, photos, onSimilarSet, verifyGroup }) => {
        assert.equal(verifyGroup, undefined);
        assert.deepEqual(pages.map(page => page.url), links);
        const ids = photos.map(photo => photo.id);
        for (const page of pages) if (page.url !== unrelated) onSimilarSet(page.url, ids);
        return new Map();
      },
    });
    assert.deepEqual(verified.map(({ plainText, signals }) => [plainText, signals.similarPhotos, signals.photos]),
      [[prior, 3, 0], [evidence, 3, 0]]);
    assert.deepEqual(result, { searched: 1, added: 1, failed: 0 });
    const hint = await unbound(true);
    assert.equal(hint.fromSubscription, undefined);
    assert.equal(hint.fromDirectory, true);
    assert.match(hint.reason, /疑似同场.*3 个不同画面/);
    assert.doesNotMatch(hint.reason, /本册匹配|刊用|人脸|站位/);
    for (const id of [1, 2, 3]) {
      await db.query('UPDATE photos SET activity_media_version=activity_media_version+1 WHERE id=?', [id]);
      await unbound(false);
      await api('/albums/1/articles', { reportKey: hint.reportKey }, 409);
      await db.query('UPDATE photos SET activity_media_version=activity_media_version-1 WHERE id=?', [id]);
    }
    assert.equal((await unbound(true)).reportKey, hint.reportKey);
  });

for (const code of ['TIMEOUT', 'HTTP_503', 'HTTP_401', 'HTTP_403', 'HTTP_429', 'REQUEST_FAILED']) {
  sceneTest('网页搜索 ' + code + ' 时遵守退避，仅暂时不可用时核对独立来源',
    async ({ db, unbound }) => {
      const now = Date.parse(initialDay), allow = code === 'TIMEOUT' || code === 'HTTP_503';
      const fromFeed = code === 'TIMEOUT';
      const calls = [], errors = [];
      const sources = fromFeed ? { feeds, scopes } :
        { scopes: new Map([[scope, { ...scopes.get(scope), listings: ['https://campus.example.org/news'] }]]) };
      const result = await runBatch({ db, ...sources, clock: () => now, logger: { error: (_, value) => errors.push(value) },
        provider: {
          search: async () => { calls.push('search'); throw Object.assign(Error('search'), { code }); },
          verify: async () => { calls.push('verify'); return [{ index: 0, sameEvent: true, evidence }]; },
        },
        readListings: async () => { calls.push('list'); return [{ url, publishedAt }]; },
        fetchArticle: async item => {
          calls.push(item.url);
          return { title, blocks: [{ type: 'paragraph', text: evidence }, { type: 'image', url: url + '.jpg' }] };
        },
        comparePhotos: async ({ onScene }) => { calls.push('compare'); onScene(url, [1, 2]); return new Map(); },
      });
      assert.deepEqual(calls, allow ? ['search', ...(fromFeed ? [] : ['list']), url, 'compare', 'verify'] : ['search']);
      assert.deepEqual(result, { searched: 1, added: Number(allow), failed: 1 });
      assert.deepEqual(errors, [code]);
      const [[record]] = await db.query('SELECT failures,quota_used,last_success,next_run FROM activity_web_polls WHERE project_id=1');
      assert.equal(record.failures, 1);
      assert.equal(record.quota_used, 1);
      assert.equal(Number(record.last_success), 0);
      assert.ok(Number(record.next_run) >= now + 24 * hour);
      const hint = await unbound(allow);
      if (!allow) return;
      assert.equal(hint[fromFeed ? 'fromSubscription' : 'fromDirectory'], true);
      await db.query("UPDATE photos SET thumb_url='new-frame' WHERE id=2");
      await unbound(false);
      let compared = 0;
      const refresh = at => runBatch({ db, ...sources, clock: () => at, provider: {},
        comparePhotos: async ({ onScene }) => {
          if (++compared === 1) throw Error('thumbnail timeout');
          onScene(url, [1, 2]);
          return new Map();
        },
      });
      assert.deepEqual(await refresh(now + hour / 2), { searched: 0, added: 0, failed: 0 });
      assert.equal(compared, 1);
      await refresh(now + hour - 1);
      assert.equal(compared, 1);
      await unbound(false);
      assert.deepEqual(await refresh(now + hour), { searched: 0, added: 0, failed: 0 });
      assert.equal((await unbound(true)).reportKey, hint.reportKey);
      await refresh(now + 2 * hour);
      assert.equal(compared, 2);
      const [[after]] = await db.query('SELECT failures,quota_used,last_success,next_run FROM activity_web_polls WHERE project_id=1');
      assert.deepEqual(after, record);
    });
}

sceneTest('搜索和目录同链时仅取一次原文，保留目录日期，未对上图片不送审',
  async ({ db, unbound }) => {
    await db.query("UPDATE projects SET name='蓝鲸科技园' WHERE id=1");
    await db.query("INSERT INTO photos(id,project_id,thumb_url,capture_time) VALUES (3,1,'thumb-3',?)", [date]);
    const listings = ['https://campus.example.org/news'], seen = [], verified = [];
    const link = listings[0] + '/visit';
    const result = await runBatch({ db, clock: () => Date.parse(initialDay),
      scopes: new Map([[scope, { ...scopes.get(scope), listings }]]),
      provider: {
        search: async () => [{ url: link + '?from=timeline', title: '旧标题', publishedAt: '2025-06-02' }],
        verify: async (_, __, pages) => { verified.push(...pages); return []; },
      },
      readListings: async () => [{ url: link, publishedAt }],
      fetchArticle: async row => {
        seen.push([row.url, row.publishedAt, row.directory, row.title]);
        return { title, blocks: [{ type: 'paragraph', text: evidence }, { type: 'image', url: link + '.jpg' }] };
      },
      comparePhotos: async () => new Map(),
    });
    assert.deepEqual(seen, [[link, publishedAt, true, '']]);
    assert.deepEqual(verified, []);
    assert.deepEqual(result, { searched: 1, added: 0, failed: 0 });
    await unbound(false);
  });

sceneTest('两字相册从相邻日订阅原文发现疑似同场，复核来源和两张照片后由编辑确认',
  async ({ db, api, articles, setVersion, unbound, poll }) => {
    assert.equal(await poll('2026-06-04'), seriesQuery);
    const hint = await unbound(true);
    assert.match(hint.reason, /疑似同场/);
    assert.equal(hint.fromSubscription, true);
    assert.equal(hint.channel, '公众号');
    assert.equal(hint.sourceLabel, '公众号');
    assert.equal(hint.feed, undefined);
    assert.doesNotMatch(hint.reason, /本册匹配/);
    assert.equal(hint.title, title);
    assert.match(hint.reportKey, /^[a-f0-9]{64}$/);

    await setVersion(revisedVersion);
    await unbound(false);
    await setVersion(version);
    await unbound(true);
    await db.query('UPDATE photos SET project_id=2 WHERE id=1');
    await unbound(false);
    // The media trigger advances the revision on each move, including the move back.
    await db.query('UPDATE photos SET project_id=1 WHERE id=1; UPDATE photos SET activity_media_version=1 WHERE id=1');
    await unbound(true);
    await db.query("UPDATE photos SET thumb_url='replacement' WHERE id=2");
    await unbound(false);
    await db.query("UPDATE photos SET thumb_url='thumb-2' WHERE id=2");
    await unbound(false); // Same URL, different media revision.
    await db.query('UPDATE photos SET activity_media_version=1 WHERE id=2');
    assert.equal((await unbound(true)).reportKey, hint.reportKey);

    const event = await api('/albums/1/events', { name, date });
    const root = '/events/' + event.id;
    const { candidates } = await api(root + '/candidates');
    assert.deepEqual(candidates.map(item => item.reportKey), [hint.reportKey]);
    const pending = await articles();
    assert.equal(pending.pendingWeb, 1);
    assert.deepEqual(pending.articles, []);
    const decision = { reportKey: hint.reportKey, state: 'linked' };
    await setVersion('e'.repeat(64));
    await api(root + '/assets', decision, 409);
    await setVersion(version);
    await api(root + '/assets', decision);
    const linked = await articles();
    assert.equal(linked.pendingWeb ?? 0, 0);
    assert.equal(linked.articles[0].channel, '公众号');
    assert.equal(linked.articles[0].sourceLabel, '公众号');
    assert.deepEqual(linked.articles.map(item => [item.url, item.title, item.publishedAt]), [[url, title, publishedAt]]);
  });

sceneTest('异空间和失效订阅的系列稿不能用于搜索，缺少公开稿时按组织和日期搜索',
  async ({ db, poll }) => {
    await db.query("UPDATE activity_intel_articles SET plain_text='校园开放日' WHERE scope_key=? AND feed_key=?",
      [scope, feedKey]);
    assert.equal(await poll('2026-06-04'), '海岚大学 2026年6月1日 活动');
    await db.query("UPDATE activity_intel_articles SET plain_text='校园开放日'");
    assert.equal(await poll('2026-06-05', null), '海岚大学 2026年6月1日 现场');
  });

sceneTest('管理员可直接确认未绑定相册的一篇报道，撤权、换图或重复提交都不能误建场次',
  async ({ db, api, articles, poll, setVersion, unbound }) => {
    await poll('2026-06-04');
    const { reportKey } = await unbound(true);
    const review = () => api('/albums/1/articles', { reportKey });
    const stale = () => api('/albums/1/articles', { reportKey }, 409);
    await api('/albums/1/articles', { reportKey, title: '不可信标题' }, 400);
    await api('/albums/1/articles', { reportKey: '9'.repeat(64) }, 409);
    await setVersion(revisedVersion);
    await stale();
    await setVersion(version);
    await db.query('UPDATE photos SET activity_media_version=2 WHERE id=2');
    await stale();
    await db.query('UPDATE photos SET activity_media_version=1 WHERE id=2');
    await unbound(true);
    const { id, eventId, state } = await review();
    assert.ok(id && eventId);
    assert.equal(state, 'linked');
    await stale();
    const album = await api('/albums/1');
    assert.deepEqual(album.events.map(e => [e.id, e.name, e.date]), [[eventId, name, date]]);
    const rail = await articles();
    assert.equal(rail.pendingWeb ?? 0, 0);
    assert.deepEqual(rail.articles.map(a => [a.id, a.title, a.url, a.eventId]), [[id, title, url, eventId]]);
    const [tracked] = await db.query('SELECT candidate_key AS reportKey FROM activity_web_reviews WHERE asset_id=?', [id]);
    assert.deepEqual(tracked, [{ reportKey }]);
  });

sceneTest('官网同日有多篇空白详情时，订阅直链仍有位置，原文读取失败不消耗图片预算',
  async ({ db }) => {
    const listed = Array.from({ length: 5 }, (_, i) => ({ url: 'https://campus.example.org/news/' + i, publishedAt }));
    const addresses = [], compared = [];
    const stats = await runBatch({ db, feeds, clock: () => Date.parse(initialDay),
      scopes: new Map([[scope, { ...scopes.get(scope), listings: ['https://campus.example.org/'] }]]),
      readListings: async () => listed,
      provider: { search: async () => [], verify: async () => [] },
      fetchArticle: async item => {
        addresses.push(item.url);
        if (item.url !== url) throw Error('NO_VERIFIED_ARTICLE');
        return { title, blocks: [{ type: 'paragraph', text: evidence }, { type: 'image', url: url + '.jpg' }] };
      },
      comparePhotos: async ({ pages }) => { compared.push(...pages.map(p => p.url)); return new Map(); },
    });
    assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
    assert.ok(addresses.indexOf(url) >= 0 && addresses.indexOf(url) < 4);
    assert.deepEqual(compared, [url]);
  });

sceneTest('留给临近日期订阅一个位置时，交替检索也能轮到所有网页结果',
  async ({ db }) => {
    const links = Array.from({ length: 8 }, (_, i) => ({ url: 'https://campus.example.org/story/' + i, title }));
    const seen = [new Set(), new Set()];
    const provider = { search: async () => links, verify: async () => [] };
    for (let i = 0; i < 12; i++) {
      const visited = [];
      const stats = await runBatch({ db, scopes, feeds, provider,
        clock: () => Date.parse(initialDay) + i * 8 * 24 * hour,
        fetchArticle: async row => {
          visited.push(row.url);
          return { title, publishedAt, blocks: [{ type: 'paragraph', text: evidence }] };
        },
      });
      assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
      assert.equal(visited.length, 4);
      assert.ok(visited.includes(url));
      for (const link of links.slice(0, 2)) assert.ok(visited.includes(link.url));
      for (const address of visited) if (address !== url) seen[i % 2].add(address);
    }
    for (const set of seen) assert.deepEqual(set, new Set(links.map(link => link.url)));
  });

sceneTest('读取原文期间被替换的订阅版本不占用合影复核名额',
  async ({ db, setVersion, unbound }) => {
    const calls = [];
    const result = await runBatch({ db, scopes, feeds, clock: () => Date.parse(initialDay),
      provider: { search: async () => [], verify: async () => { calls.push('verify'); return []; } },
      fetchArticle: async row => {
        calls.push(row.url);
        await setVersion(revisedVersion);
        return { title, publishedAt, blocks: [{ type: 'paragraph', text: evidence },
          { type: 'image', url: 'https://campus.example.org/crowd.jpg' }] };
      },
      comparePhotos: async () => { calls.push('compare'); return new Map(); },
    });
    assert.deepEqual(result, { searched: 1, added: 0, failed: 0 });
    assert.deepEqual(calls, [url]);
    await unbound(false);
  });

sceneTest('核对期间订阅已换版，旧稿不计新增也不触发老相册提频',
  async ({ db, setVersion, unbound, poll }) => {
    await db.query("UPDATE projects SET created_at='2025-01-01' WHERE id=1");
    const now = Date.parse('2026-06-09');
    await runBatch({ db, scopes, clock: () => Date.parse(date), provider: { search: async () => [] } });
    const stats = await runBatch({ db, scopes, feeds, clock: () => now,
      provider: { search: async () => [], verify: async () => {
        await setVersion(revisedVersion);
        return [{ index: 0, sameEvent: true, evidence }];
      } },
      fetchArticle: async () => ({ title, publishedAt, blocks: [{ type: 'paragraph', text: evidence },
        { type: 'image', url: url + '.jpg' }] }),
      comparePhotos: async ({ onScene }) => { onScene(url, [1, 2]); return new Map(); },
    });
    await unbound(false);
    const [[row]] = await db.query(`SELECT last_novel, next_run, (SELECT COUNT(*) FROM activity_web_candidates) AS n
      FROM activity_web_polls WHERE project_id=1`);
    assert.deepEqual(stats, { searched: 1, added: 0, failed: 0 });
    assert.equal(row.n, 0);
    assert.equal(row.last_novel, 0);
    assert.ok(row.next_run > now + 6 * 24 * hour);
    await poll('2026-06-17', revisedVersion);
    assert.equal((await unbound(true)).title, revisedTitle);
  });

sceneTest('有效订阅原址换版后重新发现一次，编辑只能复核新版',
  async ({ api, poll, setVersion, unbound }) => {
    await poll('2026-06-04');
    const old = await unbound(true);
    await setVersion(revisedVersion);
    await unbound(false);
    assert.equal(await poll('2026-06-05', revisedVersion), '海岚大学 2026年6月1日 现场');
    const current = await unbound(true);
    assert.equal(current.title, revisedTitle);
    assert.notEqual(current.reportKey, old.reportKey);
    await poll('2026-06-06', null);
    assert.equal((await unbound(true)).reportKey, current.reportKey);

    const event = await api('/albums/1/events', { name, date });
    const root = '/events/' + event.id;
    const { candidates } = await api(root + '/candidates');
    assert.deepEqual(candidates.map(item => item.reportKey), [current.reportKey]);
    await api(root + '/assets', { reportKey: old.reportKey, state: 'linked' }, 409);
  });

sceneTest('未绑定相册与观察库命中同一链接时，只展示并确认已复核的全网版本',
  async ({ db, api, unbound }) => {
    await db.query("UPDATE projects SET name='蓝鲸科技园' WHERE id=1");
    await db.query(`UPDATE wechat_monitor_articles SET source_url=?,title='蓝鲸科技园研学活动',published_at=? WHERE id=1;
      UPDATE wechat_monitor_revisions SET plain_text=? WHERE id=1`, [url, Date.parse(publishedAt), evidence]);
    const { monitorHints } = await api('/albums/1');
    assert.deepEqual(monitorHints.map(item => [item.articleId, item.url]), [[1, url]]);

    const result = await runBatch({ db, scopes, clock: () => Date.parse(initialDay),
      provider: {
        search: async () => [{ url, title }],
        verify: async () => [{ index: 0, sameEvent: true, evidence }],
      },
      fetchArticle: async () => ({ title, publishedAt, blocks: [{ type: 'paragraph', text: evidence }] }),
    });
    assert.equal(result.added, 1);
    const hint = await unbound(true);
    assert.equal(hint.fromWeb, true);
    assert.equal(hint.title, title);
    const { id, state } = await api('/albums/1/articles', { reportKey: hint.reportKey });
    assert.equal(state, 'linked');
    const [tracked] = await db.query('SELECT candidate_key AS reportKey FROM activity_web_reviews WHERE asset_id=?', [id]);
    assert.deepEqual(tracked, [{ reportKey: hint.reportKey }]);
  });
