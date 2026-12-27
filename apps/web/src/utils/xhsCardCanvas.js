// Layout uses export pixels. The photo strip reserves space before any source
// decodes, so loading a photo can't change a page break.
const WIDTH = 1080, HEIGHT = 1440, LEFT = 78, COLUMN = WIDTH - 2 * LEFT;
const TOP = 140, BOTTOM = 1320, PHOTO_GAP = 54, MIN_PHOTO = 430;
const SERIF = '"Songti SC", "STSong", "Noto Serif CJK SC", "SimSun", serif';
const SANS = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
const themes = {
  paper: { base: '#faf6ec', heading: '#241f1c', text: '#352f2b', accent: '#c83b25', line: '#37261d45', mat: '#eee6d8' },
  blue: { base: '#113cda', heading: '#ffffff', text: '#f4f8ff', accent: '#a3f4ff', line: '#ffffff70', mat: '#244fd5' },
  ink: { base: '#0d1419', heading: '#d2ff62', text: '#eff6f2', accent: '#b5fa68', line: '#d6ffdf50', mat: '#222f32' },
};
const font = (size, bold, family = SANS) => (bold ? '800 ' : '500 ') + size + 'px ' + family;

function makeSegmenter(granularity) {
  try {
    return typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' && new Intl.Segmenter('zh', { granularity });
  } catch {
    return false;
  }
}
const segmenter = makeSegmenter('grapheme');
let wordSegmenter;
const opening = /^[（“‘《〈「『【〔〖［([{]$/u;
const closing = /^[，。！？、：；）》〉”’」』】〕〗］…％～,.!?:;%)}\]]$/u;
const word = /^[a-zA-Z0-9_]$/;
const numberSeparator = /^[:：./-]$/;
const newline = /^(?:\r\n?|\n|\u2028|\u2029)$/;

function* graphemes(text) {
  if (segmenter) {
    for (const { segment } of segmenter.segment(text)) yield segment;
  } else {
    // Older WebViews: keep flags, modifiers, combining marks and ZWJ sequences intact.
    const re = /\r\n|\p{Regional_Indicator}{2}|.[\p{Mark}\p{Emoji_Modifier}]*(?:\u200d.[\p{Mark}\p{Emoji_Modifier}]*)*/gsu;
    for (const match of text.matchAll(re)) yield match[0];
  }
}

// Segment short copy once, independently of the font sizes tried by layout.
// Both Intl and the glyph offsets below use UTF-16 indices.
function wordJoins(text) {
  const joins = new Set();
  function keep(index, value) {
    for (let i = 1; i < value.length; i++) joins.add(index + i);
  }
  wordSegmenter ??= makeSegmenter('word');
  if (wordSegmenter) {
    try {
      for (const { index, segment, isWordLike } of wordSegmenter.segment(text)) {
        if (isWordLike) keep(index, segment);
      }
    } catch {
      joins.clear(); // Partial Intl support: fall back to the usual line breaks.
    }
  }
  // ICU commonly separates the number and unit of a Chinese date.
  for (const match of text.matchAll(/(?:\d{2,4}年)?\d{1,2}月(?:\d{1,2}[日号])?|\d{2,4}年|\d{1,2}[日号]/g)) {
    keep(match.index, match[0]);
  }
  // ICU often puts a boundary between a determiner and a short measure.
  for (const match of text.matchAll(/[这那哪上下每同另第][一二三四五六七八九十\d]+[步次个件组场期页张项]/g)) {
    keep(match.index, match[0]);
  }
  return joins;
}

let ruler;
function typeset(text, bold, family) {
  if (!ruler && typeof document !== 'undefined') ruler = document.createElement('canvas').getContext('2d');
  // Measure in ems once per distinct glyph, across all candidate sizes. Keep
  // the text cache local and only segment as far as the visible page needs.
  const joins = bold || text.length <= 512 ? wordJoins(text) : null;
  const widths = new Map(), glyphs = [], iterator = graphemes(text);
  let offset = 0;
  function glyphAt(i) {
    while (glyphs.length <= i && offset < text.length) {
      const char = iterator.next().value;
      let width = widths.get(char);
      if (width === undefined) {
        if (newline.test(char)) width = 0;
        else if (/^[\u3000-\u9fff\uff01-\uff60]$/.test(char)) width = 1;
        else if (ruler) {
          ruler.font = font(100, bold, family);
          width = ruler.measureText(char).width / 100;
        } else width = char.length === 1 && char.charCodeAt(0) < 128 ? 0.6 : 1;
        widths.set(char, width);
      }
      offset += char.length;
      glyphs.push({ char, width, offset });
    }
    return glyphs[i];
  }

  function wrap(start, limit, rows) {
    // At the minimum body size use identical hard breaks for pagination of
    // long manuscripts and rendering any shorter slice of the same text.
    const natural = joins && (bold || limit < COLUMN / 36);
    const lines = [];
    let i = start, height = 0, forced = false;
    while (glyphAt(i)) {
      const paragraph = i === 0 || newline.test(glyphAt(i - 1).char);
      const gap = lines.length && paragraph && !bold ? 0.28 : 0;
      const leading = bold ? 1.18 : 1.54;
      if (height + gap + leading > rows) break;
      const first = i;
      let width = 0, boundary = first, atBoundary = 0, clause = false;
      while (glyphAt(i)) {
        const { char, width: advance } = glyphAt(i);
        if (newline.test(char)) { i++; break; }
        if (i > first) {
          const { char: prior, offset: split } = glyphAt(i - 1);
          // Keep the digits on either side of a date or time separator together.
          const inNumber = (numberSeparator.test(prior) && i >= 2 && /[0-9]/.test(glyphAt(i - 2).char) && /[0-9]/.test(char)) ||
            (numberSeparator.test(char) && /[0-9]/.test(prior) && /[0-9]/.test(glyphAt(i + 1)?.char));
          if (!clause && !inNumber && !(natural && joins.has(split)) && !opening.test(prior) &&
              !closing.test(char) && !(word.test(prior) && word.test(char))) {
            boundary = i;
            atBoundary = width;
            clause = !bold && natural && width >= limit * .74 && /[。！？，；：!?]/.test(prior);
          }
          if (width + advance > limit) {
            if (boundary > first) { i = boundary; width = atBoundary; }
            else forced = true;
            break;
          }
        }
        width += advance;
        i++;
      }
      const end = glyphAt(i - 1).offset;
      const value = text.slice(first ? glyphAt(first - 1).offset : 0, end).replace(/(?:\r\n?|\n|\u2028|\u2029)$/, '');
      height += gap;
      lines.push({ value, width, y: height + leading / 2, next: i, end, paragraph });
      height += leading;
    }
    return { lines, height, forced, overflow: !!glyphAt(i) };
  }
  return wrap;
}

// Descending type pairs keep a notice legible instead of squeezing the whole
// manuscript onto the cover. Body-only pages can use a larger opening size.
const scales = [[180, 76], [150, 68], [140, 62], [118, 56], [102, 50], [88, 46], [74, 42], [62, 39], [50, 36]];
function layout(heading, body, start, photos) {
  const available = BOTTOM - TOP - (photos ? MIN_PHOTO + PHOTO_GAP : 0);
  const gap = heading && body ? 66 : 0;
  for (const [titleSize, normalSize] of scales) {
    if (photos && titleSize > 118) continue;
    const bodySize = !heading && !photos && titleSize >= 140 ? titleSize - 52 : normalSize;
    let title = heading?.(0, COLUMN / titleSize, available / titleSize);
    if (titleSize > 50 && title?.overflow) continue;
    // Try a smaller display size before breaking a long word or date.
    if (titleSize > 102 && (title?.forced || title?.lines.length > (photos ? 2 : 3))) continue;
    // Balance a short headline over its existing line count.
    if (title?.lines.length > 1 && !title.overflow) {
      const average = title.lines.reduce((sum, line) => sum + line.width, 0) / title.lines.length;
      // Allow one extra em if the midpoint lands inside a word.
      for (const limit of [Math.ceil(average), Math.ceil(average) + 1]) {
        if (limit >= COLUMN / titleSize) break;
        const balanced = heading(0, limit, available / titleSize);
        if (!balanced.forced && !balanced.overflow && balanced.lines.length === title.lines.length) {
          title = balanced;
          break;
        }
      }
    }
    const bodyTop = (title?.height || 0) * titleSize + gap;
    const copy = body?.(start, COLUMN / bodySize, (available - bodyTop) / bodySize);
    if (copy?.overflow && titleSize > 50) continue;
    return {
      title, titleSize, copy, bodySize, bodyTop,
      height: bodyTop + (copy?.height || 0) * bodySize,
      overflow: !!(title?.overflow || copy?.overflow),
    };
  }
}

function typesetCard(card) {
  const title = card.title.trimEnd(), copy = card.body.trimEnd();
  return {
    heading: title ? typeset(title, true, card.theme === 'paper' ? SERIF : SANS) : null,
    body: copy ? typeset(copy, false) : null,
  };
}

export function paginateXhsCard(card, previous = []) {
  if (card.title.length > 80) throw new RangeError('图卡标题最多 80 个字符');
  if (card.body.length > 20000) throw new RangeError('图卡正文最多 20000 个字符');
  const { heading, body } = typesetCard(card);
  const pages = [];
  let start = 0, offset = 0;
  const key = 'xhs-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  while (true) {
    const first = pages.length === 0;
    const plan = layout(first ? heading : null, body, start, first && card.photoIds.length);
    if (plan.title?.overflow) throw new RangeError('标题换行过多，请减少标题行数');
    const lines = plan.copy?.lines;
    let last = lines?.[lines.length - 1];
    if (plan.overflow && last) {
      // Prefer a nearby paragraph boundary. Retain the exact source delimiter
      // on the preceding page, including CRLF and intentionally blank lines.
      const floor = Math.ceil(lines.length * 0.8);
      for (let i = lines.length - 1; i >= floor; i--) {
        if (lines[i].paragraph) { last = lines[i - 1]; break; }
      }
    }
    // Trailing whitespace needs no new sheet, but remains part of the source.
    const end = plan.overflow ? last?.end ?? offset : card.body.length;
    const slice = card.body.slice(offset, end);
    if (!(first && (heading || card.photoIds.length)) && !slice.trim()) {
      throw new RangeError('图卡中有整页空白，请减少连续空行或空格');
    }
    const page = {
      // Reusing a continuation slot keeps a no-op save out of undo history.
      ...card, id: first ? card.id : previous[pages.length]?.id ?? key + '-' + pages.length,
      title: first ? card.title : '', photoIds: first ? [...card.photoIds] : [],
      body: slice,
    };
    if (!first) page.continuationOf = pages[pages.length - 1].id;
    else if (heading || page.photoIds.length) delete page.continuationOf;
    pages.push(page);
    if (!plan.overflow) return pages;
    if (pages.length >= 30) throw new RangeError('本稿最多排30张图，请精简正文');
    start = last?.next ?? start;
    offset = end;
  }
}

function rect(ctx, color, x, y, w, h) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

function circle(ctx, color, x, y, r) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

function backdrop(ctx, theme, sparse, textBottom) {
  rect(ctx, theme.base, 0, 0, WIDTH, HEIGHT);
  const right = LEFT + COLUMN;
  if (theme === themes.paper) {
    // A rising vermilion disc and concentric fine rules on warm stock.
    const y = Math.max(sparse ? 1420 : 1570, textBottom + 366 + 24);
    circle(ctx, '#f2e7d5', 920, y, 366);
    circle(ctx, sparse ? '#d8472d' : '#e8b6a1', 920, y, 238);
    ctx.strokeStyle = '#b1422838';
    ctx.lineWidth = 2;
    for (let r = 268; r < 360; r += 15) {
      ctx.beginPath();
      ctx.arc(920, y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    rect(ctx, theme.heading, LEFT, 89, COLUMN, 3);
    rect(ctx, theme.accent, LEFT, 74, 140, 18);
  } else if (theme === themes.blue) {
    const field = ctx.createLinearGradient(0, 0, WIDTH, HEIGHT);
    field.addColorStop(0, '#1956f4');
    field.addColorStop(1, '#1020b7');
    rect(ctx, field, 0, 0, WIDTH, HEIGHT);
    // Folded planes bleed through the two edges of the sheet.
    ctx.save();
    ctx.translate(WIDTH, HEIGHT);
    ctx.rotate(-0.65);
    rect(ctx, '#2051f0', -1100, -318, 1600, 510);
    rect(ctx, sparse ? '#337bff' : '#235efa', -1100, -220, 1600, 114);
    rect(ctx, theme.accent, -1100, -96, 1600, 7);
    ctx.restore();
    for (let i = 0; i < 3; i++) rect(ctx, i === 2 ? theme.accent : '#fff', LEFT + i * 36, 67, 25, 25);
    rect(ctx, theme.line, LEFT + 132, 78, COLUMN - 132, 3);
  } else {
    const y = sparse ? 1430 : 1670;
    const glow = ctx.createRadialGradient(946, y, 0, 946, y, 670);
    glow.addColorStop(0, '#aaff44');
    glow.addColorStop(0.35, '#186b4d');
    glow.addColorStop(1, '#0d141900');
    rect(ctx, glow, 0, 0, WIDTH, HEIGHT);
    ctx.strokeStyle = '#ceff7766';
    ctx.lineWidth = 2;
    for (let i = 0; i < 10; i++) {
      ctx.beginPath();
      ctx.ellipse(950, y, 556, 125 + 14 * i, -0.5 - i * 0.035, 0, Math.PI * 2);
      ctx.stroke();
    }
    circle(ctx, theme.accent, LEFT + 14, 81, 14);
    rect(ctx, theme.line, LEFT + 54, 80, COLUMN - 54, 2);
    rect(ctx, theme.accent, right - 94, 78, 94, 6);
  }
}

// Match createThumbBuffer's default inside fit. Decide the composition on
// the same integer grid, but sample each rendition at its actual resolution.
const THUMB_EDGE = 800;
function layoutRatio(width, height) {
  const edge = Math.max(width, height);
  if (edge <= THUMB_EDGE) return width / height;
  const short = Math.max(1, Math.round(Math.min(width, height) * THUMB_EDGE / edge));
  return width >= height ? THUMB_EDGE / short : short / THUMB_EDGE;
}

function dimensions(source) {
  const width = source?.naturalWidth ?? source?.videoWidth ?? source?.width;
  const height = source?.naturalHeight ?? source?.videoHeight ?? source?.height;
  if (!(width > 0 && height > 0)) return null;
  const original = source.originalSize;
  const ratio = original ? layoutRatio(original.width, original.height) : layoutRatio(width, height);
  return { width, height, ratio };
}

function photoStrip(ctx, theme, sources, count, height) {
  const gutter = 14;
  const sizes = sources.slice(0, count).map(dimensions);
  function tile(i, x, y, w, h) {
    const size = sizes[i];
    x += LEFT;
    y += TOP;
    rect(ctx, theme.mat, x, y, w, h);
    if (!size) return;
    const { width, height } = size;
    const scale = Math.max(w / width, h / height);
    const sw = Math.min(width, w / scale), sh = Math.min(height, h / scale);
    ctx.drawImage(sources[i], (width - sw) / 2, (height - sh) / 2, sw, sh, x, y, w, h);
  }
  const ratio = sizes[0]?.ratio || COLUMN / height;
  if (count === 1) {
    // Limit cropping on portraits, panoramas and group photos. Use a tinted
    // mount for the remaining space rather than stretching the subject.
    const w = Math.min(COLUMN, height * ratio * 1.16);
    const h = Math.min(height, COLUMN / ratio * 1.16);
    rect(ctx, theme.mat, LEFT, TOP, COLUMN, height);
    tile(0, (COLUMN - w) / 2, (height - h) / 2, w, h);
    return;
  }
  const halfW = (COLUMN - gutter) / 2, halfH = (height - gutter) / 2;
  if (count === 2) {
    const stacked = Math.sqrt(ratio * (sizes[1]?.ratio || ratio)) > COLUMN / height;
    for (let i = 0; i < 2; i++) {
      if (stacked) tile(i, 0, i * (halfH + gutter), COLUMN, halfH);
      else tile(i, i * (halfW + gutter), 0, halfW, height);
    }
  } else if (ratio > COLUMN / height) {
    const lead = Math.round((height - gutter) * 0.59);
    tile(0, 0, 0, COLUMN, lead);
    tile(1, 0, lead + gutter, halfW, height - lead - gutter);
    tile(2, halfW + gutter, lead + gutter, halfW, height - lead - gutter);
  } else {
    const lead = Math.round((COLUMN - gutter) * 0.59);
    tile(0, 0, 0, lead, height);
    tile(1, lead + gutter, 0, COLUMN - lead - gutter, halfH);
    tile(2, lead + gutter, halfH + gutter, COLUMN - lead - gutter, halfH);
  }
}

function lettering(ctx, theme, plan, top) {
  const { title, titleSize, copy, bodySize, bodyTop } = plan;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  if (title) {
    ctx.font = font(titleSize, true, theme === themes.paper ? SERIF : SANS);
    title.lines.forEach(({ value, y }, i) => {
      ctx.fillStyle = theme === themes.paper && i === title.lines.length - 1 ? theme.accent : theme.heading;
      if (value) ctx.fillText(value, LEFT, top + y * titleSize, COLUMN);
    });
  }
  if (!copy?.lines.length) return;
  top += bodyTop;
  if (title) {
    rect(ctx, theme.line, LEFT, top - 35, COLUMN, 2);
    rect(ctx, theme.accent, LEFT, top - 39, 100, 10);
  }
  for (const { value, y, paragraph } of copy.lines) {
    if (!value) continue;
    const baseline = top + y * bodySize;
    // Accent only labels already present in the copy, never invent a field.
    const label = paragraph && value.match(/^[\u3400-\u9fff]{1,6}[：:]/)?.[0];
    let x = LEFT;
    if (label) {
      ctx.font = font(bodySize, true);
      ctx.fillStyle = theme.accent;
      const width = Math.min(ctx.measureText(label).width, COLUMN);
      ctx.fillText(label, LEFT, baseline, width);
      x += width;
    }
    const rest = label ? value.slice(label.length) : value;
    if (rest) {
      ctx.font = font(bodySize, false);
      ctx.fillStyle = theme.text;
      ctx.fillText(rest, x, baseline, COLUMN + LEFT - x);
    }
  }
}

export function drawXhsCard(ctx, card, images = [], { index = 0, total = 1 } = {}) {
  const theme = themes[card.theme] || themes.paper;
  const photos = card.photoIds.length;
  const { heading, body } = typesetCard(card);
  const plan = layout(heading, body, 0, photos);
  const spare = BOTTOM - TOP - plan.height;
  ctx.save();
  try {
    ctx.setTransform(ctx.canvas.width / WIDTH, 0, 0, ctx.canvas.height / HEIGHT, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const textTop = TOP + (photos ? spare : spare * 0.31);
    backdrop(ctx, theme, spare > 460 && !photos, textTop + plan.height);
    if (photos) photoStrip(ctx, theme, images, photos, spare - (plan.height ? PHOTO_GAP : 0));
    lettering(ctx, theme, plan, textTop);
    if (total > 1) {
      const step = COLUMN / total;
      rect(ctx, theme.line, LEFT, 1363, COLUMN, 3);
      rect(ctx, theme.accent, LEFT + index * step, 1361, step, 7);
    }
  } finally {
    ctx.restore();
  }
  return { overflow: plan.overflow || card.title.length > 80 || card.body.length > 20000 };
}
