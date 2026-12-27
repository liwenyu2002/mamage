const { createHash } = require('node:crypto');
const sharp = require('sharp');
const { createMatcher, compare, best: bestMatch, SKIP_ILLUSTRATION } = require('./activity_article_photos');
const { downloadWebImage } = require('./activity_web_source');
const { readThumbnail } = require('./read_thumbnail');
const { articlesFor, matchedIllustrations } = require('./activity_web_illustrations');

const MAX_VISUAL_IMAGES = 16;
const SCENE_MIN_SCORE = .76;
const SINGLE_MIN_SCORE = .78;
const SET_MIN_SCORE = .90;
const SCENE_MAX_GAP = .055;
const MAX_GROUP_BYTES = 12 * 1024 * 1024;
const GROUP_TIMEOUT = 5000;
const READ_TIMEOUT = 8000;
const BATCH_TIMEOUT = 45000;

async function illustrationBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error('INVALID_IMAGE');
  const { format, width, height, pages } = await sharp(bytes, { limitInputPixels: 24000000 }).metadata();
  const short = Math.min(width, height), long = Math.max(width, height);
  if (!['jpeg', 'png', 'webp', 'heif', 'gif'].includes(format) || !short || !long) throw Error('INVALID_IMAGE');
  // Animated dividers, spacers and long banners are common in WeChat posts.
  // These bytes arrived successfully. Retrying them cannot recover a photo.
  if (pages > 1 || short < 160 || long < 240 || long > short * 3.5) return SKIP_ILLUSTRATION;
  return bytes;
}

// A transport may still be waiting for DNS or response headers when cancelled.
async function interruptible(signal, run) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([run(signal), stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

// Singles have no runner-up. The strongest pair leads the first pass.
function byStrength(a, b) {
  return b.second - a.second || b.first - a.first;
}

// Only the short-lived web matcher collects hints. Hash just the ranked
// thumbnails while their batch is available, without retaining gallery data.
function sceneHints(album, allowSets) {
  const excludedUrls = new Set(), hashes = new Map(), blocked = new Set();
  const scenes = new Map(), parts = new Map();
  let keys;
  function record(queries, byImage, gallery, ranked, panels) {
    // All batches use the same query order, including aliases on other pages.
    keys ??= queries.map(q => byImage.get(q.data));
    const batch = new Map(gallery.map(p => [p.id, p.data]));
    function valid(ranking) {
      if (!Array.isArray(ranking)) return false;
      const seen = new Set();
      for (const item of ranking) {
        const [score, reliable, id] = Array.isArray(item) ? item : [];
        if (item?.length !== 3 || !Number.isFinite(score) || score < 0 || score > 1 ||
          typeof reliable !== 'boolean' || !album.has(id) || !batch.has(id) || seen.has(id)) return false;
        seen.add(id);
        if (album.size > 1 && score >= SCENE_MIN_SCORE && !hashes.has(id)) {
          hashes.set(id, createHash('sha256').update(batch.get(id)).digest('hex'));
        }
      }
      return true;
    }
    for (let key = 0; key < byImage.size; key++) {
      if (!Array.isArray(ranked) || ranked.length !== byImage.size || !valid(ranked[key])) blocked.add(key);
      if (!allowSets) continue;
      // Merge the same crop across every gallery shard before resolving ties.
      // A missing or inconsistent split disables only this optional evidence.
      const cells = Array.isArray(panels) && panels.length === byImage.size && panels[key];
      const prev = parts.get(key);
      if (!Array.isArray(cells) || ![2, 3].includes(cells.length) ||
        (prev !== undefined && prev?.length !== cells.length) || !cells.every(valid)) {
        parts.set(key, null);
      } else {
        parts.set(key, cells.map((cell, i) => (prev?.[i] || []).concat(cell)));
      }
    }
  }
  function panelPair(key, url) {
    const distinct = new Map();
    for (const cell of parts.get(key) || []) {
      const id = bestMatch(cell);
      if (!id || cell[0][0] < SET_MIN_SCORE || !hashes.has(id)) continue;
      const section = album.get(id).sectionId;
      if (!distinct.has(section)) distinct.set(section, new Map());
      const group = distinct.get(section);
      group.set(hashes.get(id), { first: cell[0][0], ids: [id], url });
      // A montage alone can never supply all three independent votes.
      if (group.size === 2) return [...group.values()];
    }
    return [];
  }
  function select(candidates, rows, originals) {
    if (!keys) return;
    const owners = new Map();
    for (const [i, row] of rows.entries()) {
      row.indexes.forEach((n, j) => {
        const key = keys[n];
        if ((owners.has(key) && owners.get(key) !== i) ||
          excludedUrls.has(row.urls[j])) blocked.add(key);
        owners.set(key, i);
      });
    }
    for (const { id, indexes, state, urls } of rows) {
      if (state !== 'ready') continue;
      const singles = [], frames = [], seen = new Set();
      let best;
      for (const [j, n] of indexes.entries()) {
        const key = keys[n];
        if (blocked.has(key) || seen.has(key)) continue;
        seen.add(key);
        const [first, next] = candidates[n];
        const url = urls[j];
        if (!first || first[0] < SCENE_MIN_SCORE) {
          // Crops are scene evidence only. Never pass a montage to face
          // verification on behalf of a crop or report a whole-image match.
          if (parts.get(key)) frames.push(...panelPair(key, url));
          continue;
        }
        // Check the raw runner-up before skipping byte-identical copies for pairs.
        if (!next || first[0] - next[0] > SCENE_MAX_GAP + Number.EPSILON) {
          if (!first[1] && first[0] >= SINGLE_MIN_SCORE) {
            const single = { first: first[0], second: 0, ids: [first[2]], url };
            singles.push(single);
            frames.push(single);
          }
          continue;
        }
        const second = candidates[n].find(p => hashes.get(p[2]) !== hashes.get(first[2]));
        if (!second || second[0] < SCENE_MIN_SCORE ||
          first[0] - second[0] > SCENE_MAX_GAP + Number.EPSILON ||
          album.get(first[2]).sectionId !== album.get(second[2]).sectionId) continue;
        const pair = { first: first[0], second: second[0], ids: [first[2], second[2]], url };
        if (!best || byStrength(pair, best) < 0) best = pair;
      }
      // Three independently aligned frames can survive stylisation
      // that changes local pixels (including faces). Never report them as
      // exact copies. Do not spend a face check when these suffice.
      const sections = new Map();
      if (allowSets) for (const single of frames) {
        const [photo] = single.ids;
        if (single.first < SET_MIN_SCORE || !hashes.has(photo)) continue;
        const section = album.get(photo).sectionId;
        if (!sections.has(section)) sections.set(section, new Map());
        const distinct = sections.get(section);
        distinct.set(hashes.get(photo), single);
        if (distinct.size === 3) {
          const items = [...distinct.values()];
          best = { ids: items.map(item => item.ids[0]), urls: items.map(item => item.url) };
          break;
        }
      }
      if (!best && originals) {
        const available = singles.filter(s => originals.has(s.url)).sort(byStrength);
        if (available.length) best = { ...available[0], available };
      }
      if (best) scenes.set(id, best);
    }
  }
  return { excludedUrls, record, select, scenes };
}

async function visualMatches({ scope, projectId, sectionId, photos, pages, active = () => true, onIncomplete, onScene,
  verifyGroup, preferredGroup, chooseGroup, groupOffset = 0, onGroupDeferred, onSimilarSet, reducedGallery,
  imageBudget = MAX_VISUAL_IMAGES, onImageSlots, illustrationRound, onIllustrations }, deps = {}) {
  const hits = new Map();
  onImageSlots?.(0);
  const controller = new AbortController();
  const { signal } = controller;
  function check() {
    if (signal.aborted) return false;
    try { if (active()) return true; }
    catch { /* Stop if leadership cannot be checked. */ }
    controller.abort();
    return false;
  }
  if (!check() || (sectionId !== null && !Number.isSafeInteger(sectionId))) return hits;
  const album = new Map();
  for (const photo of photos.slice(0, 256)) {
    if (!photo?.thumbUrl || !Number.isSafeInteger(photo.id) || photo.id <= 0 ||
      (sectionId !== null && sectionId !== photo.sectionId)) continue;
    album.set(photo.id, { id: photo.id, thumbUrl: photo.thumbUrl, sectionId: photo.sectionId,
      projectId, photoVersion: photo.photoVersion });
  }
  if (!album.size) return hits;
  const budget = Math.min(MAX_VISUAL_IMAGES, Math.max(0, Math.floor(imageBudget) || 0));
  const canVerify = typeof verifyGroup === 'function';
  const hints = (typeof onScene === 'function' || onSimilarSet) && (album.size >= 2 || canVerify)
    ? sceneHints(album, typeof onSimilarSet === 'function') : null;
  const articles = articlesFor(pages, sectionId, budget, hints?.excludedUrls, illustrationRound);
  onImageSlots?.(articles.reduce((count, article) => count + article.archive.blocks.length, 0));
  if (!articles.length) return hits;

  let originals = hints && canVerify ? new Map() : null;
  let remaining = MAX_GROUP_BYTES;
  const download = deps.downloadWebImage || deps.download || downloadWebImage;
  const read = deps.readThumbnail || readThumbnail;
  const rank = deps.compare || compare;
  const monitor = setInterval(check, 200);
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    controller.abort();
  }, deps.timeoutMs ?? BATCH_TIMEOUT);
  function run(fn, timeoutMs) {
    if (!check()) throw signal.reason;
    const limit = timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal;
    return interruptible(limit, fn);
  }
  try {
    // One short-lived matcher shares all reads and the runner-up margin across
    // gallery batches. Never use the reader's persistent article image store.
    const compared = new Set();
    const match = createMatcher({
      reducedGallery,
      includeImageMatches: Boolean(onIllustrations),
      async download(url) {
        const raw = await run(s => download(url, s), deps.imageTimeoutMs ?? READ_TIMEOUT);
        const bytes = await illustrationBytes(raw);
        if (bytes === SKIP_ILLUSTRATION || !originals || signal.aborted || hints.excludedUrls.has(url)) return bytes;
        // Only byte-identical originals are interchangeable for face verification.
        for (const cached of originals.values()) {
          if (cached.length === bytes.length && cached.equals(bytes)) {
            originals.set(url, cached);
            return bytes;
          }
        }
        // A Buffer slice can keep a larger allocation alive.
        if (bytes.buffer.byteLength <= remaining) {
          originals.set(url, bytes);
          remaining -= bytes.buffer.byteLength;
        }
        return bytes;
      },
      readThumbnail: photo => run(s => read(photo, s), READ_TIMEOUT),
      onCandidates: hints && ((candidates, rows) => hints.select(candidates, rows, originals)),
      async compare(queries, gallery) {
        // Different CDN paths can decode to the very same reduced image.
        const unique = [...new Map(queries.map(q => [q.data, q])).values()];
        for (const { id } of gallery) compared.add(id);
        const panelCandidates = Boolean(hints && typeof onSimilarSet === 'function' && album.size >= 3);
        const result = await run(s => rank(unique, gallery, s, { sceneCandidates: Boolean(hints), panelCandidates }));
        const ranked = Array.isArray(result) ? result : result.matches;
        const byImage = new Map(unique.map((q, i) => [q.data, i]));
        hints?.record(queries, byImage, gallery, ranked, panelCandidates && result.panels);
        return queries.map(q => ranked[byImage.get(q.data)]);
      },
    });
    const { matches } = await run(() => match({ scope, projectId, articles, photos: [...album.values()] }));
    if (!check()) return hits;
    const checkable = [];
    for (const { id, state, photoIds } of matches) {
      if (state === 'partial' || state === 'unavailable') onIncomplete?.(id);
      const ids = photoIds.filter(photoId => compared.has(photoId));
      // The caller decides how much weight a single verified photo can carry.
      if (ids.length) hits.set(id, ids);
      const scene = hints?.scenes.get(id);
      if (state === 'ready' && !photoIds.length && scene && originals?.has(scene.url)) checkable.push(scene);
    }
    // Rotate across eligible reports on repeated searches. A single image
    // must not depend on every higher-scoring page eventually disappearing.
    const offset = Number.isSafeInteger(groupOffset) && groupOffset > 0 ? groupOffset : 0;
    const priority = hints?.scenes.get(preferredGroup);
    const selected = checkable.includes(priority) ? priority :
      (checkable.length ? checkable.sort(byStrength)[offset % checkable.length] : null);
    if (chooseGroup && selected?.available?.length > 1) {
      const ids = [...new Set(selected.available.map(s => s.ids[0]))];
      if (ids.length > 1) {
        try {
          const choice = await run(s => chooseGroup(ids, s), GROUP_TIMEOUT);
          const chosen = selected.available.find(s => s.ids[0] === choice);
          if (chosen) Object.assign(selected, chosen);
        } catch { /* The default still needs full gallery and permission checks. */ }
        if (!check()) return hits;
      }
    }
    // Keep only the winning original, even while earlier scene callbacks run.
    const image = selected && originals.get(selected.url);
    originals = null;
    if (onIllustrations) for (const { id, imageMatches } of matches) {
      const scene = hints?.scenes.get(id);
      if (!imageMatches && !scene) continue;
      const picks = matchedIllustrations(articles.find(a => a.id === id), imageMatches, scene);
      if (picks.length) onIllustrations(id, picks);
    }
    if (hints) for (const { id, state, photoIds } of matches) {
      const scene = hints.scenes.get(id);
      if (state !== 'ready' || photoIds.length || !scene) continue;
      if (expired) { onIncomplete?.(id); continue; }
      if (!check()) break;
      const { ids } = scene;
      let revision;
      if (scene === selected) {
        try {
          revision = await run(s => verifyGroup([...ids], image, s),
            Math.min(deps.verifyTimeoutMs || GROUP_TIMEOUT, GROUP_TIMEOUT));
        } catch { /* Only pairs retain a geometric hint on failure or timeout. */ }
        if (expired) { onIncomplete?.(id); continue; }
        if (!check()) break;
        if (revision === false) continue;
      }
      try {
        if (scene.urls) onSimilarSet(id, ids);
        else if (typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) onScene(id, ids, revision);
        else {
          if (ids.length === 2) onScene(id, ids);
          const queued = scene !== selected && checkable.includes(scene);
          if (queued || ids.length === 1) onGroupDeferred?.(id, queued);
        }
      } catch { /* Optional admin hints cannot affect verified matches. */ }
    }
  } catch { onIncomplete?.(); }
  finally { originals = null; clearInterval(monitor); clearTimeout(deadline); }
  return hits;
}

module.exports = { MAX_VISUAL_IMAGES, visualMatches };
