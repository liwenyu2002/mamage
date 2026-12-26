// Compare the visible area of an embedded picture against a gallery thumbnail.
// All work stays local. One integral RGB image (~304 KiB) replaces a collection
// of cropped bitmaps. Coordinates are normalized independently on the two axes.
export const SAMPLE_SIZE = 160;
const STRIDE = SAMPLE_SIZE + 1;
const COARSE = 8;
const FINE = 32;
const MAX_DISTANCE = 0.043;
const MIN_LEAD = 0.025;
const MAX_RIVAL = Math.max(MAX_DISTANCE + MIN_LEAD, MAX_DISTANCE * 1.5);

function cropWindows() {
  const regions = [[0, 0, SAMPLE_SIZE, SAMPLE_SIZE]];
  const add = (dx, dy, x, y) => regions.push([
    dx * x, dy * y, SAMPLE_SIZE - dx * (1 - x), SAMPLE_SIZE - dy * (1 - y),
  ]);
  // Try common framing changes, then refine only the closest area per photo.
  for (let d = 8; d <= 48; d += 8) {
    for (const x of [0, 0.5, 1]) for (const y of [0, 0.5, 1]) add(d, d, x, y);
  }
  for (let d = 8; d <= 96; d += 8) {
    add(d, 0, 0.5, 0);
    add(0, d, 0, 0.5);
  }
  for (const d of [16, 32]) {
    for (const x of [0.25, 0.75]) for (const y of [0.25, 0.75]) {
      add(d, d, x, y);
      add(d, d + 8, x, y);
      add(d + 8, d, x, y);
    }
  }
  return regions;
}

const WINDOWS = cropWindows();

function boxMeans(rgba, size) {
  const side = SAMPLE_SIZE / size;
  const rgb = new Float32Array(size * size * 3);
  for (let y = 0; y < SAMPLE_SIZE; y++) {
    for (let x = 0; x < SAMPLE_SIZE; x++) {
      const i = (Math.floor(y / side) * size + Math.floor(x / side)) * 3;
      const base = (y * SAMPLE_SIZE + x) * 4;
      for (let c = 0; c < 3; c++) rgb[i + c] += rgba[base + c];
    }
  }
  for (let i = 0; i < rgb.length; i++) rgb[i] /= side * side;
  return rgb;
}

function hasDetail(pixels) {
  const luma = new Float32Array(FINE * FINE);
  let edges = 0;
  for (let i = 0; i < luma.length; i++) {
    const k = i * 3;
    luma[i] = pixels[k] * 0.2126 + pixels[k + 1] * 0.7152 + pixels[k + 2] * 0.0722;
    if (i % FINE && Math.abs(luma[i] - luma[i - 1]) >= 18) edges++;
    if (i >= FINE && Math.abs(luma[i] - luma[i - FINE]) >= 18) edges++;
    if (edges >= 45) return true;
  }
  return false;
}

export function documentSample(pixels) {
  const fine = boxMeans(pixels, FINE);
  return hasDetail(fine) ? { fine, coarse: boxMeans(pixels, COARSE) } : null;
}

export function gallerySample(pixels) {
  if (!hasDetail(boxMeans(pixels, FINE))) return null;
  const table = new Uint32Array(STRIDE * STRIDE * 3);
  for (let y = 1, base = 0; y <= SAMPLE_SIZE; y++) {
    let r = 0, g = 0, b = 0;
    for (let x = 1; x <= SAMPLE_SIZE; x++, base += 4) {
      const i = (STRIDE * y + x) * 3;
      r += pixels[base];
      g += pixels[base + 1];
      b += pixels[base + 2];
      table[i] = r + table[i - STRIDE * 3];
      table[i + 1] = g + table[i + 1 - STRIDE * 3];
      table[i + 2] = b + table[i + 2 - STRIDE * 3];
    }
  }
  return table;
}

// Interpolate cumulative sums so that moving a crop by half a pixel doesn't
// snap different rows to different edges.
function point(table, x, y, channel) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const a = (yi * STRIDE + xi) * 3 + channel;
  const b = a + STRIDE * 3;
  const top = x === xi ? table[a] : table[a] + (table[a + 3] - table[a]) * (x - xi);
  if (y === yi) return top;
  const bottom = x === xi ? table[b] : table[b] + (table[b + 3] - table[b]) * (x - xi);
  return top + (bottom - top) * (y - yi);
}

function difference(table, rect, size, target, limit, row) {
  const dx = (rect[2] - rect[0]) / size, dy = (rect[3] - rect[1]) / size;
  const scale = 3 * size * size * 255 * 255;
  const cutoff = limit * limit * scale;
  const area = dx * dy;
  let error = 0, n = 0;
  for (let y = 0; y <= size; y++) {
    const py = rect[1] + dy * y;
    let leftR = 0, leftG = 0, leftB = 0;
    for (let x = 0; x <= size; x++) {
      const px = rect[0] + dx * x;
      const i = x * 3;
      const r = point(table, px, py, 0), g = point(table, px, py, 1), b = point(table, px, py, 2);
      const rc = r - row[i], gc = g - row[i + 1], bc = b - row[i + 2];
      row[i] = r;
      row[i + 1] = g;
      row[i + 2] = b;
      if (x && y) {
        const dr = target[n++] - (rc - leftR) / area;
        const dg = target[n++] - (gc - leftG) / area;
        const db = target[n++] - (bc - leftB) / area;
        error += dr * dr + dg * dg + db * db;
        if (error > cutoff) return limit;
      }
      leftR = rc;
      leftG = gc;
      leftB = bc;
    }
  }
  return Math.sqrt(error / scale);
}

function refine(rect, score, measure, steps, tolerance) {
  for (const step of steps) {
    if (score < tolerance) break;
    for (let edge = 0; edge < 4; edge++) {
      const origin = rect[edge];
      let best = origin;
      for (const trial of [origin - step, origin + step]) {
        if (trial < 0 || trial > SAMPLE_SIZE) continue;
        rect[edge] = trial;
        const next = measure(rect, score);
        if (next < score) { best = trial; score = next; }
      }
      rect[edge] = best;
    }
  }
  return score;
}

export function photoDistance(needle, table) {
  const row = new Float64Array((FINE + 1) * 3);
  const coarse = (region, max) => difference(table, region, COARSE, needle.coarse, max, row);
  const fine = (region, max) => difference(table, region, FINE, needle.fine, max, row);
  let best = null, score = MAX_RIVAL;
  for (const region of WINDOWS) {
    const next = coarse(region, score);
    if (next < score) { best = region; score = next; }
  }
  if (!best) return Infinity;
  const rect = best.slice();
  score = refine(rect, score, coarse, [4, 2, 2, 1, 1, 0.5], 0.003);
  if (score > 0.034) return Infinity;
  score = fine(rect, 0.08);
  if (score >= 0.08) return Infinity;
  return refine(rect, score, fine, [2, 1, 1, 0.5], 0.012);
}

export function clearMatch(best, second) {
  return best <= MAX_DISTANCE && second - best >= MIN_LEAD && second >= best * 1.5;
}
