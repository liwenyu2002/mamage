const { date } = require('./activity_values');
const { fetchPage, publicUrl } = require('./activity_web_source');
const { linkKey } = require('./activity_web_policy');

const excluded = /(?:^|[\s_-])(?:nav\w*|menu\w*|sidebar|breadcrumb|pagination|related\w*|recommend\w*|hidden|invisible|hide|d-none|sr-only)(?:[\s_-]|$)/i;
const hiddenStyle = /(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?![.\d]))/i;
// Only complete calendar days printed in the same item. Do not infer a
// year from the listing page or mix the two separators of a numeric date.
const day = /(?<![\da-z_])\d{4}(?:([./-])\d{1,2}\1\d{1,2}|年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)(?!\d)/gi;

function visibleRows($) {
  const rows = [];
  let budget = 30000;
  function visit(node, depth, row, field) {
    budget--;
    if (depth > 64) { if (row) row.skip = true; return; }
    if (node.type === 'text' && row) {
      if (row.text.length + node.data.length > 2048) { row.skip = true; return; }
      row.text += ' ' + node.data;
      if (field) row[field] += node.data;
      return;
    }
    const { name, attribs: a } = node;
    if (!a || /^(head|script|style|noscript|template|nav|aside|footer|form|svg)$/.test(name)
      || 'hidden' in a || 'inert' in a || /^true$/i.test(a['aria-hidden']) || hiddenStyle.test(a.style)
      || excluded.test([a.id, a.class, a.role].join(' '))) return;

    const anchor = name === 'a' && 'href' in a;
    if (/^(li|article|tr|dd)$/.test(name) || a.role === 'listitem' || (!row && anchor)
      || /(?:^|\s)(?:section-news-item|news-item|list-item)(?:\s|$)/.test(a.class)) {
      row = { text: '', title: '', date: '', label: '' };
      rows.push(row);
      field = '';
    }
    if (anchor) {
      if (row.href != null && row.href !== a.href) row.skip = true;
      row.href = a.href;
      field = 'label';
    } else if (row && field !== 'label') {
      field = a.class?.match(/(?:^|\s)section-news-item-(title|date)(?:\s|$)/)?.[1] || field;
    }
    for (const child of node.children) {
      if (budget <= 0 || rows.length > 512) { if (row) row.skip = true; break; }
      visit(child, depth + 1, row, field);
    }
  }
  for (const body of $('body')) visit(body, 0);
  return rows;
}

// Nuxt fields are indices. Require explicit publication and an exact visible title/day match.
function nuxtLinks($) {
  const links = new Map();
  const raw = $('script#__NUXT_DATA__[type="application/json"]').first().text();
  if (!raw || raw.length > 512 * 1024) return links;
  let data;
  try { data = JSON.parse(raw); } catch { return links; }
  if (!Array.isArray(data) || data.length > 16000) return links;
  const read = i => Number.isInteger(i) && i >= 0 ? data[i] : undefined;
  for (const item of data) {
    if (read(item?.is_show) !== 1) continue;
    const title = read(item.title), stamp = read(item.date), link = read(item.link);
    if (typeof title !== 'string' || title.length > 512 || typeof link !== 'string' || !/^(?:https:\/\/|\/[^/])/.test(link)
      || typeof stamp !== 'string' || !/^\d{4}-\d\d-\d\d(?:T00:00:00\.000Z)?$/.test(stamp)) continue;
    const key = stamp.slice(0, 10) + title.trim();
    links.set(key, links.has(key) && links.get(key) !== link ? null : link);
  }
  return links;
}

function articleUrl(raw, base) {
  if (!raw || raw.length > 2048 || /[?#@\\\s;\x00-\x1f]|^https?:(?!\/\/[^/])|^\/\/\//i.test(raw)) return;
  const url = new URL(raw, base);
  if (url.protocol !== 'https:' || (url.pathname === base.pathname && url.origin === base.origin)) return;
  if (url.hostname === 'mp.weixin.qq.com') {
    if (!/^\/s\/[\w-]+$/.test(url.pathname)) return;
  } else {
    const path = decodeURIComponent(url.pathname);
    if (url.origin !== base.origin || /[?#@\\%;:=\s\x00-\x1f]/.test(path)
      || /\/(?:api|auth|oauth2?|sso|login|sign-?in|logout|admin|private|session|token|search|list|index)(?:[./_-]|$)/i.test(path)
      || !/\/[^/.]+(?:\.(?:s?html?|aspx?|php|jsp))?$/i.test(path)) return;
  }
  return publicUrl(url.href).href;
}

function parseListing($, url) {
  let base, links;
  try { base = publicUrl(url); } catch { return []; }
  const results = new Map();
  for (const row of visibleRows($)) {
    if (row.skip) continue;
    let raw, value;
    if (row.href != null) {
      const dates = row.text.match(day);
      if (dates?.length !== 1 || !row.label.replace(day, '').trim()) continue;
      value = dates[0].match(/\d+/g).map(part => part.padStart(2, '0')).join('-');
      raw = row.href.trim();
    } else if (row.title.trim() && row.date.trim()) {
      value = row.date.trim();
      links ??= nuxtLinks($);
      raw = links.get(value + row.title.trim());
    }
    if (!raw) continue;
    try {
      const publishedAt = date(value), href = articleUrl(raw, base);
      if (href && !results.has(href)) results.set(href, { url: href, publishedAt });
    } catch { continue; }
    if (results.size === 64) break;
  }
  return [...results.values()];
}

// Only operators can enable a directory. Never derive a directory URL from
// an album name or from a link found in a publication.
function listingUrls(list) {
  if (!Array.isArray(list) || list.length > 3) throw Error('INVALID_LISTINGS');
  return [...new Set(list.map(raw => {
    if (typeof raw !== 'string' || raw.length > 512 || !raw.startsWith('https://') ||
        /[?#@\\\s]/.test(raw)) throw Error('INVALID_LISTING');
    return publicUrl(raw).href;
  }))];
}

// Same public page across album jobs. Cache only URL/day, not HTML, and
// bound failed reads too. The original publication must still be fetched.
function createListingReader(fetch = fetchPage, clock = Date.now, logger = console) {
  const cache = new Map();
  async function read(url) {
    const current = cache.get(url);
    if (current?.until > clock()) return current.pending;
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    const entry = { until: clock() + 2 * 3600000 };
    entry.pending = Promise.resolve().then(() => fetch(url))
      .then(page => parseListing(page.$, page.url)).catch(() => {
        entry.until = clock() + 15 * 60000;
        logger.warn('[activity-web] public directory temporarily unavailable');
        return [];
      });
    cache.set(url, entry);
    return entry.pending;
  }
  return async urls => (await Promise.all(listingUrls(urls).map(read))).flat();
}

function listedSources(rows, day, today, round, search = []) {
  const end = Date.parse(day) + 7 * 86400000;
  // Start close to the event. On reverse-chronological sites a new day
  // then appends to the window rather than moving yesterday's lead ahead.
  const unique = new Map();
  for (const { url, publishedAt } of rows) {
    if (publishedAt < day || publishedAt > today || !(Date.parse(publishedAt) <= end)) continue;
    const key = linkKey(url);
    if (key && !unique.has(key)) unique.set(key, { url, title: '', publishedAt });
  }
  const links = [...unique.values()].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  if (!links.length) return [];
  const start = round % links.length;
  const selected = new Set([...links.slice(start), ...links.slice(0, start)].slice(0, 4));
  // Preserve a publisher's date and visual requirements even if the same
  // link appeared in a search result outside this round's directory slots.
  for (const item of search) {
    const overlap = unique.get(linkKey(item.url));
    if (overlap) selected.add(overlap);
  }
  return [...selected];
}

module.exports = { parseListing, listingUrls, createListingReader, listedSources };
