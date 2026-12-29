const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const sharp = require('sharp');
const { visualMatches } = require('../lib/activity_web_visual');

const site = 'https://news.example.org/';
const image = name => ({ type: 'image', url: site + name + '.jpg' });
const page = (name, ids) => ({ url: site + name, blocks: ids.map(image) });
const range = (n, start = 1) => Array.from({ length: n }, (_, i) => start + i);
const photos = n => range(n).map(id => ({ id, thumbUrl: 'thumb/' + id, sectionId: 11 }));
const input = (pages, count = 3) => ({ scope: '10:20', projectId: 1, sectionId: 11, photos: photos(count), pages });
const solid = (grey, width = 320, height = 220) => sharp({ create: { width, height, channels: 3,
  background: { r: grey, g: grey, b: grey } } }).png().toBuffer();

// Keep the real decoder, thumbnail reduction, batching and candidate selection.
function fixture() {
  const downloads = [], reads = [], comparisons = [];
  const deps = {
    downloadWebImage(url, signal) {
      signal.throwIfAborted();
      downloads.push(url);
      return solid(parseInt(new URL(url).pathname.slice(1)) * 5);
    },
    readThumbnail(photo, signal) {
      signal.throwIfAborted();
      reads.push(photo.id);
      return solid(photo.id * 5);
    },
    compare(queries, gallery, signal) {
      signal.throwIfAborted();
      comparisons.push({ sections: queries.map(q => q.section), gallery: gallery.map(p => p.id) });
      return queries.map(q => gallery.filter(p => p.data === q.data).map(p => [.99, true, p.id]));
    },
  };
  return { deps, downloads, reads, comparisons };
}

test('one refresh and a search share successful thumbnail reductions only within the same job and version', async () => {
  const { jobVisualBudget } = require('../lib/activity_web_evidence');
  const { reads, deps } = fixture();
  const run = () => jobVisualBudget(options => visualMatches(options, deps));
  const compare = run();
  const a = page('existing', [1]), b = page('new', [3]);
  const first = input([a]), next = input([b]);
  assert.deepEqual(await compare(first, 8), new Map([[a.url, [1]]]));
  next.photos[1].photoVersion = 2;
  assert.deepEqual(await compare(next), new Map([[b.url, [3]]]));
  assert.deepEqual(reads.slice().sort(), [1, 2, 2, 3]);
  await run()(next);
  assert.equal(reads.length, 7);
  const isolated = run();
  await isolated(next, 8);
  await isolated({ ...next, scope: '10:21' });
  assert.equal(reads.length, 13);
});

test('deduplicates URLs, decoded copies and photo IDs, preserving each original article order', async () => {
  const a = page('one?utm_source=feed', [3, 1, 1, 2]), b = page('two', [2, 3]);
  const alias = { ...image(1), url: image(1).url + '?size=320' };
  a.blocks.splice(2, 0, alias);
  const duplicate = { url: site + 'repeat', blocks: [image(1), alias, image(1)] };
  const job = input([a, b, duplicate]);
  job.photos.push(job.photos[0], { id: 4, thumbUrl: 'thumb/4', sectionId: 12 }, { id: 5, sectionId: 11 });
  const { deps, downloads, reads, comparisons } = fixture();
  const hits = await visualMatches(job, deps);
  assert.deepEqual(hits, new Map([[a.url, [3, 1, 2]], [b.url, [2, 3]], [duplicate.url, [1]]]));
  assert.deepEqual(downloads, [image(3).url, image(1).url, alias.url, image(2).url]);
  assert.deepEqual(reads, [1, 2, 3]);
  assert.deepEqual(comparisons, [{ sections: [11, 11, 11], gallery: [1, 2, 3] }]);
});

test('a single long report gets the sixteen slots, keeping both ends after removing decorations', async () => {
  const single = fixture();
  const article = page('single', ['header', ...range(17), 'qrcode']);
  const job = input([article], 17);
  job.photos = job.photos.filter(p => [1, 2, 17].includes(p.id));
  assert.deepEqual(await visualMatches(job, single.deps), new Map([[article.url, [1, 2, 17]]]));
  assert.deepEqual(single.downloads, range(17).filter(id => id !== 9).map(id => image(id).url));
});

test('excludes file photos, stock illustrations and recommendations outside the story', async () => {
  const { deps, downloads } = fixture();
  const article = { url: site + 'news', blocks: [
    image(1), { type: 'caption', text: '图为往届会议现场（资料图）' },
    { ...image(2), alt: '历史图片' }, image(3), { type: 'caption', text: '会议现场' },
    { type: 'heading', text: '推荐阅读' }, image(4),
  ] };
  assert.deepEqual(await visualMatches(input([article], 4), deps), new Map([[article.url, [3]]]));
  assert.deepEqual(downloads, [image(3).url]);
});

test('shares sixteen slots across four publishers', async () => {
  const batch = fixture();
  const pages = range(5, 0).map(i => page('story-' + i, range(10, i * 10 + 1)));
  const hits = await visualMatches(input(pages, 40), batch.deps);
  assert.equal(batch.downloads.length, 16);
  assert.equal(batch.reads.length, 40);
  assert.equal(batch.comparisons.length, 1);
  assert.equal(hits.size, 4);
  for (const i of range(4, 0)) assert.deepEqual(hits.get(pages[i].url), [1, 4, 7, 10].map(j => i * 10 + j));
});

test('blank image addresses never resolve to the article itself or consume a sample slot', () => {
  const { articlesFor } = require('../lib/activity_web_illustrations');
  const blocks = ['', '  ', './logo.png', '../group.jpg', site + 'group.jpg', './end.jpg']
    .map(url => ({ type: 'image', url }));
  const [article] = articlesFor([{ url: site + 'events/report', blocks }], null, 2);
  assert.deepEqual(article.archive.blocks, [
    { ...image('group'), index: 0 }, { ...image('events/end'), index: 1 },
  ]);
});

test('WeChat captions keep ceremony photos and deduplicate only identical URLs', () => {
  const { articlesFor } = require('../lib/activity_web_illustrations');
  const src = 'https://mmbiz.qpic.cn/mmbiz_jpg/album/640?wx_fmt=jpeg&';
  const arrival = { type: 'image', url: src + 'id=1', alt: '学生代表前往年度表彰大会现场' };
  const ceremony = { type: 'image', url: src + 'id=2' };
  const blocks = [
    arrival, arrival, ceremony, { type: 'caption', text: '校领导为新生佩戴校徽' },
    { ...image(3), alt: '校徽' }, { ...image(4), alt: '往届学生佩戴校徽' },
    image(5), { type: 'caption', text: '为新生佩戴校徽（资料图）' },
  ];
  const [article] = articlesFor([{ url: site + 'ceremony', blocks }], null, 16);
  assert.deepEqual(article?.archive.blocks.map(b => b.url), [arrival.url, ceremony.url]);
});

test('English captions about sharing research keep the image without including share controls', () => {
  const { articlesFor } = require('../lib/activity_web_illustrations');
  const blocks = [
    { ...image(1), alt: 'Students share their research at the annual meeting' },
    { ...image(2), alt: 'Share' }, image('share@2x'), image('share-button'),
    { ...image(3), caption: 'Share on WeChat' },
  ];
  const [article] = articlesFor([{ url: site + 'research', blocks }], null, 16);
  assert.deepEqual(article?.archive.blocks.map(b => b.url), [image(1).url]);
});

test('bracketed decoration labels do not consume illustration slots', () => {
  const { articlesFor } = require('../lib/activity_web_illustrations');
  const blocks = [
    { ...image(1), alt: '【LOGO】' }, { ...image(2), caption: '（QR Code）' },
    image(3), { type: 'caption', text: '[divider]' }, { ...image(4), alt: ' 公众号LOGO ' },
    { ...image(5), alt: '【现场合影】' }, { ...image(6), alt: '社团标志（Logo）设计大赛颁奖现场' },
  ];
  const [article] = articlesFor([{ url: site + 'ceremony', blocks }], null, 16);
  assert.deepEqual(article.archive.blocks.map(b => b.url), [image(5).url, image(6).url]);
});

test('long articles keep the lead and group shot and sweep every interior slot on repeat visits', () => {
  const { articlesFor } = require('../lib/activity_web_illustrations');
  for (const [length, count] of [[29, 4], [29, 16], [6, 5], [10, 4], [60, 3], [3, 3]]) {
    const story = page('long', range(length));
    const seen = new Set();
    const passes = Math.ceil((length - 2) / (count - 2));
    for (let round = 1; round <= passes; round++) {
      const [article] = articlesFor([story], null, count, new Set(), round);
      const selected = article.archive.blocks.map(b => b.index);
      assert.equal(selected.length, count);
      assert.deepEqual(selected, [...new Set(selected)].sort((a, b) => a - b));
      assert.equal(selected[0], 0);
      assert.equal(selected.at(-1), length - 1);
      selected.forEach(i => seen.add(i));
    }
    assert.equal(seen.size, length);
  }
});

test('a later article sample can recover a match and re-read it under a smaller budget', async () => {
  const article = page('long', range(29));
  const original = input([article], 12);
  const { deps, downloads } = fixture();
  const picks = [];
  const read = (round, count, previous) => visualMatches({ ...original, illustrationRound: round,
    pages: [{ ...article, photoRefs: { illustrations: previous } }], imageBudget: count,
    onIllustrations(id, positions) { assert.equal(id, article.url); picks.push(positions); },
  }, deps);
  assert.deepEqual((await read(0, 4)).get(article.url), [1, 10]);
  assert.deepEqual((await read(1, 4)).get(article.url), [1, 8]);
  assert.deepEqual(picks, [[0, 9], [0, 7]]);
  downloads.length = 0;
  assert.deepEqual((await read(4, 2, picks[1])).get(article.url), [1, 8]);
  assert.deepEqual(new Set(downloads), new Set([image(1).url, image(8).url]));
  assert.deepEqual((await read(0, 4, [-1, null, '8', 99])).get(article.url), [1, 10]);
});

test('decoded dividers do not hide a group or shift the image sent for checking', async () => {
  const story = page('article', [1, 2, 3, 4]);
  const photo = await solid(85);
  const images = [null, await solid(8, 54, 54), await solid(10, 960, 170), photo, await solid(65, 220, 200)];
  const deps = {
    ...fixture().deps,
    downloadWebImage: url => images[Number(new URL(url).pathname.split('/').at(-1).split('.')[0])],
    compare: queries => queries.map(() => [[.91, false, 2], [.89, false, 3]]),
  };
  const scenes = [], picks = [], incomplete = [], checked = [];
  const job = {
    ...input([story]),
    onScene: (...args) => scenes.push(args),
    onIllustrations: (_, indexes) => picks.push(indexes),
    onIncomplete: id => incomplete.push(id),
    verifyGroup(ids, bytes) { checked.push(bytes); return null; },
  };
  await visualMatches(job, deps);
  assert.deepEqual(scenes, [[story.url, [2, 3]]]);
  assert.deepEqual(picks, [[2]]);
  assert.deepEqual(checked, [photo]);
  assert.deepEqual(incomplete, []);
  // Genuine unreadable bytes still veto the scene, even next to valid dividers.
  images[1] = Buffer.from('invalid');
  await visualMatches(job, deps);
  assert.deepEqual(incomplete, [story.url]);
  assert.equal(scenes.length, 1);
  assert.equal(checked.length, 1);
});

test('inspects only public original image blocks and isolates decorations, invalid data and missing thumbnails', async () => {
  const { deps, downloads, reads, comparisons } = fixture();
  const a = page('a', [3, 4, 5, 6, 2, 1]);
  a.blocks.unshift({ type: 'paragraph', url: image(7).url }, null, image('logo'), image('share-icon'),
    image('qr-code'), { ...image(8), alt: '扫码关注' },
    ...['https://127.0.0.1/8.jpg', 'data:image/png,foo', 'https://other.example.org/endpoint', '/pixel.gif',
      'https://user@news.example.org/8.jpg'].map(url => ({ type: 'image', url })));
  const b = page('b', [1, 2, 7]);
  const job = input([a, b, { ...a, url: 'https://localhost/a', blocks: [image(8), image(9)] }], 7);
  const hits = await visualMatches(job, {
    ...deps,
    downloadWebImage(url, signal) {
      if (url === image(3).url) return solid(15, 64, 64);
      if (url === image(4).url) return solid(20, 1200, 180);
      if (url === image(5).url) return Buffer.from('unreadable');
      if (url === image(6).url) throw Error('gone');
      return deps.downloadWebImage(url, signal);
    },
    readThumbnail(photo, signal) {
      if (photo.id === 7) throw Error('unavailable');
      return deps.readThumbnail(photo, signal);
    },
    compare(queries, gallery, signal) {
      const ranks = deps.compare(queries, gallery, signal);
      ranks[2] = [[.99, true, 7]]; // An unread thumbnail cannot substantiate an ID.
      return ranks;
    },
  });
  assert.deepEqual(hits, new Map([[a.url, [2, 1]], [b.url, [1, 2]]]));
  assert.deepEqual(downloads, [image(2).url, image(1).url, image(7).url]);
  assert.deepEqual(reads, range(6));
  assert.deepEqual(comparisons, [{ sections: [11, 11, 11], gallery: range(6) }]);
});

test('compares across both gallery batches before accepting reliable, unambiguous album IDs', async () => {
  const a = page('a', range(6)), b = page('b', [1, 2, 3]);
  const job = { ...input([a, b], 257), sectionId: null };
  job.photos[128].sectionId = 12;
  const { deps } = fixture();
  const thumb = await solid(65);
  const batches = [];
  const hits = await visualMatches(job, {
    ...deps,
    readThumbnail: () => thumb,
    compare(queries, gallery) {
      batches.push([queries.map(q => q.section), gallery.map(p => p.id)]);
      return gallery[0].id === 1
        ? [[[.99, true, 1]], [[.99, false, 2]], [[.99, true, 3]], [[.99, true, 3]], [], [[.99, true, 999]]]
        : [[[.95, false, 130]], [], [], [], [[.98, true, 129]], []];
    },
  });
  // Check the two complete slices independently of parallel completion order.
  batches.sort((left, right) => left[1][0] - right[1][0]);
  assert.deepEqual(batches, [[Array(6).fill(null), range(128)], [Array(6).fill(null), range(128, 129)]]);
  assert.deepEqual(hits, new Map([[a.url, [3, 129]], [b.url, [3]]]));
});

const near = [[.794829, false, 1], [.793954, false, 2]];

test('an uncertain group in the middle keeps its position for the next face check', async () => {
  const article = page('long', range(29));
  const opts = input([article]);
  const { deps } = fixture();
  let positions;
  const selected = await solid(8 * 5);
  const scenes = [];
  for (const [illustrationRound, imageBudget] of [[1, 4], [2, 1]]) {
    const results = await visualMatches({ ...opts, illustrationRound, imageBudget,
      pages: [{ ...article, photoRefs: { illustrations: positions } }],
      onScene: (...args) => scenes.push(args),
      onIllustrations(id, indexes) { positions = indexes; },
      verifyGroup: async (ids, original) => original.equals(selected) ? 'a'.repeat(64) : null,
    }, { ...deps, compare: queries => queries.map((_, i) => i === (imageBudget === 4 ? 1 : 0) ? near : []) });
    assert.deepEqual(results, new Map());
    assert.deepEqual(positions, [7]);
    assert.deepEqual(scenes.at(-1), [article.url, [1, 2], 'a'.repeat(64)]);
  }
  assert.equal(scenes.length, 2);
});

test('reports only the strongest scene pair per article, never as verified photos or alongside one', async () => {
  const a = page('story', [4, 5, 6]), b = page('verified', [7, 8]), c = page('boundary', [9]);
  const { deps, downloads, reads } = fixture();
  const scenes = [], slots = [];
  const job = { ...input([a, b, c]), onScene: (...args) => scenes.push(args), onImageSlots: n => slots.push(n) };
  const hits = await visualMatches(job, {
    ...deps,
    compare: () => [
      [[.82, false, 3], [.77, false, 2]], near, [[.8, false, 3], [.78, false, 1]],
      near, [[.99, true, 3]], [[.815, false, 3], [.76, false, 1]],
    ],
  });
  assert.deepEqual(hits, new Map([[b.url, [3]]]));
  assert.deepEqual(scenes, [[a.url, [1, 2]], [c.url, [3, 1]]]);
  assert.deepEqual(slots, [0, 6]);
  assert.equal(downloads.length, 6);
  assert.deepEqual(reads, [1, 2, 3]);
});

const groupRevision = 'a0b1c2d3'.repeat(8);

test('three independent illustrations pin a similar set in article order without a face check', async () => {
  const story = page('report', [4, 5, 6, 7]);
  const sets = [], picks = [], checks = [], scenes = [];
  const hits = await visualMatches({
    ...input([story]), onSimilarSet: (...args) => sets.push(args), onScene: (...args) => scenes.push(args),
    onIllustrations: (...args) => picks.push(args), verifyGroup: ids => checks.push(ids),
  }, { ...fixture().deps, compare: () => [[[.90, false, 3]], [], [[.96, false, 1]], [[.92, false, 2]]] });
  assert.deepEqual(sets, [[story.url, [3, 1, 2]]]);
  assert.deepEqual(picks, [[story.url, [0, 2, 3]]]);
  assert.deepEqual(checks, []);
  assert.deepEqual(scenes, []);
  assert.deepEqual(hits, new Map());
});

test('similar sets require three distinct, unambiguous matches in one fully read section', async () => {
  const story = page('report', [4, 5, 6]);
  const { deps } = fixture();
  const split = photos(4);
  split[2].sectionId = 12;
  for (const [reason, { pages = [story], album = photos(4), third = [[.91, false, 3]],
    readThumbnail = deps.readThumbnail, incomplete = [] }] of [
    ['shared URL', { pages: [story, page('other', [6])] }],
    ['shared bytes', { pages: [story, page('other', ['6-copy'])] }],
    ['same ID', { third: [[.91, false, 2]] }],
    ['same thumbnail', { readThumbnail: p => solid(p.id === 3 ? 10 : p.id * 5) }],
    ['split sections', { album: split }],
    ['low score', { third: [[.89999, false, 3]] }],
    ['close runner-up', { third: [[.91, false, 3], [.855, false, 2]] }],
    ['partial page', { pages: [{ ...story, partial: true }] }],
    ['missing illustration', { pages: [page('report', [4, 5, 6, 7])], incomplete: [story.url] }],
    ['missing thumbnail', { readThumbnail: p => p.id === 4 ? null : solid(p.id * 5), incomplete: [story.url] }],
  ]) {
    const sets = [], missed = [];
    await visualMatches({ ...input(pages), sectionId: null, photos: album,
      onSimilarSet: (...args) => sets.push(args), onIncomplete: id => missed.push(id),
    }, { ...deps, readThumbnail, compare: () => [[[.93, false, 1]], [[.92, false, 2]], third],
      downloadWebImage: (url, s) => url === image(7).url ? null : deps.downloadWebImage(url, s) });
    assert.deepEqual(sets, [], reason);
    assert.deepEqual(missed, incomplete, reason);
  }
});

test('a montage can support a scene alongside a separate illustration, never a usage or face match', async () => {
  const story = page('feature', [7, 8]), sets = [], picks = [], checks = [];
  const hits = await visualMatches({
    ...input([story], 5), onSimilarSet: (...args) => sets.push(args), onIllustrations: (...args) => picks.push(args),
    verifyGroup: ids => checks.push(ids),
  }, { ...fixture().deps, compare(queries, gallery, signal, options) {
    assert.equal(options.panelCandidates, true);
    // Two clear images flanking a burst with no unique winner.
    return { matches: [[], [[.97, false, 5]]],
      panels: [[[[.99, true, 1]], [[.99, true, 2], [.989, true, 3]], [[.98, true, 4]]], []] };
  } });
  assert.deepEqual(sets, [[story.url, [1, 4, 5]]]);
  assert.deepEqual(picks, [[story.url, [0, 1]]]);
  assert.deepEqual(checks, []);
  assert.deepEqual(hits, new Map());
});

test('crops cannot turn one source, a duplicated photo, a partial read or a weak crop into three votes', async () => {
  const story = page('feature', [7, 8]);
  const pair = [[[.99, true, 1]], [[.98, true, 2]]];
  for (const [label, { grids = pair, last = [[.97, false, 3]], first = [], pages = [story], count = 4 }] of [
    ['one illustration', { grids: [...pair, [[.98, true, 3]]], last: [] }],
    ['duplicate illustration', { pages: [page('feature', [7, '7-copy'])], grids: [...pair, [[.98, true, 3]]] }],
    ['same album photo', { last: [[.97, false, 2]] }],
    ['weak', { grids: [pair[0], [[.89, true, 2]]] }],
    ['unverified', { grids: [pair[0], [[.98, false, 2]]] }],
    ['out-of-sample', { grids: [pair[0], [[.99, true, 89]]] }],
    ['untrusted', { grids: [pair[0], [['.99', true, 2]]] }],
    ['partial page', { pages: [{ ...story, partial: true }] }],
    ['shared content', { pages: [story, page('other', ['7-copy'])] }],
    ['whole image evidence', { first: [[.97, false, 4]] }],
    ['too few photos', { count: 2, last: [] }],
  ]) {
    const sets = [], checks = [];
    const hits = await visualMatches({ ...input(pages, count), onSimilarSet: (...args) => sets.push(args),
      verifyGroup: ids => checks.push(ids) }, { ...fixture().deps, compare(queries, gallery, signal, opts) {
      assert.equal(opts.panelCandidates, count >= 3);
      return { matches: [first, last].slice(0, queries.length), panels: [grids, []].slice(0, queries.length) };
    } });
    assert.deepEqual(sets, [], label);
    assert.deepEqual(hits, new Map(), label);
    assert.ok(!checks.flat().includes(1), label);
  }
});

test('cropped images compete across gallery batches with a stable grid and a global runner-up', async () => {
  const story = page('feature', [7, 8]), { deps } = fixture();
  const thumbs = await Promise.all([10, 20, 30, 40].map(grey => solid(grey)));
  for (const [label, cells, valid] of [
    ['clear second batch', [[], [[.99, true, 129]]], true],
    ['ties in different batches', [[[.98, true, 129]], [[.99, true, 129]]], false],
    ['layout changed', [[], [], [[.99, true, 129]]], false],
    ['missing grid', null, false],
  ]) {
    const sets = [];
    await visualMatches({ ...input([story], 129), onSimilarSet: (...args) => sets.push(args) },
      { ...deps, readThumbnail: p => thumbs[p.id === 129 ? 2 : Math.min(p.id - 1, 3)],
        compare(queries, gallery) {
          if (gallery[0].id === 1) return { matches: [[], [[.97, false, 2]]],
            panels: [[[[.99, true, 1]], []], []] };
          return { matches: [[], []], panels: [cells, []] };
        } });
    assert.deepEqual(sets, valid ? [[story.url, [1, 129, 2]]] : [], label);
  }
});

test('choosing the lower-scoring group pins and verifies only its original illustration', async () => {
  const story = page('report', [4, 5, 6]);
  const group = await solid(30);
  const { deps } = fixture();
  const choices = [], checks = [], picks = [], scenes = [];
  const hits = await visualMatches({
    ...input([story]), onSimilarSet: (...args) => scenes.push(args), onScene: (...args) => scenes.push(args),
    onIllustrations: (...args) => picks.push(args),
    async chooseGroup(ids) { choices.push(ids); return 1; },
    verifyGroup(ids, bytes) { checks.push([ids, bytes === group]); return groupRevision; },
  }, { ...deps, downloadWebImage: (url, s) => url === image(6).url ? group : deps.downloadWebImage(url, s),
    compare: () => [[[.97, false, 3]], [], [[.91, false, 1]]] });
  assert.deepEqual(choices, [[3, 1]]);
  assert.deepEqual(checks, [[[1], true]]);
  assert.deepEqual(picks, [[story.url, [2]]]);
  assert.deepEqual(scenes, [[story.url, [1], groupRevision]]);
  assert.deepEqual(hits, new Map());
});

test('a lone album photo needs group verification and never becomes an exact hit', async () => {
  const story = page('story', [4]);
  const original = await solid(20);
  const calls = [], scenes = [], modes = [];
  const job = { ...input([story], 1), onScene: (...args) => scenes.push(args) };
  const deps = {
    ...fixture().deps,
    downloadWebImage: () => original,
    compare(queries, gallery, signal, options) {
      modes.push(options.sceneCandidates);
      return [[[.78, false, 1]]];
    },
  };
  await visualMatches({ ...job, verifyGroup: true }, deps);
  await visualMatches({ ...job, onScene: undefined, verifyGroup: ids => calls.push(ids) }, deps);
  const hits = await visualMatches({
    ...job,
    verifyGroup(ids, bytes, signal) {
      calls.push([ids, bytes === original, signal.aborted]);
      return groupRevision;
    },
  }, deps);
  assert.deepEqual(modes, [false, false, true]);
  assert.deepEqual(calls, [[[1], true, false]]);
  assert.deepEqual(scenes, [[story.url, [1], groupRevision]]);
  assert.deepEqual(hits, new Map());
});

test('only the strongest isolated leader can use the check, after any eligible pair', async () => {
  const first = page('first', [4]), second = page('second', [5, 6]), last = page('last', [7]);
  const lone = [[.9, false, 2]], separated = [[.84499, false, 1], [.9, false, 3]];
  for (const pair of [false, true]) {
    const calls = [], scenes = [];
    const hits = await visualMatches({
      ...input([first, second, last]), onScene: (...args) => scenes.push(args),
      verifyGroup(ids) { calls.push(ids); return groupRevision; },
    }, { ...fixture().deps, compare: () => [[near[0]], separated, pair ? near : [], lone] });
    const ids = pair ? [1, 2] : [3];
    assert.deepEqual(calls, [ids]);
    assert.deepEqual(scenes, [[second.url, ids, groupRevision]]);
    assert.deepEqual(hits, new Map());
  }
});

test('a repeating search rotates its group check and a queued report can reserve the next one', async () => {
  const pair = page('pair', [4]), single = page('single', [5]);
  const cases = [
    [{ groupOffset: 0 }, [1, 2], single.url],
    [{ groupOffset: 1 }, [3], pair.url],
    [{ groupOffset: 2 }, [1, 2], single.url],
    [{ preferredGroup: single.url }, [3], pair.url],
  ];
  for (const [options, chosen, waiting] of cases) {
    const calls = [], deferred = [], hints = [];
    await visualMatches({
      ...input([pair, single]), ...options,
      onScene: (...args) => hints.push(args),
      onGroupDeferred: (...args) => deferred.push(args),
      verifyGroup: ids => { calls.push(ids); return groupRevision; },
    }, { ...fixture().deps, compare: () => [near, [[.91, false, 3]]] });
    assert.deepEqual(calls, [chosen]);
    assert.deepEqual(deferred, [[waiting, true]]);
    assert.deepEqual(hints.filter(h => h[2]).map(h => h[1]), [chosen]);
  }
});

test('weak, close, duplicate and untrusted leaders cannot qualify as singles', async () => {
  const rankings = [
    [[.77999, false, 1]], [[.8, false, 1], [.745, false, 2]], [[.8, false, 1], [.75, false, 2]],
    [[.9, false, 1], [.9, false, 2], [.76, false, 3]], [[.9, false, 1], [.7, false, 99]],
  ];
  const calls = [], scenes = [];
  const copy = await solid(30);
  const hits = await visualMatches({
    ...input([page('story', range(rankings.length))]), onScene: (...args) => scenes.push(args),
    verifyGroup(ids) { calls.push(ids); return groupRevision; },
  }, { ...fixture().deps, readThumbnail: () => copy, compare: () => rankings });
  assert.deepEqual(calls, []);
  assert.deepEqual(scenes, []);
  assert.deepEqual(hits, new Map());
});

test('singles exclude partial, shared, archival and already matched reports', async () => {
  const partial = { ...page('partial', [4]), partial: true };
  const shared = page('shared', [5, 6]), alias = page('alias', [5, 7, 8]), exact = page('exact', [9, 10]);
  alias.blocks[2].alt = '资料图';
  const calls = [], scenes = [];
  const { deps } = fixture();
  const hits = await visualMatches({
    ...input([partial, shared, alias, exact]), onScene: (...args) => scenes.push(args),
    verifyGroup(ids) { calls.push(ids); return groupRevision; },
  }, {
    ...deps,
    downloadWebImage: (url, s) => deps.downloadWebImage(url === image(7).url ? image(6).url : url, s),
    compare: queries => queries.map((_, i) => i === 4 ? [[.99, true, 1]] : [near[1]]),
  });
  assert.deepEqual(hits, new Map([[exact.url, [1]]]));
  assert.deepEqual(calls, []);
  assert.deepEqual(scenes, []);
});

test('a single has no geometric fallback on conflict, invalid revision or verification error', async () => {
  const story = page('story', [4]);
  const scenes = [], calls = [];
  const results = [false, null, groupRevision.slice(1), groupRevision.toUpperCase(), Error('failed')];
  for (const result of results) {
    const hits = await visualMatches({
      ...input([story]), onScene: (...args) => scenes.push(args),
      verifyGroup(ids) {
        calls.push(ids);
        if (result instanceof Error) throw result;
        return result;
      },
    }, { ...fixture().deps, compare: () => [[near[0]]] });
    assert.deepEqual(hits, new Map());
  }
  assert.deepEqual(calls, results.map(() => [1]));
  assert.deepEqual(scenes, []);
});

for (const outcome of ['timeout', 'null', 'error', 'conflict', 'disabled', 'success']) {
  test(`defers only unchecked single-photo sources on verifier ${outcome}`, { timeout: 3000 }, async () => {
    const queued = page('queued', [4]), chosen = page('chosen', [5]), exact = page('verified', [6]);
    const calls = [], scenes = [], deferred = [], incomplete = [];
    let pending;
    const hits = await visualMatches({
      ...input([queued, chosen, exact]),
      onScene: (...args) => scenes.push(args),
      onGroupDeferred: url => deferred.push(url),
      onIncomplete: url => incomplete.push(url),
      verifyGroup: outcome === 'disabled' ? undefined : async (ids, bytes, signal) => {
        calls.push(ids);
        if (outcome === 'timeout') { pending = signal; return new Promise(() => {}); }
        if (outcome === 'error') throw Error('failed');
        if (outcome === 'conflict') return false;
        return outcome === 'success' ? groupRevision : null;
      },
    }, { ...fixture().deps, verifyTimeoutMs: 20,
      compare: () => [[[.81, false, 1]], [[.9, false, 2]], [[.99, true, 3]]] });
    if (outcome === 'timeout') assert.ok(pending.aborted);
    assert.deepEqual(calls, outcome === 'disabled' ? [] : [[2]]);
    assert.deepEqual(scenes, outcome === 'success' ? [[chosen.url, [2], groupRevision]] : []);
    assert.deepEqual(hits, new Map([[exact.url, [3]]]));
    assert.deepEqual(incomplete, []);
    const expected = outcome === 'disabled' ? [] : [queued.url];
    if (['timeout', 'null', 'error'].includes(outcome)) expected.push(chosen.url);
    assert.deepEqual(deferred.sort(), expected.sort());
  });
}

test('partial reports keep exact hits but reserve the original budget and group check for complete reports', async () => {
  const truncated = { ...page('partial', [4, 5, 6]), partial: true };
  const exact = { ...page('partial-exact', [1]), partial: 1 };
  const full = page('complete', [7]);
  const padded = Buffer.alloc(7 * 1024 * 1024);
  (await solid(20)).copy(padded);
  const original = Buffer.alloc(6 * 1024 * 1024);
  (await solid(35)).copy(original);
  const calls = [], scenes = [], incomplete = [];
  const { deps } = fixture();
  const hits = await visualMatches({
    ...input([truncated, exact, full]), onScene: (...args) => scenes.push(args),
    onIncomplete: id => incomplete.push(id),
    verifyGroup(ids, bytes) { calls.push([ids, bytes === original]); return groupRevision; },
  }, {
    ...deps,
    downloadWebImage(url, signal) {
      if (url === image(7).url) return original;
      if (url !== image(1).url) return padded;
      return deps.downloadWebImage(url, signal);
    },
    compare: () => [[[.95, false, 3], [.94, false, 2]], [[.99, true, 1]], near],
  });
  assert.deepEqual(hits, new Map([[exact.url, [1]]]));
  assert.deepEqual(incomplete, []);
  assert.deepEqual(calls, [[[1, 2], true]]);
  assert.deepEqual(scenes, [[full.url, [1, 2], groupRevision]]);
});

test('spends the single check on the strongest available pair while preserving scene order', async () => {
  const pages = [page('early', [4]), page('strong', [5, 6]), page('tie', [7])];
  const calls = [], scenes = [];
  const original = await solid(25);
  const { deps } = fixture();
  await visualMatches({
    ...input(pages), onScene: (...args) => scenes.push(args),
    verifyGroup(ids, bytes) { calls.push([ids, bytes === original]); return groupRevision; },
  }, {
    ...deps,
    downloadWebImage: (url, signal) => url === image(5).url ? original : deps.downloadWebImage(url, signal),
    compare: () => [near, [[.86, false, 3], [.84, false, 1]], [], [[.86, false, 2], [.84, false, 3]]],
  });
  assert.deepEqual(calls, [[[3, 1], true]]);
  assert.deepEqual(scenes, [[pages[0].url, [1, 2]], [pages[1].url, [3, 1], groupRevision], [pages[2].url, [2, 3]]]);
});

test('verifies the second illustration once despite a failed reduction, decoded aliases and a shared URL', async () => {
  const partial = page('partial', [8, 9]), exact = page('exact', [10, 11, 4]);
  const story = page('story', [4, 5, 6]), other = page('other', [7]);
  const originals = await Promise.all(range(8, 4).map(n => solid(n * 5)));
  const byUrl = new Map(originals.map((bytes, i) => [image(i + 4).url, bytes]));
  byUrl.set(image(8).url, byUrl.get(image(8).url).subarray(0, 100)); // PNG header survives, pixels do not.
  byUrl.set(image(11).url, byUrl.get(image(10).url));
  const calls = [], scenes = [], incomplete = [], downloads = [];
  const hits = await visualMatches({
    ...input([partial, exact, story, other]),
    onIncomplete: id => incomplete.push(id),
    onScene: (...args) => scenes.push(args),
    async verifyGroup(ids, bytes, signal) {
      calls.push([ids, bytes === byUrl.get(image(5).url), signal.aborted]);
      return groupRevision;
    },
  }, {
    ...fixture().deps,
    downloadWebImage(url) { downloads.push(url); return byUrl.get(url); },
    // Unique queries in order: 9, 10, 4, 5, 6, 7.
    compare: () => [near, [[.99, true, 3]], [[.92, false, 3], [.91, false, 1]], near,
      [[.8, false, 3], [.78, false, 1]], near],
  });
  assert.deepEqual(downloads.sort(), [...byUrl.keys()].sort());
  assert.deepEqual(calls, [[[1, 2], true, false]]);
  assert.deepEqual(scenes, [[story.url, [1, 2], groupRevision], [other.url, [1, 2]]]);
  assert.deepEqual(hits, new Map([[exact.url, [3]]]));
  assert.deepEqual(incomplete, [partial.url]);
});

test('byte-identical CDN copies share cache space, leaving room for the group shot', async () => {
  // With three concurrent reads, two copies must finish before the group shot starts.
  const story = page('story', [3, 4, 5, 6, 7]);
  const copy = Buffer.alloc(5 * 1024 * 1024);
  (await solid(20)).copy(copy);
  const group = Buffer.alloc(copy.length);
  (await solid(35)).copy(group);
  const calls = [], scenes = [];
  await visualMatches({
    ...input([story]), onScene: (...args) => scenes.push(args),
    verifyGroup(ids, bytes) { calls.push([ids, bytes === group]); return groupRevision; },
  }, {
    ...fixture().deps,
    downloadWebImage: url => url === image(7).url ? group : Buffer.from(copy),
    compare: () => [[], near],
  });
  assert.deepEqual(calls, [[[1, 2], true]]);
  assert.deepEqual(scenes, [[story.url, [1, 2], groupRevision]]);
});

test('does not substitute or refetch an illustration that exceeds the remaining 12 MiB', async () => {
  const story = page('story', [4, 5, 6, 7]);
  const padded = async grey => {
    const bytes = Buffer.alloc(6 * 1024 * 1024 + 1);
    (await solid(grey)).copy(bytes);
    return bytes;
  };
  // Three concurrent reads ensure a previous original is retained before the fourth starts.
  const first = await padded(50), last = await padded(90);
  for (const ranking of [near, [near[0]]]) {
    const scenes = [], downloads = [];
    let calls = 0;
    await visualMatches({
      ...input([story]), onScene: (...args) => scenes.push(args),
      async verifyGroup() { calls++; return groupRevision; },
    }, {
      ...fixture().deps,
      downloadWebImage(url) { downloads.push(url); return url === image(7).url ? last : first; },
      compare: () => [[], ranking],
    });
    assert.equal(calls, 0);
    assert.deepEqual(downloads, story.blocks.map(b => b.url));
    assert.deepEqual(scenes, ranking.length === 2 ? [[story.url, [1, 2]]] : []);
  }
});

test('a different group at the same venue suppresses only its scene hint, never a verified photograph', async () => {
  const story = page('story', [4]), exact = page('verified', [5]);
  const scenes = [], incomplete = [];
  let compared = 0;
  const hits = await visualMatches({
    ...input([story, exact]), onScene: (...args) => scenes.push(args), onIncomplete: id => incomplete.push(id),
    verifyGroup() { compared++; return false; },
  }, { ...fixture().deps, compare: () => [near, [[.99, true, 3]]] });
  assert.equal(compared, 1);
  assert.deepEqual(scenes, []);
  assert.deepEqual(hits, new Map([[exact.url, [3]]]));
  assert.deepEqual(incomplete, []);
});

test('invalid or failed group verification preserves the two-argument hint and exact results', async () => {
  const story = page('story', [4]), exact = page('verified', [5]);
  for (const value of [null, groupRevision.toUpperCase(), groupRevision.slice(1), [groupRevision], Error('failed')]) {
    const scenes = [], incomplete = [];
    const deferred = [];
    const hits = await visualMatches({
      ...input([story, exact]), onScene: (...args) => scenes.push(args), onIncomplete: id => incomplete.push(id),
      onGroupDeferred: url => deferred.push(url),
      async verifyGroup(ids) {
        ids.reverse();
        if (value instanceof Error) throw value;
        return value;
      },
    }, { ...fixture().deps, compare: () => [near, [[.99, true, 3]]] });
    assert.deepEqual(scenes, [[story.url, [1, 2]]]);
    assert.deepEqual(deferred, []);
    assert.deepEqual(hits, new Map([[exact.url, [3]]]));
    assert.deepEqual(incomplete, []);
  }
});

test('interrupts a stalled verifier, falling back only while still active', { timeout: 3000 }, async () => {
  const story = page('story', [4]), exact = page('verified', [5]);
  for (const cancel of [false, true]) {
    const scenes = [], incomplete = [];
    let active = true, pending;
    const hits = await visualMatches({
      ...input([story, exact]), active: () => active,
      onScene: (...args) => scenes.push(args), onIncomplete: id => incomplete.push(id),
      verifyGroup(ids, bytes, signal) {
        pending = signal;
        if (cancel) active = false;
        return new Promise(() => {});
      },
    }, { ...fixture().deps, verifyTimeoutMs: cancel ? 1500 : 20, compare: () => [near, [[.99, true, 3]]] });
    assert.ok(pending.aborted);
    assert.deepEqual(scenes, cancel ? [] : [[story.url, [1, 2]]]);
    assert.deepEqual(hits, new Map([[exact.url, [3]]]));
    assert.deepEqual(incomplete, []);
  }
});

test('a batch timeout during the group check marks only outstanding scenes for retry', { timeout: 4000 }, async () => {
  const story = page('story', [4]), exact = page('verified', [5]), other = page('another', [6]);
  const scenes = [], incomplete = [];
  let pending;
  const hits = await visualMatches({
    ...input([story, exact, other]),
    onScene: (...args) => scenes.push(args), onIncomplete: id => incomplete.push(id),
    verifyGroup(ids, bytes, signal) { pending = signal; return new Promise(() => {}); },
  }, { ...fixture().deps, timeoutMs: 650, compare: () => [near, [[.99, true, 3]], near] });
  assert.ok(pending.aborted);
  assert.deepEqual(scenes, []);
  assert.deepEqual(hits, new Map([[exact.url, [3]]]));
  assert.deepEqual(incomplete, [story.url, other.url]);
});

test('a third distinct image can support a scene without turning two identical leaders into a unique hit', async () => {
  const story = page('same-batch', [1]);
  const scenes = [];
  const [copy, other] = await Promise.all([solid(80), solid(120)]);
  const hits = await visualMatches({ ...input([story], 3), onScene: (...args) => scenes.push(args) }, {
    ...fixture().deps,
    readThumbnail: p => p.id === 3 ? other : copy,
    compare(queries, gallery, signal, options) {
      assert.equal(options.sceneCandidates, true);
      assert.equal(gallery.length, 3);
      return [[[.81, true, 1], [.81, true, 2], [.79, false, 3]]];
    },
  });
  assert.deepEqual(scenes, [[story.url, [1, 3]]]);
  assert.deepEqual(hits, new Map());
});

test('merges scene rankings across batches, skipping identical thumbnail data and rejecting wrong-batch IDs', async () => {
  const pages = ['pair', 'copies', 'foreign'].map((name, i) => page(name, [i + 1]));
  const scenes = [], batches = [];
  const [copy, other] = await Promise.all([solid(80), solid(120)]);
  const hits = await visualMatches({ ...input(pages, 130), onScene: (...args) => scenes.push(args) }, {
    ...fixture().deps,
    readThumbnail: p => p.id === 130 ? other : copy,
    compare(queries, gallery) {
      batches.push(gallery.length);
      assert.equal(queries.length, 3);
      return gallery[0].id === 1
        ? [[[.8, false, 1]], [[.8, false, 1]], [[.8, false, 1], [.79, false, 130]]]
        : [[[.81, false, 129], [.79, false, 130]], [[.81, false, 129]], []];
    },
  });
  assert.deepEqual(batches.sort((a, b) => a - b), [2, 128]);
  assert.deepEqual(scenes, [[pages[0].url, [129, 130]]]);
  assert.deepEqual(hits, new Map());
});

test('excludes shared illustrations by URL or decoded content, even with a partial sample', async () => {
  const a = page('one', [1, 2]), b = page('two', [1, 3]), c = page('three', [4, 2]);
  const scenes = [];
  const { deps } = fixture();
  const job = { ...input([a, b, c]), onScene: (...args) => scenes.push(args) };
  const rank = {
    ...deps,
    downloadWebImage: (url, signal) => deps.downloadWebImage(url === image(3).url ? image(2).url : url, signal),
    compare: queries => queries.map(() => near),
  };
  await visualMatches(job, rank);
  assert.deepEqual(scenes, [[c.url, [1, 2]]]);
  scenes.length = 0;
  await visualMatches({ ...job, pages: [a, page('other', [4, 1])], imageBudget: 1 }, rank);
  assert.deepEqual(scenes, []);
  // The incomplete story still disqualifies its reprinted photo at another CDN URL.
  let checks = 0;
  await visualMatches({ ...job, pages: [{ ...a, partial: true }, b], verifyGroup() { checks++; } }, rank);
  assert.equal(checks, 0);
  assert.deepEqual(scenes, []);
});

test('ignores weak or untrusted scene rankings and never combines unrelated illustrations', async () => {
  const rankings = [
    [near[0]], [near[1]], [[.8, false, 1], [.75999, false, 2]], [[.82, false, 1], [.76, false, 2]],
    [near[0], near[0]], [near[0], [.79, false, 99]], [near[0], [.79, false, 4]],
    [[NaN, false, 1], near[1]], [[Infinity, false, 1], near[1]], [['0.8', false, 1], near[1]],
    [[1.01, false, 1], [.99, false, 2]], [[.8, null, 1], near[1]], [near[0], [.79, false, '2']],
  ];
  const job = input([page('invalid', range(rankings.length))], 4);
  job.photos[3].sectionId = 12;
  const scenes = [];
  const hits = await visualMatches({ ...job, onScene: (...args) => scenes.push(args) },
    { ...fixture().deps, compare: () => rankings });
  assert.deepEqual(hits, new Map());
  assert.deepEqual(scenes, []);
});

test('whole-album search keeps exact hits but never pairs thumbnails from different sections', async () => {
  const a = page('story', [4]), b = page('exact', [5]);
  const scenes = [];
  const job = { ...input([a, b]), sectionId: null, onScene: (...args) => scenes.push(args) };
  job.photos[1].sectionId = 12;
  const hits = await visualMatches(job, { ...fixture().deps, compare: () => [near, [[.99, true, 2]]] });
  assert.deepEqual(hits, new Map([[b.url, [2]]]));
  assert.deepEqual(scenes, []);
});

test('suppresses scenes on incomplete reads or cancellation and isolates callback errors from exact hits', async () => {
  const a = page('story', [4, 5]), b = page('verified', [6]);
  const scenes = [], incomplete = [];
  const job = { ...input([a]), onScene: (...args) => scenes.push(args), onIncomplete: id => incomplete.push(id) };
  const { deps } = fixture();
  const rank = { ...deps, compare: queries => queries.map(() => near) };
  await visualMatches(job, { ...rank, readThumbnail: (p, s) => p.id === 3 ? null : deps.readThumbnail(p, s) });
  await visualMatches(job, { ...rank, downloadWebImage: (url, s) => url === image(5).url ? null : deps.downloadWebImage(url, s) });
  await visualMatches(job, { ...rank, readThumbnail: () => null });
  assert.deepEqual(incomplete, [a.url, a.url, a.url]);
  let active = true;
  await visualMatches({ ...job, active: () => active }, { ...rank, compare() { active = false; return [near, near]; } });
  assert.deepEqual(scenes, []);
  const hits = await visualMatches({ ...job, pages: [a, b], onScene() { throw Error('consumer'); } },
    { ...rank, compare: () => [near, [], [[.99, true, 3]]] });
  assert.deepEqual(hits, new Map([[b.url, [3]]]));
  assert.deepEqual(incomplete, [a.url, a.url, a.url]);
});

test('reports one verified ID for a single illustration or repeated copies of it', async () => {
  const a = page('a', [1]), b = page('b', [1, 1]), c = page('c', [2]);
  const { deps, downloads } = fixture();
  assert.deepEqual(await visualMatches(input([a, b, c], 1), deps), new Map([[a.url, [1]], [b.url, [1]]]));
  assert.deepEqual(downloads, [image(1).url, image(2).url]);
});

test('does no work without potential matches and treats comparison failure as missing evidence', async () => {
  const job = input([page('a', [1, 2])]);
  const { deps, downloads } = fixture();
  for (const change of [{ active: () => false }, { photos: [] }, { pages: [page('a', [])] },
    { pages: [] }, { sectionId: 12 }]) {
    assert.deepEqual(await visualMatches({ ...job, ...change }, deps), new Map());
  }
  assert.deepEqual(downloads, []);
  assert.deepEqual(await visualMatches(job, { ...deps, compare() { throw Error('unavailable'); } }), new Map());
});

test('a stalled asset cannot suppress the other images, and the batch deadline cancels pending I/O', {
  timeout: 3000,
}, async () => {
  const a = page('a', [1, 2, 3]);
  const job = input([a]);
  const { deps } = fixture();
  let slow, pending;
  const hits = await visualMatches(job, {
    ...deps, imageTimeoutMs: 30,
    downloadWebImage(url, signal) {
      if (url !== image(3).url) return deps.downloadWebImage(url, signal);
      slow = signal;
      return new Promise(() => {});
    },
  });
  assert.ok(slow.aborted);
  assert.deepEqual(hits, new Map([[a.url, [1, 2]]]));
  assert.deepEqual(await visualMatches(job, {
    ...deps, timeoutMs: 50,
    downloadWebImage(url, signal) { pending = signal; return new Promise(() => {}); },
  }), new Map());
  assert.ok(pending.aborted);
});

test('losing leadership cancels in-flight work and prevents subsequent reads', { timeout: 3000 }, async () => {
  const { deps, reads } = fixture();
  let active = true;
  const signals = [];
  const job = input([page('a', range(6))]);
  const hits = await visualMatches({ ...job, active: () => active }, {
    ...deps,
    downloadWebImage(url, signal) {
      signals.push(signal);
      setImmediate(() => { active = false; });
      return new Promise(() => {});
    },
  });
  assert.deepEqual(hits, new Map());
  assert.equal(signals.length, 3);
  assert.ok(signals.every(s => s.aborted));
  assert.deepEqual(reads, []);
});

test('discards completed rankings if the job stopped during comparison', async () => {
  const { deps } = fixture();
  let active = true;
  const hits = await visualMatches({ ...input([page('a', [1, 2])]), active: () => active }, {
    ...deps,
    compare(queries, gallery, signal) {
      active = false;
      return deps.compare(queries, gallery, signal);
    },
  });
  assert.equal(active, false);
  assert.deepEqual(hits, new Map());
});

function hasOpenCV() {
  try {
    execFileSync(process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3',
      ['-c', 'import cv2, numpy'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

const requiresOpenCV = { skip: !hasOpenCV() && 'requires opencv-python-headless' };

test('real montage matching yields one scene from horizontal and vertical pairs without attributing either as a photo',
  requiresOpenCV, async () => {
    let seed = 42;
    const size = 248;
    const gallery = await Promise.all(range(4).map(() => {
      const pixels = Buffer.alloc(size * size);
      for (let i = 0; i < pixels.length; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        pixels[i] = 32 + (seed >>> 24) % 192;
      }
      return sharp(pixels, { raw: { width: size, height: size, channels: 1 } }).png().toBuffer();
    }));
    const spreads = await Promise.all([true, false].map((wide, n) =>
      sharp({ create: { width: wide ? 504 : size, height: wide ? size : 504, channels: 3, background: 'white' } })
        .composite([{ input: gallery[n * 2], left: 0, top: 0 },
          { input: gallery[n * 2 + 1], left: wide ? 256 : 0, top: wide ? 0 : 256 }]).png().toBuffer()));
    const story = page('montages', [1, 2]), sets = [], positions = [], missed = [];
    const hits = await visualMatches({
      ...input([story], 4), onSimilarSet: (...args) => sets.push(args),
      onIllustrations: (id, slots) => positions.push(slots), onIncomplete: id => missed.push(id),
    }, { readThumbnail: photo => gallery[photo.id - 1], download: url => spreads[url === image(1).url ? 0 : 1] });
    assert.deepEqual(missed, []);
    assert.deepEqual(sets, [[story.url, [1, 2, 3]]]);
    assert.deepEqual(positions, [[0, 1]]);
    assert.deepEqual(hits, new Map());
  });

test('real downloader and local matcher accept recompressed crops, reject a changed subject and tied frames', requiresOpenCV, async t => {
  const originals = [];
  for (const seed of range(4)) {
    const marks = range(155).map(i => '<circle cx="' + (i * 353 + seed * i * i * 17) % 500 +
      '" cy="' + (i * 197 + seed * i * i * 9) % 360 + '" r="' + (3 + i % 13) +
      '" fill="hsl(' + (i * 49 % 360) + ',60%,' + (i % 70 + 15) + '%)"/>');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="360">' +
      '<rect width="500" height="360" fill="white"/>' + marks.join('') + '</svg>';
    originals.push(await sharp(Buffer.from(svg)).png().toBuffer());
  }
  const crop = bytes => sharp(bytes).extract({ top: 32, left: 90, width: 330, height: 280 })
    .resize(300).jpeg({ quality: 65 }).toBuffer();
  const changed = await sharp(originals[3]).composite([{ input: await solid(0, 42, 42) }]).jpeg().toBuffer();
  const images = [await crop(originals[1]), originals[2], await crop(originals[0]), changed];
  const requests = [], lookups = [];
  t.mock.method(require('node:dns').promises, 'lookup', async host => {
    lookups.push(host);
    return [{ address: host === 'private.example.org' ? '127.0.0.1' : '93.184.216.34', family: 4 }];
  });
  t.mock.method(require('node:https'), 'request', (url, options, done) => {
    requests.push(url.href);
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.end = () => {
      if (url.pathname === '/redirect.jpg') return done(Object.assign(Readable.from([]), {
        statusCode: 302, headers: { location: 'https://private.example.org/hidden.jpg' },
      }));
      done(Object.assign(Readable.from([images[parseInt(url.pathname.slice(1)) - 1]]), {
        statusCode: 200, headers: { 'content-type': url.pathname === '/2.jpg' ? 'image/png' : 'image/jpeg' },
      }));
    };
    return request;
  });
  const article = page('a', [...range(4), 'redirect']);
  const hits = await visualMatches(input([article], 5), {
    readThumbnail: photo => originals[photo.id === 5 ? 2 : photo.id - 1],
  });
  assert.ok(lookups.includes('private.example.org'));
  assert.deepEqual(requests.sort(), article.blocks.map(b => b.url));
  assert.deepEqual(hits, new Map([[article.url, [2, 1]]]));
});

test('filters archival and decorative images before downloading, keeping the adjacent group photo', async () => {
  const { deps, downloads } = fixture();
  const group = { ...image('1-silicon'), alt: '与会代表现场合影' };
  const article = { url: site + 'meeting', title: '往年资料整理工作会', blocks: [
    { ...image(2), alt: '资料照片' }, { ...image(3), caption: '往年资料' },
    { ...image(4), text: 'file-photo' }, image(5), { type: 'caption', text: 'Stock_photo' },
    image('file-photo'), image('stock_photo'), image(encodeURIComponent('资料照片')),
    image('icon'), image('placeholder'), image('spacer'), image('pixel'),
    { ...image(7), alt: '占位图' }, { ...image(8), caption: 'placeholder' },
    image(6), { type: 'caption', text: '装饰图' }, group, { type: 'caption', text: '会议合影' },
  ] };
  await visualMatches(input([article]), deps);
  assert.deepEqual(downloads, [group.url]);
});
