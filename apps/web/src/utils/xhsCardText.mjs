import { followsXhsCard } from './xhsPages.mjs';

// Scan each destination once. Stopping at the first ")" exposes signed query
// parameters after a parenthesized filename. Keep labels only for text links.
function withoutDestinations(text) {
  const start = /!\[[^[\]\n]*\]\(|\[([^[\]\n]+)\]\((?=https?:|file:|blob:|data:|\/)/gi;
  let match, from = 0, result = '';
  while ((match = start.exec(text))) {
    let depth = 1, i = start.lastIndex;
    while (depth && i < text.length && text[i] !== '\n') {
      const ch = text[i++];
      if (ch === '\\' && i < text.length && text[i] !== '\n') i++;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    start.lastIndex = i;
    if (depth) continue;
    result += text.slice(from, match.index) + (match[1] || '');
    from = i;
  }
  return result + text.slice(from);
}

// Full-width brackets usually start an annotation, except inside a file path.
const address = /\bPHOTO:[\w-]+|(?:(?:https?:|file:)\/\/|\/\/(?=[\w-]+[./:?#]|\[)|blob:|data:image\/|\/(?:api\/image|uploads)\/|\bwww\.)(?:[^\s，。！？、；（）【】]|[（【][^（）【】\s]*[）】](?=\/|[\p{L}\d_-]*\.[a-z]))+/giu;

// Only authored text crosses editor boundaries. Never serialize a page or use
// a local attachment's metadata as a caption, even if it is the only page.
function plain(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n')
    .replace(/(?![\t\n\u200d])[\p{Cc}\p{Cf}\p{Cs}\ufffc]/gu, '')
    .replace(/<!--[\s\S]*?(?:-->|$)|<\/?[a-z][^<>]*>/gi, '');
  return withoutDestinations(text).replace(address, '')
    .replace(/[ \t]+$/gm, '').trim();
}

// Join raw slices before trimming or removing links: a break can fall inside a URL.
function cardRuns(pages) {
  const cards = [];
  if (!Array.isArray(pages)) return cards;
  for (const [i, page] of pages.entries()) {
    if (page?.kind !== 'card') continue;
    const title = typeof page.title === 'string' ? page.title : '';
    const body = typeof page.body === 'string' ? page.body : '';
    if (followsXhsCard(pages[i - 1], page)) {
      cards[cards.length - 1].body += body;
    } else cards.push({ title, body });
  }
  return cards;
}

let segmenter;
function fitsNoteTitle(title) {
  if (title.length <= 20) return true;
  try {
    segmenter ??= new Intl.Segmenter();
    return [...segmenter.segment(title)].length <= 20;
  } catch {
    // Same fallback as the canvas for older WebViews.
    return title.match(/\r\n|\p{Regional_Indicator}{2}|.[\p{Mark}\p{Emoji_Modifier}]*(?:\u200d.[\p{Mark}\p{Emoji_Modifier}]*)*/gsu).length <= 20;
  }
}

// Local editing keeps the author's literal text, including links and markup.
export function xhsNoteText(pages) {
  const cards = cardRuns(pages).filter(card => card.title.trim() || card.body.trim());
  const first = cards[0]?.title.trim() || '';
  const title = fitsNoteTitle(first) ? first : '';
  const text = cards.map((card, i) => [i === 0 && title ? '' : card.title, card.body]
    .filter(part => part.trim()).join('\n')).filter(Boolean).join('\n\n');
  return { title, text };
}

function cardBlocks(pages, title, body) {
  const cards = cardRuns(pages).map(card => ({ title: plain(card.title), body: plain(card.body) }));
  const copy = new Set([title, ...body.split('\n').map(line => line.trim())]);
  // Automatic pagination can split a paragraph in the middle of a sentence.
  const compact = text => text.replace(/\s+/g, '');
  const repeatsBody = body && compact(cards.map(card => card.body).join('')) === compact(body);
  const blocks = [];
  for (const card of cards) {
    const heading = copy.has(card.title) ? '' : card.title;
    // Keep shared details such as a venue on two different activity cards.
    const text = repeatsBody ? '' : card.body.split('\n')
      .filter(line => !line.trim() || (!copy.has(line.trim()) && line.trim() !== card.title))
      .join('\n').trim();
    const block = [heading, text].filter(Boolean).join('\n');
    if (block) blocks.push(block);
  }
  return blocks.join('\n\n');
}

export function xhsCardText(pages, { title, body } = {}) {
  return cardBlocks(pages, plain(title), plain(body));
}

// Drop an unsafe tag as a whole instead of publishing a different hashtag.
export function xhsShareTopics(topics) {
  return topics?.filter(tag => plain(tag) === tag);
}

export function xhsManuscriptText(pages, title, body) {
  title = plain(title);
  body = plain(body);
  const cards = cardBlocks(pages, title, body);
  // A title poster can be the entire post. Keep its one selectable line.
  return { title, body: [body, cards].filter(Boolean).join('\n\n') || (title && xhsCardText(pages)) };
}
