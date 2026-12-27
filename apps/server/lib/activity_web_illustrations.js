const { assetUrl, publicUrl } = require('./activity_web_source');
const { articleBody } = require('./activity_web_policy');
const { excludedLabel, excludedByCaption } = require('./activity_illustration_filter');
const { hash } = require('./wechat_monitor_content');

function illustrations(page) {
  const urls = new Set();
  const base = publicUrl(page.url).href;
  for (const [i, block] of page.blocks.entries()) {
    if (block?.text && !articleBody(block.text)) break;
    if (block?.type !== 'image' || typeof block.url !== 'string' || urls.has(block.url)) continue;
    if (excludedByCaption(block, page.blocks[i + 1])) continue;
    try {
      const url = assetUrl(block.url, base);
      if (!url || excludedLabel(decodeURIComponent(new URL(url).pathname))) continue;
      urls.add(url);
    } catch { /* Skip only this unverified asset. */ }
  }
  return [...urls];
}

// A recheck can have fewer slots and different neighbouring pages. Only pin
// positions within this stored edition, never an old URL or an old verdict.
function sample(length, count, round, previous) {
  const positions = new Set();
  if (Array.isArray(previous) && previous.length <= 6) {
    for (const i of previous) {
      if (Number.isSafeInteger(i) && i >= 0 && i < length && positions.size < count) positions.add(i);
    }
  }
  if (positions.size < count) positions.add(0);
  if (positions.size < count) positions.add(length - 1);
  if (positions.size < count) {
    const inner = length - 2, slots = count - 2;
    // Keep the original evenly spaced first pass. Later visits shift
    // interior picks, skewing one step per sweep so they do not stay in
    // lockstep with the gallery sample or an alternating search query.
    const pass = Number.isSafeInteger(round) && round > 0 ? round : 0;
    const shift = pass - 1 + Math.floor((pass - 1) / Math.ceil(inner / slots));
    for (let i = 1; i <= slots && positions.size < count; i++) {
      positions.add(pass && inner > slots
        ? 1 + (Math.floor((i - 0.5) * inner / slots) + shift) % inner
        : Math.round(i * (length - 1) / (count - 1)));
    }
  }
  return [...positions].sort((a, b) => a - b);
}

function articlesFor(pages, sectionId, budget, excludedUrls, round) {
  const rows = new Map();
  for (const page of pages.slice(0, 4)) {
    if (!Array.isArray(page?.blocks) || rows.has(page.url)) continue;
    try {
      const urls = illustrations(page);
      if (urls.length) rows.set(page.url, { urls, count: 0, partial: page.partial, previous: page.photoRefs?.illustrations });
    } catch { /* An invalid publisher URL cannot supply evidence. */ }
  }
  // A reused illustration can fall outside another page's sample.
  if (excludedUrls && rows.size > 1) {
    const seen = new Set();
    for (const { urls } of rows.values()) for (const url of urls) {
      if (seen.has(url)) excludedUrls.add(url);
      seen.add(url);
    }
  }
  // Share the same budget fairly. A long article can use spare slots to
  // establish a repeating publisher stamp across eight or more illustrations.
  let remaining = budget;
  for (let i = 0; i < budget && remaining; i++) {
    for (const row of rows.values()) {
      if (remaining && i < row.urls.length) { row.count++; remaining--; }
    }
  }
  return Array.from(rows).filter(([, row]) => row.count > 0).map(([id, { urls, count, partial, previous }]) => {
    const blocks = sample(urls.length, count, round, previous).map(index => {
      // Partial text excludes the scene without making exact photo reads incomplete.
      if (partial) excludedUrls?.add(urls[index]);
      return { type: 'image', url: urls[index], index };
    });
    return { id, sectionId, archive: { blocks } };
  });
}

function matchedIllustrations(article, imageMatches, scene) {
  const positions = new Map();
  for (const { url, index } of article.archive.blocks) {
    const id = imageMatches?.[hash(url)];
    if (id && !positions.has(id)) positions.set(id, index);
    if (!imageMatches && scene?.urls?.includes(url)) positions.set(url, index);
    if (!imageMatches && scene?.url === url) return [index];
  }
  return [...positions.values()].slice(0, 6);
}

module.exports = { articlesFor, matchedIllustrations };
