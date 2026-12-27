const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { normalizeUrl, assetValues } = require('../lib/activity_values');
const { linkKey } = require('../lib/activity_web_policy');
const { fetchPage, assetUrl } = require('../lib/activity_web_source');
const { createDeepseek } = require('../lib/activity_web_deepseek');
const { isRestricted } = require('../lib/activity_web_backoff');
const { recommendations } = require('../lib/queries/activity_web');

const id = 'abcdef012345abcdef012345';
const note = 'https://www.xiaohongshu.com/explore/' + id;
const short = 'https://xhslink.com/o/YzAa1122';
const shared = 'https://www.xiaohongshu.com/discovery/item/' + id + '?xsec_token=sample&share_id=1';
const title = '海岚大学珊瑚科考交流会';

test('one public note identity for links from share, profile and search, independent of tracking', () => {
  for (const url of [note, shared, 'https://xiaohongshu.com/user/profile/' + id + '/' + id,
    'https://www.xiaohongshu.com/search_result/' + id + '#xsec_token=example']) {
    assert.equal(linkKey(url), note);
    const item = assetValues({ title, url, channel: '其他' });
    assert.equal(item.channel, '小红书');
    assert.equal(item.url, note);
  }
  assert.equal(normalizeUrl(short.replace('https:', 'http:') + '?share_id=1'), short);
  for (const url of [note + '/more', note.replace('/explore', '/user/profile'), short + '/r',
    'https://www.xiaohongshu.com/login', 'https://xhslink.com/redirect',
    'https://www.xiaohongshu.com/fake/../explore/' + id, 'https://news.example.org/?xsec_token=test']) {
    assert.throws(() => normalizeUrl(url), { code: 'INVALID_ACTIVITY_URL' });
  }
  assert.throws(() => assetValues({ title, channel: '小红书', url: note.replace('.com', '.com.example.org') }));
});

test('Flash considers public notes without retaining account links, secrets or duplicate URLs', async () => {
  const client = createDeepseek({ provider: 'lightingtheword', apiKey: randomUUID(), fetchImpl: async (_, opts) => {
    const body = JSON.parse(opts.body);
    assert.match(body.instructions, /小红书/);
    const sources = [shared, note, short, 'https://www.xiaohongshu.com/user/profile/' + id,
      'https://news.example.org/story?xsec_token=skip'].map(url => ({ url }));
    return Response.json({ status: 'completed', output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', sources } },
    ] });
  } });
  assert.deepEqual((await client.search(title)).map(x => x.url), [note, short]);
});

test('a short link has one authorized destination and static CDN exceptions stay local to the note', async () => {
  const open = async (input, { validateUrl }) => {
    assert.equal(input, short);
    validateUrl(new URL(short));
    validateUrl(new URL(shared));
    validateUrl(new URL(note));
    for (const url of [note.replace(id, '0'.repeat(24)), short, note.replace('.com', '.com.example.org')]) {
      assert.throws(() => validateUrl(new URL(url)), /UNRELATED_REDIRECT/);
    }
    assert.throws(() => validateUrl(new URL('https://www.xiaohongshu.com/404')), isRestricted);
    const response = Readable.from([Buffer.from('<title>note</title>')]);
    response.headers = { 'content-type': 'text/html' };
    response.statusCode = 200;
    return { response, url: shared };
  };
  assert.equal((await fetchPage(short, open)).url, note);
  const cdn = 'https://sns-webpic-qc.xhscdn.com/static/notes_pre_post/abcdef012345!nd_dft_wlteh_webp_3';
  assert.equal(assetUrl(cdn, note), cdn);
  assert.throws(() => assetUrl(cdn, 'https://news.example.org/page'));
  assert.throws(() => assetUrl(cdn + '?token=test', note));
  assert.throws(() => assetUrl(cdn.replace('.com/', '.com.example.org/'), note));
});

test('reviewing a note preserves its channel and still requires independent activity evidence', async () => {
  const projectId = 32, eventId = 71;
  const row = { title, projectId, eventId, url: note, evidence: title, plainText: title + '开幕。', completeText: 1 };
  const db = { async query(sql) {
    if (sql.includes('LEFT JOIN activity_web_polls')) return [[{ projectId, eventId, name: '珊瑚科考交流会' }]];
    if (sql.includes('JOIN activity_web_candidates w ON w.project_id')) return [[row]];
    if (sql.includes('ROW_NUMBER() OVER (PARTITION BY a.event_id')) return [[]];
    throw Error(sql);
  } };
  const run = () => recommendations(db, { scope: '2:1', web: { organization: '海岚大学' } },
    { eventId }, { exclusions: new Map() });
  const [item] = await run();
  assert.equal(item.channel, '小红书');
  assert.equal(item.sourceLabel, '小红书');
  assert.equal(item.fromWeb, true);
  row.evidence = '来自另一篇的无关内容';
  assert.deepEqual(await run(), []);
});
