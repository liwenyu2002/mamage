const assert = require('node:assert/strict');
const { groupAgreement } = require('../lib/activity_group_faces');

function vector(i, similarity = 1, noise = 256 + i) {
  const values = new Array(512).fill(0);
  values[i] = similarity;
  values[noise] = Math.sqrt(1 - similarity ** 2);
  return values;
}

function group(n) {
  return Array.from({ length: n }, (_, i) => ({
    faceNo: i + 1, status: 'detected', score: 0.94,
    modelName: 'buffalo_l', modelVersion: 'hub-buffalo_l-unverified',
    normalizedEmbedding: vector(i),
    bbox: { left: 0.1 + (i % 4) * 0.18, top: 0.1 + Math.floor(i / 4) * 0.22,
      width: 0.06, height: 0.09, normalized: true, unit: 'ratio' },
  }));
}

function check(a, b, matched, compared, corroborated = false) {
  const expected = { matched, compared, corroborated };
  assert.deepEqual(groupAgreement(a, b), expected);
  assert.deepEqual(groupAgreement(b, a), expected);
}

const original = group(12);
// Crop, change aspect ratio and simulate compression noise in embeddings and detections.
const edited = original.slice(2, 10).map((face, i) => {
  const { left, top, width, height } = face.bbox;
  const jitter = (i % 3 - 1) * 0.002;
  return { ...face, normalizedEmbedding: vector(i + 2, 0.72),
    bbox: { ...face.bbox, left: left * 1.25 - 0.06 + jitter, top: top * 1.35 - 0.08 - jitter,
      width: width * 1.25 + jitter, height: height * 1.35 - jitter } };
}).reverse();
const before = structuredClone(edited);
check(original, edited, 8, 8, true);
assert.deepEqual(edited, before);

const four = group(4);
check(four, group(3), 3, 3);
check(four, group(4), 4, 4, true);
// The same strip of portraits appears behind two different groups of six.
function poster(width, height, step) {
  const portraits = four.map((f, i) => ({ ...f, bbox: { ...f.bbox,
    left: 0.02 + i * step, top: 0.95, width, height } }));
  const people = group(10).slice(4);
  const others = people.map((f, i) => ({ ...f, normalizedEmbedding: vector(i + 50) }));
  check([...portraits, ...people], [...portraits, ...others], 4, 10);
  // A tight crop on one side must not promote a background strip on the other.
  const scale = 0.8 / (3 * step + width);
  const crop = portraits.map((f, i) => ({ ...f, bbox: { ...f.bbox,
    left: 0.1 + i * step * scale, top: 0.4, width: width * scale, height: 0.12 } }));
  check(portraits, crop, 4, 4);
}
poster(0.006, 0.008, 0.009);
poster(0.012, 0.018, 0.18);
poster(0.03, 0.04, 0.04);

// Eight portraits on the same banner, but all twelve people below it changed.
const banner = group(20).slice(12).map((f, i) => ({ ...f, bbox: { ...f.bbox,
  left: 0.12 + i * 0.09, top: 0.03, width: 0.014, height: 0.021 } }));
const visitors = original.map((f, i) => ({ ...f, normalizedEmbedding: vector(i + 50) }));
check([...banner, ...original], [...banner, ...visitors], 8, 20);
// The printed strip itself can outnumber the visitors. The median then
// describes the strip, even though all prominent foreground faces changed.
for (const count of [2, 6, 8]) {
  check([...banner, ...original.slice(0, count)], [...banner, ...visitors.slice(0, count)], 8, 8 + count);
}
// One enlarged, unmatched portrait at the edge should not veto the group.
check([...banner, original[0]], [...banner, visitors[0]], 8, 9, true);
// A crop can remove all the visitors. The full view still exposes the banner.
const croppedRow = banner.map(f => ({ ...f, bbox: { ...f.bbox,
  left: (f.bbox.left - 0.08) * 1.4, top: 0.3, width: 0.0196, height: 0.21 } }));
check([...banner, ...original], croppedRow, 8, 8);
check([...banner, ...original.slice(0, 6)], croppedRow, 8, 8);
// A real back row may have substantially smaller faces than the front rows.
const backRow = banner.map(f => ({ ...f, bbox: { ...f.bbox, width: 0.034, height: 0.051 } }));
check([...backRow, ...original], backRow, 8, 8, true);
check([...backRow, ...original.slice(0, 6)], backRow, 8, 8, true);

// A large poster can clear even the six-match single-photo threshold.
const people = group(6).map((f, i) => ({ ...f, bbox: { ...f.bbox,
  left: 0.15 + i * 0.12, top: 0.57, width: 0.075, height: 0.075 } }));
const others = people.map((f, i) => ({ ...f, normalizedEmbedding: vector(i + 50) }));
for (const count of [4, 6, 8]) {
  const strip = banner.slice(0, count).map(f => ({ ...f, bbox: { ...f.bbox, top: 0.16, width: 0.04, height: 0.04 } }));
  check([...strip, ...people], [...strip, ...others], count, count + 6);
  check([...strip, ...people], strip, count, count, true);
}
// The same backdrop above and below changing visitors must not corroborate an event.
const borders = banner.slice(0, 6).map((f, i) => ({ ...f, bbox: { ...f.bbox, top: i < 3 ? 0.18 : 0.82,
  left: 0.12 + (i % 3) * 0.28, width: 0.06, height: 0.065 } }));
check([...borders, ...people], [...borders, ...others], 6, 12);
// A vertical poster beside a couple, or just one unmatched visitor.
const side = original.slice(6, 10).map((f, i) => ({ ...f, bbox: { ...f.bbox, left: 0.88, top: 0.1 + i * 0.18 } }));
check([...side, ...people.slice(0, 2)], [...side, ...others.slice(0, 2)], 4, 6);
check([...side, people[0]], [...side, others[0]], 4, 5, true);

// Visitors flanking a six-person poster can change on both sides.
const flanked = (offset, left = 0.01) => [...people, ...[left, 0.91].map((x, i) => ({
  ...people[i], bbox: { ...people[i].bbox, left: x }, normalizedEmbedding: vector(offset + i),
}))];
check(flanked(10), flanked(20), 6, 8);
// In one frame the left visitor is less than half a face from the group.
check(flanked(10), flanked(20, 0.06), 6, 8, true);

// A wide single row can have very small faces even in the foreground.
const lineup = group(37).map((f, i) => ({ ...f, bbox: { ...f.bbox,
  left: 0.05 + i * 0.024, top: 0.46, width: 0.012, height: 0.02 } }));
const compressed = lineup.map((f, i) => ({ ...f,
  normalizedEmbedding: i % 2 === 0 || i === 1 ? vector(i, 0.68) : vector(i + 50),
  bbox: { ...f.bbox, left: f.bbox.left * 1.08 - 0.04 + (i % 3 - 1) * 0.001,
    top: 0.42, width: 0.012 * 1.08, height: 0.03 } }));
check(lineup, compressed, 20, 37, true);
// Cropping to the middle twenty leaves a shorter span in the original.
const middle = lineup.slice(8, 28).map((f, i) => ({ ...f, normalizedEmbedding: vector(i + 8, 0.72),
  bbox: { ...f.bbox, left: (f.bbox.left - 0.23) * 2, width: f.bbox.width * 2 } }));
check(lineup, middle, 20, 20, true);

// Four of ten can corroborate across rows, but not all in an isolated first row.
check(original, group(10).map((f, i) => [0, 3, 5, 8].includes(i) ? f : visitors[i]), 4, 10, true);
for (const [size, common, signal] of [[8, 2, false], [10, 4, false], [11, 4, false], [9, 6, true]]) {
  const other = group(size).map((f, i) => i < common ? f : { ...f, normalizedEmbedding: vector(i + 50) });
  check(original, other, common, size, signal);
}

const swapped = group(6);
[swapped[0].bbox, swapped[1].bbox] = [swapped[1].bbox, swapped[0].bbox];
check(group(6), swapped, 4, 6);
const shifted = group(8).map((face, i, all) => ({ ...face, bbox: all[(i + 1) % all.length].bbox }));
check(group(8), shifted, 6, 8);
const row = group(6).map((f, i) => ({ ...f, bbox: { ...f.bbox, top: 0.5, left: i * 0.14 } }));
check(row, row.map((f, i) => ({ ...f, bbox: row[(i + 1) % row.length].bbox })), 5, 6);
const pasted = group(8);
for (const face of pasted.slice(4)) face.bbox.top += 0.25;
check(group(8), pasted, 0, 8);
const moved = group(6);
moved[0].bbox.top += 0.06;
check(group(6), moved, 5, 6, true);

const withFourth = patch => [...four.slice(0, 3), { ...four[3], ...patch }];
const box = four[3].bbox;
for (const patch of [
  { status: 'rejected' }, { status: 'legacy_blocked' }, { status: 'deleted' },
  { score: 0.4 }, { score: NaN }, { score: 2 },
  { bbox: { ...box, left: 0.99 } }, { bbox: { ...box, top: -0.1 } },
  { bbox: { ...box, unit: 'px' } }, { bbox: { ...box, height: 0.0001 } },
  { bbox: { ...box, width: Infinity } }, { bbox: null },
  { normalizedEmbedding: null, embedding: vector(3), status: 'confirmed', personId: 7 },
  { normalizedEmbedding: vector(3).slice(1) }, { normalizedEmbedding: new Array(512) },
  { normalizedEmbedding: vector(3).fill(NaN, 0, 1) }, { normalizedEmbedding: vector(3).fill(0) },
  { normalizedEmbedding: vector(3).fill(2, 3, 4) }, { modelVersion: undefined }, { modelName: '' },
]) check(four, withFourth(patch), 3, 3);

const duplicates = [...four, { ...four[0], score: 0.8, normalizedEmbedding: vector(27),
  bbox: { ...four[0].bbox, left: four[0].bbox.left + 0.004 } },
{ ...four[1], score: 0.8, normalizedEmbedding: vector(1, 0.82), bbox: { ...box, top: 0.7 } }];
check(duplicates, duplicates, 4, 4, true);
check(duplicates, four, 4, 4, true);
// The two copies tie at different positions. Neither can establish a match.
check(four, withFourth({ normalizedEmbedding: vector(0) }), 2, 3);
check(four, [...four, { ...four[0], bbox: { ...box, top: 0.7 } }], 3, 4);
check(four, withFourth({ normalizedEmbedding: vector(3, 0.49) }), 3, 4);
check(four, withFourth({ normalizedEmbedding: vector(3, 0.5) }), 4, 4, true);
// The runner-up matters even below the match threshold, in either direction.
const ambiguous = withFourth({ normalizedEmbedding: vector(3, 0.52) });
ambiguous.push({ ...group(5)[4], normalizedEmbedding: vector(3, 0.48, 300) });
check(four, ambiguous, 3, 4);
// Nearly identical detections in different positions still compete for the margin.
const nearTie = { ...group(5)[4], normalizedEmbedding: vector(3, 0.51) };
for (const score of [0.91, 0.97]) {
  check(four, [...withFourth({ normalizedEmbedding: vector(3, 0.52) }), { ...nearTie, score }], 3, 4);
}

// Only one of two faces competing for the same detection can win.
const competing = group(4);
competing[2].normalizedEmbedding = vector(2, 0.8, 3);
competing[3].normalizedEmbedding = vector(44);
check(four, competing, 3, 4);
const stale = four.map((f, i) => ({ ...f, status: 'confirmed', personId: i + 1 }));
check(stale, stale.map((f, i) => ({ ...f, normalizedEmbedding: vector(i + 50) })), 0, 4);

const legacy = four.map(f => ({ ...f, modelVersion: null }));
check(legacy, legacy, 4, 4, true);
check(four, legacy, 0, 0);
check(four, four.map(f => ({ ...f, modelVersion: 'other' })), 0, 0);
check(four, four.map(f => ({ ...f, modelName: 'other' })), 0, 0);
check(four, withFourth({ modelVersion: 'mixed' }), 0, 0);
for (const invalid of [null, {}, [], [null, {}], new Array(97).fill(four[0])]) check(four, invalid, 0, 0);
const crowd = group(96).map((f, i) => ({ ...f, bbox: { ...f.bbox,
  left: (i % 12) / 12, top: Math.floor(i / 12) / 8 } }));
check(crowd, crowd, 96, 96, true);
