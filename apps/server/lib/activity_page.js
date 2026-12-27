// Recognition only. Keep the source DOM intact for the caller's other passes.
const compact = text => text.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '');

function sameTitle(a, b) {
  // Compare the entire confirmed title. Never strip both titles to a common prefix.
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (short.length < 2 || !long.startsWith(short)) return false;
  const suffix = long.slice(short.length).match(/^[-_|—–]{1,3}([^-_|—–].{0,39})$/u)?.[1];
  return !!suffix && !/^(?:\d|第.{1,6}[期届部章节场]|[上中下][篇部]|part\d)/.test(suffix);
}

const skipTag = /^(?:nav|aside|footer|noscript|template|style|iframe|object|embed|canvas|video|audio|link|select|textarea)$/;
const ad = /\b(?:ads?|adsbygoogle|adsense|advert(?:isement|ising)?|adbox|adslot|sponsor(?:ed)?|promo)\b/;
const furniture = /\b(?:toolbar|sidebar|breadcrumbs?|menu|nav(?:igation|bar)?|pagination|pager|footer|masthead|site-(?:header|title|logo)|cookie|newsletter|qrcode)\b/;
const noise = /\b(?:recommend(?:ed|ations?)?|related|suggestions?|more-news|read-more|comments?|disqus|copyright|disclaimer|share|sharing|social)\b/;
const metadata = /\b(?:byline|(?:post|entry|article|news)-(?:meta|info|author|date|source|time))\b/;
const cmsBody = /\b(?:(?:article|post|entry|story|news|detail|page|rich-media)-?(?:body|content|text)|content-body|artibody|trs-editor|vsb-content\d*|js-content|mp-editor|wp-block-post-content|zoom)\b/;
const heading = /\b(?:(?:article|post|entry|news|story)-?title|headline|activity-name)\b/;
const container = /^(?:article|main|body|section|div|td|center)$/;
const label = /^(?:版权(?:声明|所有)|本文版权|免责声明|责任编辑:|编辑:|分享(?:到|至)|广告$|相关(?:阅读|推荐|新闻)|推荐阅读|上一篇:|下一篇:|©|copyright|allrightsreserved|related(?:articles|stories)|readnext)/;
const placeholder = /^(?:正在加载|加载中|暂无内容|loading|pleasewait|nocontent)[.,。!…]*$/;
const wallTitle = /^(?:安全验证|人机验证|身份验证|访问验证|请(?:先)?登录|扫码登录|登录|访问限制|拒绝访问|403(?:forbidden)?|401(?:unauthorized)?|429(?:toomanyrequests)?|forbidden|justamoment|attentionrequired|captcha|login|signin|securitycheck)(?:[。.!?,:|_—-]|$)/;
const restrictions = [
  /请.{0,12}(?:完成|进行|通过).{0,8}验证|请输入(?:验证码|密码)|验证后(?:才?可|才能)?(?:访问|继续)|需要身份验证/,
  /访问(?:权限)?受限|访问(?:环境)?异常|当前环境异常|访问被拒绝|(?:访问|操作)(?:过于)?频繁|无权访问|没有权限访问|暂时无法访问|内容已被?删除/,
  /(?:登[录陆](?:账号)?|订阅|付费|开通会员)(?:后|再)(?:方可|才能|才?可)?(?:查看|阅读|访问|继续)|需要登录(?:[。.!,]|$)|会员专享内容/,
  /verify(?:that)?you(?:are|'re)(?:nota?robot|a?human)|areyouarobot|checkingyourbrowser|enablejavascript(?:andcookies|tocontinue)/,
  /access(?:denied|restricted)|(?:no|don(?:['’]?t|ot)have)permissiontoaccess|(?:login|signin|authentication)required|(?:login|signin|subscribe)to(?:read|view|continue|access)|subscribersonly/,
];
const blocked = text => restrictions.some(pattern => pattern.test(text));
const letters = text => text.replace(/[^\p{L}\p{N}]/gu, '').length;
const isHeadline = ({ node, mark, prop }, page) => node.name === 'h1' || heading.test(mark) ||
  /\bheadline\b/i.test(prop) || Boolean(page.metaTitles && /\b(?:arti|detail|content)-?title\b/.test(mark));
const sectionTitle = /^(?:.{1,36}(?:大学|学院|学校|研究院))?(?:新闻|新闻网|新闻中心|通知公告|校园新闻|学院新闻|新闻动态|学校要闻|学院动态|首页|网站首页|官网)?$/;
const genericTitle = /^(?:404|页面不存在|未找到页面|搜索结果|(?:新闻|文章|活动|信息)?列表页?|微信公众平台|home|news|index|notfound)(?:$|[-_|—–:])/;

function discoveryTitle(raw) {
  if (typeof raw !== 'string') return '';
  const title = raw.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  if (title.length > 255 || /[\p{Cc}\p{Cf}<>]/u.test(title)) return '';
  const key = compact(title);
  if (letters(key) < 4 || !/\p{L}/u.test(key) || /^https?:/.test(key) || placeholder.test(key) ||
      wallTitle.test(key) || blocked(key) || sectionTitle.test(key) || genericTitle.test(key)) return '';
  return title;
}

function validDiscoveryText(text, title) {
  const body = compact(text);
  return !emptyText(body, compact(title)) && !blocked(body) && !wallTitle.test(body);
}

function emptyText(text, expected) {
  return !text || placeholder.test(text) ||
    (text.length % expected.length === 0 && text === expected.repeat(text.length / expected.length));
}

function hidden(attr, mark) {
  return attr.hidden != null || attr['aria-hidden']?.trim().toLowerCase() === 'true' ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:!important\s*)?(?:;|$)/i.test(attr.style) ||
    /(?:^|\s)(?:hide|hidden|is-hidden|visually-hidden|sr-only|d-none)(?:\s|$)/.test(mark);
}

function collectArticles(raw, articles) {
  if (!raw || raw.length > 1024 * 1024) return;
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  // Restrict traversal to the document graph, not arbitrary related items.
  const pending = [data];
  for (const value of pending) {
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const entry of value) pending.push(entry);
      continue;
    }
    const types = [value['@type']].flat();
    if (types.some(t => typeof t === 'string' && /^(?:https?:\/\/schema\.org\/|schema:)?(?:Article|NewsArticle|BlogPosting)$/i.test(t))) {
      articles.push(value);
    }
    if (value['@graph']) pending.push(value['@graph']);
    if (value.mainEntity) pending.push(value.mainEntity);
  }
}

// A bounded, iterative walk. Keep references until we know which subtree to copy.
function scan($, page) {
  const items = [{ node: $.root()[0], depth: 0 }];
  for (const item of items) {
    item.children = [];
    if (item.depth >= 128) continue;
    for (const node of item.node.children) {
      if (node.type === 'text') {
        item.children.push({ node });
        continue;
      }
      const { name, attribs: attr } = node;
      if (!attr || skipTag.test(name)) continue;
      if (name === 'script') {
        if (/^\s*application\/ld\+json\s*(?:;|$)/i.test(attr.type)) collectArticles(node.children[0]?.data, page.articles);
        continue;
      }
      if (name === 'title') {
        if (item.node.name === 'head') page.title = node.children[0]?.data || '';
        continue;
      }
      if (name === 'meta') {
        if (/^og:title$/i.test(attr.property || attr.name)) page.og = compact(attr.content || '');
        if (item.node.name === 'head' && /^(?:og:title|ArticleTitle)$/i.test(attr.property || attr.name) && attr.content) {
          page.metaTitles?.push(attr.content);
        }
        continue;
      }
      const mark = [attr.id, attr.class].join(' ').replace(/([a-z])([A-Z])/g, '$1-$2')
        .replace(/_/g, '-').toLowerCase().replace(/\b(?:has|with|no|without)-(?:sidebar|ads|comments)\b/g, '').trim();
      if (hidden(attr, mark) || /^(?:navigation|complementary|contentinfo|banner)$/i.test(attr.role)) continue;
      const figure = item.figure || name === 'figure' || name === 'figcaption' || /\bcaption\b/.test(mark);
      const citation = name === 'a' && /^(?:p|li|blockquote)$/.test(item.node.name);
      if (ad.test(mark) || (!figure && !citation && (furniture.test(mark) || noise.test(mark) || metadata.test(mark)))) continue;
      if (/\b(?:paywall|login-required|captcha|challenge-form|cf-challenge|access-denied)\b/.test(mark) ||
          (name === 'input' && /^password$/i.test(attr.type))) page.blocked = true;
      if (name === 'input') continue;
      const prop = attr.itemprop || attr.property || '';
      const story = name === 'article' || attr.role === 'article' || /\/(?:NewsArticle|Article|BlogPosting)$/i.test(attr.itemtype);
      const child = { node, mark, prop, story, figure, parent: item, depth: item.depth + 1 };
      child.scope = story ? child : item.scope;
      items.push(child);
      item.children.push(child);
    }
  }
  return items;
}

// Sum children once, with a bounded text sample for labels and verification prompts.
// Paragraph evidence decays through wrappers so a wide layout cannot win just by nesting the prose.
function measure(item, page, expected) {
  const { node, mark, prop, story, figure } = item;
  const name = node.name;
  let sample = '', size = 0, linked = 0, links = 0, paragraphs = 0, images = 0, points = 0, tags = 1;
  let hit = false, miss = false, stories = 0, bodyParts = 0, labelled = false;
  for (const child of item.children) {
    if (child.node.type === 'text') {
      const text = compact(child.node.data);
      sample += text.slice(0, 256 - sample.length);
      size += letters(text);
      continue;
    }
    hit ||= child.hit;
    miss ||= child.miss;
    if (child.label && !size && !images) labelled = true;
    if (child.omit) continue;
    sample += child.sample.slice(0, 256 - sample.length);
    size += child.size;
    linked += child.linked;
    links += child.links;
    paragraphs += child.paragraphs;
    images += child.images;
    points += child.points;
    tags += child.tags;
    stories += child.stories;
    if (child.schema) bodyParts++;
  }
  const headline = isHeadline(item, page);
  const prompt = headline || /^(?:h[2-4]|main|body)$/.test(name) || (!links && /^(?:p|div)$/.test(name));
  if (sample && (blocked(sample) || (prompt && wallTitle.test(sample)))) page.blocked = true;
  if (!figure && sample && (headline || ((mark === 'title' || /^h[2-4]$/.test(name)) && sameTitle(sample, expected)))) {
    item.hit = sameTitle(sample, expected);
    item.miss = !item.hit;
    item.omit = true;
    return;
  }
  if (name === 'a') { linked = size; links++; }
  if (name === 'img' || name === 'image') images++;
  if (name === 'header' && (!item.scope || !images)) {
    item.hit = hit;
    item.miss = item.scope && miss;
    item.omit = true;
    return;
  }
  const linkList = /^(?:div|section|ul|ol|table)$/.test(name) && links >= 3 && size && linked >= size * 0.75;
  const boilerplate = /^(?:div|section|p|h[2-6])$/.test(name) && !images && !paragraphs &&
    (!links || linked === size) && sample.length < 100 && label.test(sample);
  const extra = labelled && /^(?:div|section)$/.test(name) && linked >= size * 0.5;
  if (/^(?:form|button)$/.test(name) || (!figure && (linkList || boilerplate || extra))) {
    item.label = boilerplate;
    item.omit = true;
    return;
  }

  // Section headings are retained but are not evidence of prose by themselves.
  if (/^h[2-6]$/.test(name)) linked = size = 0;
  const plain = size - linked;
  const block = container.test(name) || /^(?:p|li|blockquote|pre)$/.test(name);
  if (block && !paragraphs && plain >= (name === 'div' ? 8 : 4)) {
    paragraphs++;
    points += 1 + Math.min(plain / 25, 4);
  }
  if (block) points *= 0.8;
  Object.assign(item, { hit, miss, sample, size, linked, links, paragraphs, images, points, tags, stories: story ? 1 : stories });

  item.schema = /\barticleBody\b/i.test(prop);
  if (figure || (!item.schema && !story && !container.test(name))) return;
  const main = name === 'main' || node.attribs?.role === 'main' || /\b(?:main|content)\b/.test(mark);
  const strong = story || cmsBody.test(mark);
  const bonus = bodyParts > 1 ? 36 : item.schema ? 32 : strong ? 18 : name === 'body' ? -6 : 0;
  if (linked > size * 0.6 || emptyText(sample, expected)) return;
  if (strong || item.schema || bodyParts > 1) {
    if (plain < (images || paragraphs > 1 ? 6 : 9)) return;
  } else if (plain < (main ? 10 : paragraphs >= 2 ? 14 : 22) ||
      (paragraphs < 2 && plain < 50 && !/[。！？.!?]/.test(sample))) return;
  const density = plain / (size + tags * 3);
  item.score = bonus + 8 * Math.log2(1 + points + plain / 80) + 10 * density +
    4 * Math.min(images, 3) - 30 * linked / size;
}

function copyBody($, best) {
  // Shallow DOM clones preserve lazy attributes, original text nodes and sibling order.
  const root = $(best.node.cloneNode(false));
  const pending = [[best, root]];
  for (const [item, target] of pending) {
    for (const child of item.children) {
      if (child.omit) continue;
      const copy = child.node.cloneNode(false);
      target.append(copy);
      if (child.children?.length) pending.push([child, $(copy)]);
    }
  }
  return container.test(best.node.name) ? root : $('<div>').append(root);
}

// JSON-LD is text, never an HTML fragment or an image source.
function textFallback($, sources, expected) {
  for (const { articleBody } of sources) {
    if (typeof articleBody !== 'string') continue;
    const text = compact(articleBody);
    if (blocked(text) || wallTitle.test(text)) return null;
    if (emptyText(text, expected) || letters(text) < 9) continue;
    const lines = articleBody.split(/[\r\n]+/, 5001);
    if (lines.length > 5000) return null;
    const root = $('<div>');
    for (const line of lines) {
      if (line.trim()) root.append($('<p>').text(line.trim()));
    }
    return { root, partial: true };
  }
  return null;
}

function findArticleBody($, expectedTitle) {
  const expected = typeof expectedTitle === 'string' && compact(expectedTitle);
  if (!expected) return null;
  const page = { articles: [], title: '', og: '' };
  return verifiedBody($, page, scan($, page), expected);
}

// Read only the visible children retained by the bounded scan, never a link to another story.
function headingText(item) {
  let text = '';
  for (const child of item.children) {
    if (child.node.name === 'a') return null;
    const part = child.node.type === 'text' ? child.node.data : headingText(child);
    if (part == null) return null;
    text += part;
  }
  return text;
}

function discoverArticleBody($) {
  const page = { articles: [], title: '', og: '', metaTitles: [] };
  const items = scan($, page);
  if (page.articles.length > 1 || items.filter(item => item.story).length > 1) return null;
  const documentTitle = compact(page.title);
  const candidates = [], secondary = [];
  for (const item of items) {
    const { node, mark } = item;
    item.skipTitle = item.parent?.skipTitle || item.figure || node.name === 'a' || (node.name === 'header' && !item.scope);
    if (item.skipTitle) continue;
    const strong = isHeadline(item, page);
    if (!strong && mark !== 'title' && !/^h[2-4]$/.test(node.name)) continue;
    const text = headingText(item);
    if (text?.trim()) {
      if (strong || sameTitle(compact(text), documentTitle)) candidates.push(text);
      else if (discoveryTitle(text)) secondary.push(text);
    }
  }
  for (const meta of page.metaTitles) candidates.push(meta);
  const structured = page.articles[0];
  if (structured?.headline || structured?.name) candidates.push(structured.headline || structured.name);
  // Only trust a browser title or a lone secondary heading with a recognized article body.
  if (!candidates.length && items.some(item => item.story || cmsBody.test(item.mark) || /\barticleBody\b/i.test(item.prop))) {
    if (secondary.length) {
      if (documentTitle || secondary.length > 1) return null;
      candidates.push(secondary[0]);
    } else {
      candidates.push(page.title.trim().replace(/[-_|—–]{1,3}[^-_|—–]{0,35}(?:大学|学院|新闻网|新闻中心|官网)$/u, ''));
    }
  }
  const title = discoveryTitle(candidates[0]);
  const expected = compact(title);
  if (!expected || !candidates.every(value => sameTitle(compact(discoveryTitle(value)), expected))) return null;
  const found = verifiedBody($, page, items, expected);
  if (!found || found.root.find('li:has(a[href]), :is(h1,h2,h3,h4):has(a[href])').length > 1) return null;
  return { ...found, title };
}

function verifiedBody($, page, items, expected) {
  page.title = compact(page.title);
  for (let i = items.length - 1; i >= 0; i--) measure(items[i], page, expected);
  const doc = items[0];
  if (page.blocked || [page.title, page.og].some(t => wallTitle.test(t) || blocked(t))) return null;
  if ((page.og && !sameTitle(page.og, expected)) || (doc.miss && !doc.hit)) return null;
  const verified = doc.hit || page.og || page.metaTitles?.length || sameTitle(page.title, expected);
  if (!verified && page.title) return null;

  const matching = page.articles.filter(a => {
    const title = a.headline || a.name;
    return typeof title === 'string' && sameTitle(compact(title), expected);
  });
  if (!verified && !matching.length) return null;
  const [only] = page.articles;
  const sources = page.articles.length === 1 && !only.headline && !only.name ? [only] : matching;
  if (sources.some(a => a.isAccessibleForFree === false || a.isAccessibleForFree === 'false')) return null;
  if (!verified && page.articles.length > 1) return textFallback($, sources, expected);

  // A local headline ties candidates to their own article, even with larger neighbours.
  const local = items.some(item => item.story && item.hit && !item.miss);
  let best;
  for (const item of items) {
    if (item.parent?.omit) item.omit = true;
    if (item.omit || item.score == null || item.miss || item.stories > 1) continue;
    if (local ? !item.scope?.hit : (doc.miss || doc.stories > 1) && !item.hit) continue;
    if (!best || item.score >= best.score) best = item;
  }
  return best ? { root: copyBody($, best) } : textFallback($, sources, expected);
}

module.exports = { findArticleBody, discoverArticleBody, discoveryTitle, validDiscoveryText };
