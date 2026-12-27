const { sameEmbeddingSpace } = require('./face_matching');
const { cosine } = require('./face_feedback');
const { isUsableFaceResult } = require('./face_result_policy');

const MAX_FACES = 96;
const MIN_SIMILARITY = 0.50;
const MARGIN = 0.06;

function validLabel(value) {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0;
}

function usable(face) {
  if (!isUsableFaceResult(face) || !Number.isFinite(face.score) || face.score < 0.65 || face.score > 1
    || !validLabel(face.modelName) || !(face.modelVersion === null || validLabel(face.modelVersion))) return false;
  const box = face.bbox;
  if (box?.unit !== 'ratio' || box.normalized === false) return false;
  const { left, top, width, height } = box;
  if (![left, top, width, height].every(Number.isFinite) || left < 0 || top < 0
    || width < 0.005 || height < 0.005 || left + width > 1 + 1e-9 || top + height > 1 + 1e-9) return false;
  const v = face.normalizedEmbedding;
  if (!Array.isArray(v) || v.length !== 512) return false;
  for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) return false;
  return Math.abs(cosine(v, v) - 1) <= 0.001;
}

function overlaps(a, b) {
  const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return w > 0 && h > 0 && w * h >= 0.65 * Math.min(a.width * a.height, b.width * b.height);
}

function distinct(faces) {
  const kept = [], suppressed = [];
  for (const face of faces.sort((a, b) => b.score - a.score)) {
    const duplicate = kept.some(other => overlaps(face.bbox, other.bbox)
      || cosine(face.normalizedEmbedding, other.normalizedEmbedding) >= MIN_SIMILARITY);
    (duplicate ? suppressed : kept).push(face);
  }
  return { kept, suppressed };
}

function consider(rank, index, score) {
  if (score > rank.best) {
    rank.second = rank.best;
    rank.best = score;
    rank.index = index;
  } else if (score > rank.second) rank.second = score;
}

// A suppressed copy cannot vote, but can still make a proposed match ambiguous.
function clearsMargin(face, best, suppressed) {
  return !suppressed.some(other => best - cosine(face.normalizedEmbedding, other.normalizedEmbedding) < MARGIN);
}

function mutualPairs({ kept: query, suppressed: queryCopies }, { kept: gallery, suppressed: galleryCopies }) {
  const rank = () => ({ index: -1, best: -1, second: -1 });
  const forward = query.map(rank), reverse = gallery.map(rank);
  const pairs = [];
  for (let i = 0; i < query.length; i++) {
    for (let j = 0; j < gallery.length; j++) {
      const score = cosine(query[i].normalizedEmbedding, gallery[j].normalizedEmbedding);
      consider(forward[i], j, score);
      consider(reverse[j], i, score);
    }
  }
  for (const [i, { index: j, best, second }] of forward.entries()) {
    if (best >= MIN_SIMILARITY && best - second >= MARGIN
      && reverse[j].index === i && best - reverse[j].second >= MARGIN
      && clearsMargin(query[i], best, galleryCopies) && clearsMargin(gallery[j], best, queryCopies)) {
      pairs.push([query[i].bbox, gallery[j].bbox]);
    }
  }
  // A tie or duplicate detection can hide a correspondence. Only call a
  // conflict when there was no plausible candidate even before the margins.
  const disjoint = !queryCopies.length && !galleryCopies.length && forward.every(r => r.best < MIN_SIMILARITY);
  return { pairs, disjoint };
}

function median(values, geometric = false) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  if (values.length % 2) return values[mid];
  // For ratios the median must invert when query and gallery are exchanged.
  return geometric ? Math.sqrt(values[mid - 1] * values[mid]) : (values[mid - 1] + values[mid]) / 2;
}

// Cropping changes the two ratio scales independently. Use box sizes to estimate
// zoom even for a single row of faces, then check centers in units of face size.
function axisInliers(pairs, start, size) {
  const scale = median(pairs.map(([a, b]) => b[size] / a[size]), true);
  const offsets = pairs.map(([a, b]) => b[start] + b[size] / 2 - scale * (a[start] + a[size] / 2));
  const shift = median(offsets.slice());
  return pairs.map(([a, b], i) => {
    const expected = scale * a[size], actual = b[size];
    const smaller = Math.min(expected, actual);
    return Math.max(expected, actual) <= 1.5 * smaller && Math.abs(offsets[i] - shift) <= 0.4 * smaller;
  });
}

// A cyclic shift in a regularly spaced row can fit almost every center, but
// a positive crop scale cannot reverse the order of two separated boxes.
function reversesOrder(pairs) {
  return pairs.some(([a, b]) => pairs.some(([c, d]) =>
    (a.left + a.width <= c.left && d.left + d.width <= b.left)
    || (a.top + a.height <= c.top && d.top + d.height <= b.top)));
}

function bounds(boxes) {
  let left = 1, top = 1, right = 0, bottom = 0;
  for (const box of boxes) {
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.left + box.width);
    bottom = Math.max(bottom, box.top + box.height);
  }
  return { left, top, right, bottom };
}

// Check each side of a crop. A small cluster or a few tiny portraits on a
// backdrop are weak evidence. A long row of many people can have tiny faces.
function foreground(boxes, kept) {
  const { left, top, right, bottom } = bounds(boxes);
  if (Math.max(right - left, bottom - top) < 0.25) return false;
  const areas = boxes.map(b => b.width * b.height);
  const matchedArea = median(areas);
  if (boxes.length < 8 && matchedArea < 0.001) return false;
  if (boxes.length === kept.length) return true;
  // Compare within each image so crop scales cancel. Allow a back row
  // half the typical face size in each dimension, even in a large crowd.
  const all = kept.map(({ bbox }) => bbox.width * bbox.height);
  if (median(all) > 4 * matchedArea) return false;
  // Printed portraits can be a majority by count. If several larger
  // foreground faces outweigh the entire strip, require a match there too.
  const prominent = all.filter(area => area > 4 * matchedArea);
  return prominent.length < 2 || areas.some(area => area > 4 * matchedArea)
    || prominent.reduce((a, b) => a + b) <= areas.reduce((a, b) => a + b);
}

function clearGap(boxes, others) {
  const { left, top, right, bottom } = bounds(boxes);
  return others.every(b => b.left + 1.5 * b.width <= left || b.left - 0.5 * b.width >= right
    || b.top + 1.5 * b.height <= top || b.top - 0.5 * b.height >= bottom);
}

// Shared printed faces may form a strip on one side or surround a changing
// group. Require a clear gap (half a face) on both photographs.
function isolated(boxes, kept) {
  if (kept.length - boxes.length < 2) return false;
  const matched = new Set(boxes);
  const others = kept.map(f => f.bbox).filter(b => !matched.has(b));
  return clearGap(boxes, others) || clearGap(others, boxes);
}

function groupEvidence(queryFaces, galleryFaces) {
  const empty = { matched: 0, compared: 0, corroborated: false, disjoint: false };
  if (![queryFaces, galleryFaces].every(faces => Array.isArray(faces) && faces.length && faces.length <= MAX_FACES)) return empty;
  const a = queryFaces.filter(usable), b = galleryFaces.filter(usable);
  // A single parseFaces result belongs to one space, including an explicit null legacy version.
  if (!a.length || !b.length || !a.every(face => sameEmbeddingSpace(face, a[0]))
    || !b.every(face => sameEmbeddingSpace(face, a[0]))) return empty;
  const query = distinct(a), gallery = distinct(b);
  const compared = Math.min(query.kept.length, gallery.kept.length);
  const { pairs, disjoint } = mutualPairs(query, gallery);
  if (!pairs.length) return { ...empty, compared, disjoint };
  const x = axisInliers(pairs, 'left', 'width'), y = axisInliers(pairs, 'top', 'height');
  const inliers = pairs.filter((_, i) => x[i] && y[i]);
  const matched = inliers.length;
  const queryBoxes = inliers.map(([a]) => a), galleryBoxes = inliers.map(([, b]) => b);
  // Missing faces are common after a crop. Confident matches in conflicting positions are stronger counterevidence.
  const corroborated = matched >= 4 && matched >= 0.4 * compared && matched >= 0.8 * pairs.length
    && (matched === pairs.length || !reversesOrder(pairs))
    && foreground(queryBoxes, query.kept) && foreground(galleryBoxes, gallery.kept)
    && !(isolated(queryBoxes, query.kept) && isolated(galleryBoxes, gallery.kept));
  return { matched, compared, corroborated, disjoint };
}

function groupAgreement(queryFaces, galleryFaces) {
  const { matched, compared, corroborated } = groupEvidence(queryFaces, galleryFaces);
  return { matched, compared, corroborated };
}

module.exports = { groupAgreement, groupEvidence };
