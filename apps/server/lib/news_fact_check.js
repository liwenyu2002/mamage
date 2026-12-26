// AI 创作矩阵 - 生成后事实校验 + 图说生成（纯规则，不调模型）
// 约束：宁可漏报不可误报刷屏（每类 issue 上限 5 条），无法可靠定位的一律跳过。
// 约束：中文分词没有天然边界，姓名候选窗口必须锚定在已知 personNames 的长度上，
//       不能用贪婪正则从任意起点向前扫，否则会把无关字吞进候选名（如"活动由李明"）。

const { findEventDates } = require('./news_activity_claims');

const TITLE_WORDS = ['校长', '书记', '主任', '教授'];

function levenshtein(a, b) {
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;
  const dp = new Array(bl + 1);
  for (let j = 0; j <= bl; j++) dp[j] = j;
  for (let i = 1; i <= al; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= bl; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[bl];
}

// 职务词位置向前取窗口，窗口长度只在"目标姓名长度 ±1"里试，避免吞入无关汉字
function detectNameIssues(markdown, personNames) {
  const issues = [];
  if (!markdown || !Array.isArray(personNames) || personNames.length === 0) return issues;
  const titleRe = new RegExp(`(?:副)?(?:${TITLE_WORDS.join('|')})`, 'g');
  let m;
  while ((m = titleRe.exec(markdown))) {
    if (issues.length >= 5) break;
    const titlePos = m.index;
    const before = markdown.slice(Math.max(0, titlePos - 5), titlePos);
    let exactFound = false;
    let bestCandidate = null;
    let bestMatch = null;
    let bestDist = Infinity;
    for (const name of personNames) {
      if (!name || name.length < 2) continue;
      const lens = new Set([name.length, name.length - 1, name.length + 1].filter((l) => l >= 2 && l <= before.length));
      for (const len of lens) {
        const candidate = before.slice(before.length - len);
        if (!/^[一-龥]+$/.test(candidate)) continue;
        if (candidate === name) { exactFound = true; break; }
        const dist = levenshtein(candidate, name);
        if (dist === 1 && dist < bestDist) {
          bestDist = dist;
          bestCandidate = candidate;
          bestMatch = name;
        }
      }
      if (exactFound) break;
    }
    if (exactFound || !bestCandidate) continue; // 精确匹配到人名，或找不到一字之差的疑似项 -> 不报
    const start = Math.max(0, titlePos - 8);
    const end = Math.min(markdown.length, titlePos + m[0].length + 8);
    issues.push({
      type: 'name',
      expect: bestMatch,
      found: bestCandidate + m[0],
      snippet: markdown.slice(start, end),
    });
  }
  return issues;
}

// 支持 "2026-07-10" / "2026/7/10" / "2026年7月10日" / "2026" 几种表单日期写法
function parseFormDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/(\d{1,4})[-\/年](\d{1,2})[-\/月](\d{1,2})/);
  if (m) return { year: +m[1], month: +m[2], day: +m[3] };
  m = s.match(/(\d{1,4})[-\/年](\d{1,2})月?$/);
  if (m) return { year: +m[1], month: +m[2] };
  m = s.match(/^(\d{4})$/);
  if (m) return { year: +m[1] };
  return null; // 解析不了就跳过比对，避免误报
}

function detectDateIssues(title, markdown, { eventDate, eventName }) {
  const formParts = parseFormDate(eventDate);
  if (!formParts) return [];
  const issues = [];
  const seen = new Set();
  for (const { raw, date, target } of findEventDates(title, markdown, eventName)) {
    const [month, day] = date.day.split('-').map(Number);
    const year = date.year ? Number(date.year) : undefined;
    const key = target + ':' + date.found;
    if (seen.has(key) || !((year !== undefined && formParts.year !== undefined && year !== formParts.year)
      || (formParts.month !== undefined && month !== formParts.month) || (formParts.day !== undefined && day !== formParts.day))) continue;
    seen.add(key);
    issues.push({ type: 'date', target, expect: String(eventDate), found: date.found, snippet: raw });
  }
  return issues.slice(0, 5);
}

// 弱提醒：表单地点没在正文任何位置出现过，不代表一定错，仅提示复核
function detectLocationIssue(markdown, location) {
  if (!markdown || !location) return [];
  const loc = String(location).trim();
  if (!loc) return [];
  if (markdown.indexOf(loc) !== -1) return [];
  return [{ type: 'location', expect: loc, found: '', snippet: '' }];
}

function extractNumberContexts(text, bareOnly) {
  const out = [];
  if (!text) return out;
  const str = String(text);
  const re = bareOnly ? new RegExp(`(?:${quantifiedNumber.source})|(\\d{2,})`, 'g') : /\d{2,}/g;
  let m;
  while ((m = re.exec(str))) {
    if (bareOnly && !m[1]) continue;
    const num = m[0];
    const start = m.index;
    const before = str.slice(Math.max(0, start - 6), start).replace(/[，,。.\s]/g, '');
    const after = str.slice(start + num.length, start + num.length + 6).replace(/[，,。.\s]/g, '');
    out.push({ number: num, before, after });
  }
  return out;
}

// 用表单数字左右各 6 字的文字做锚点去正文里定位同一处描述，锚点找不到就跳过（宁可漏报）
function detectNumberIssues(markdown, form, bareOnly = false) {
  const issues = [];
  if (!markdown || !form) return issues;
  const sources = [form.participants, form.highlights].filter(Boolean);
  const draftQuantities = bareOnly ? [...markdown.matchAll(quantifiedNumber)] : [];
  for (const src of sources) {
    const contexts = extractNumberContexts(src, bareOnly);
    for (const ctx of contexts) {
      if (issues.length >= 5) return issues;
      const usingBefore = ctx.before.length >= 2;
      const anchor = usingBefore ? ctx.before : ctx.after;
      if (!anchor || anchor.length < 2) continue;
      const anchorIdx = markdown.indexOf(anchor);
      if (anchorIdx === -1) continue;
      let windowStart;
      let windowEnd;
      if (usingBefore) {
        windowStart = anchorIdx + anchor.length;
        windowEnd = Math.min(markdown.length, windowStart + 20);
      } else {
        windowEnd = anchorIdx;
        windowStart = Math.max(0, windowEnd - 20);
      }
      const windowText = markdown.slice(windowStart, windowEnd);
      const foundMatch = windowText.match(/\d+/);
      if (foundMatch && draftQuantities.some(match => {
        const index = windowStart + foundMatch.index;
        return match.index <= index && index < match.index + match[0].length;
      })) continue;
      if (foundMatch && foundMatch[0] !== ctx.number) {
        issues.push({
          type: 'number',
          expect: ctx.number,
          found: foundMatch[0],
          snippet: markdown.slice(Math.max(0, anchorIdx - 10), Math.min(markdown.length, anchorIdx + anchor.length + 20)),
        });
      }
    }
  }
  return issues;
}

const quantifiedNumber = /(?<![0-9０-９.．])[-−－+＋]?(?:[0-9０-９]{1,3}(?:[,，][0-9０-９]{3})+|[0-9０-９]+)(?:[.．][0-9０-９]+)?\s*(?:万|亿)?\s*(?:余|多)?\s*(?:人次|名|人|元|项|场|[%％])/g;
const quantityKey = value => value.normalize('NFKC').replace(/[\s,]/g, '').replace(/−/g, '-').replace(/^\+/, '');

const clauseBreak = /[，,。！？；;!?\n]/;
const metricText = text => text.normalize('NFKC').replace(/[\s*_`#：:=]/g, '');
const stripDraftMedia = text => text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '');

function hasDraftQuantity(title, markdown) {
  return stripDraftMedia([title, markdown].filter(Boolean).join('\n')).search(quantifiedNumber) !== -1;
}

function numberClaims(text) {
  if (typeof text !== 'string') return [];
  return Array.from(text.matchAll(quantifiedNumber), match => {
    const found = match[0];
    const start = match.index;
    const end = start + found.length;
    const left = metricText(text.slice(Math.max(0, start - 36), start).split(clauseBreak).at(-1))
      .replace(/^(?:本次活动|此次活动|本次|此次)/, '').replace(/(?:共计|共有|为|共)$/, '');
    const right = metricText(text.slice(end, end + 36).split(clauseBreak)[0])
      .replace(/^([\p{L}]{2,})(?:参加|参会)$/u, '$1');
    const [, whole, fraction = '', unit] = quantityKey(found).match(/^(-?\d+)(?:\.(\d+))?(.+)$/u);
    const decimals = fraction.replace(/0+$/, '');
    const value = whole.replace(/^(-?)0+(?=\d)/, '$1') + (decimals ? '.' + decimals : '');
    // Only compare explicit, local labels. A bare number with a unit does not identify an indicator.
    const metric = [left, right];
    const key = metric.some(label => /\p{L}{2}/u.test(label)) ? JSON.stringify([unit, ...metric]) : null;
    return { key, value, found, snippet: text.slice(Math.max(0, start - 12), end + 12) };
  });
}

function indexNumberEvidence(texts) {
  const byMetric = new Map();
  for (const text of texts) {
    for (const claim of numberClaims(text)) {
      if (!claim.key) continue;
      if (!byMetric.has(claim.key)) byMetric.set(claim.key, new Map());
      byMetric.get(claim.key).set(claim.value, claim.found);
    }
  }
  return byMetric;
}

function reviewNumberEvidence(sections, { materials = [], photoOcr = [] }) {
  const materialNumbers = indexNumberEvidence(materials);
  const ocrNumbers = indexNumberEvidence(photoOcr);
  const seen = new Set();
  const corrections = [], warnings = [];
  const claims = sections.flatMap(({ text, target }) =>
    numberClaims(stripDraftMedia(text)).map(claim => ({ ...claim, target })));
  for (const { key, value, found, snippet, target } of claims) {
    const identity = JSON.stringify(key ? [target, key, value] : [target, found]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const material = materialNumbers.get(key);
    if (material?.size > 1) {
      corrections.push({ type: 'number_evidence_conflict', target, evidenceStatus: 'material_conflict', found, snippet,
        message: '材料对同一指标给出了不同数字，请核对原始依据' });
    } else if (material?.size === 1) {
      if (material.has(value)) continue;
      const expect = material.values().next().value;
      corrections.push({ type: 'number', target, evidenceStatus: 'material_mismatch', found, snippet, expect,
        message: `稿件数字与材料不一致（材料为 ${expect}）` });
    } else {
      const ocr = ocrNumbers.get(key);
      if (ocr?.size === 1 && ocr.has(value)) {
        warnings.push({ type: 'number_ocr', target, evidenceStatus: 'ocr_unverified', found, snippet,
          message: '数字仅与图片识别结果吻合，请人工核对' });
      } else {
        warnings.push({ type: 'unsupported_number', target, evidenceStatus: 'missing', found, snippet,
          message: '请核对该数据的来源' });
      }
    }
  }
  return corrections.concat(warnings).slice(0, 5);
}

const directQuote = /“[^“”\r\n]{8,}”|「[^「」\r\n]{8,}」/g;
const quoteKey = value => value.slice(1, -1).trim().replace(/[ \t]+/g, ' ').replace(/[。.]$/, '');

function reviewUnsupportedFacts(sections, sourceText, includeNumbers) {
  if (typeof sourceText !== 'string') return [];
  const normalize = text => String(text || '').replace(/[\s，,。.!！?？：“”"']/g, '');
  const source = sourceText.split(/[。！？；\r\n]/).map(normalize).join('\u0000');
  const quotes = new Set((sourceText.match(directQuote) || []).map(quoteKey));
  const quantities = includeNumbers ? new Set((sourceText.match(quantifiedNumber) || []).map(quantityKey)) : null;
  const issues = [];
  const rules = [
    ...(includeNumbers ? [['unsupported_number', quantifiedNumber, '请核对该数据的来源']] : []),
    ['unsupported_quote', directQuote, '请核对直接引语原文'],
    ['unsupported_speech', /(?:表示|指出|强调|要求|承诺)[，,：:]?[^。！？\n]{6,}/g, '请核对发言及归属'],
  ];
  for (const { text: raw, target } of sections) {
    const text = stripDraftMedia(raw);
    const seen = new Set();
    for (const [type, pattern, message] of rules) {
      let count = 0;
      for (const match of text.matchAll(pattern)) {
        const found = match[0];
        if (count >= 5) break;
        if (seen.has(found)) continue;
        seen.add(found);
        const supported = type === 'unsupported_number' ? quantities.has(quantityKey(found))
          : type === 'unsupported_quote' ? quotes.has(quoteKey(found)) : source.includes(normalize(found));
        if (supported) continue;
        count += 1;
        issues.push({ type, ...(target && { target }), found, expect: '本次活动素材中的依据', message,
          snippet: text.slice(Math.max(0, match.index - 12), match.index + found.length + 12) });
      }
    }
  }
  return issues;
}

function detectUnsupportedFacts(markdown, sourceText, includeNumbers = true) {
  return reviewUnsupportedFacts([{ text: markdown }], sourceText, includeNumbers);
}

function draftSections(title, markdown) {
  return [
    { target: 'title', text: String(title || '') },
    { target: 'body', text: String(markdown || '') },
  ].filter(({ text }) => text);
}

function checkFacts({ title, markdown, form, personNames, sourceText, numberEvidence } = {}) {
  const sections = draftSections(title, markdown);
  const heading = String(title || '');
  const md = String(markdown || '');
  const f = form || {};
  const names = Array.isArray(personNames) ? personNames : [];
  const inEachSection = check => sections.flatMap(({ text, target }) =>
    check(text).map(issue => ({ ...issue, target })));
  const issues = [
    ...inEachSection(text => detectNameIssues(text, names)),
    ...detectDateIssues(heading, md, f),
    ...detectLocationIssue([heading, md].filter(Boolean).join('\n'), f.location)
      .map(issue => ({ ...issue, target: md ? 'body' : 'title' })),
    ...inEachSection(text => detectNumberIssues(text, f, Boolean(numberEvidence))),
    ...(numberEvidence ? reviewNumberEvidence(sections, numberEvidence) : []),
    ...reviewUnsupportedFacts(sections, sourceText, !numberEvidence),
  ];
  return { issues };
}

// A string is the legacy body-only input. A draft object keeps indices relative to each field.
function checkForbiddenWords(draft, forbiddenWords) {
  const sections = draft && typeof draft === 'object'
    ? draftSections(draft.title, draft.markdown) : draftSections('', draft);
  const words = Array.isArray(forbiddenWords) ? forbiddenWords : [];
  const hits = [];
  for (const { text, target } of sections) {
    for (const raw of words) {
      const word = String(raw || '').trim();
      if (!word) continue;
      let index = text.indexOf(word);
      while (index !== -1) {
        const start = Math.max(0, index - 10);
        const end = Math.min(text.length, index + word.length + 10);
        hits.push({ word, target, index, snippet: text.slice(start, end) });
        index = text.indexOf(word, index + word.length);
      }
    }
  }
  return { hits };
}

function buildCaption(photo) {
  const p = photo || {};
  const names = Array.isArray(p.personNames) ? p.personNames.filter(Boolean) : [];
  let caption = '图为';
  if (names.length) {
    caption += names.slice(0, 3).join('、') + (names.length > 3 ? '等' : '');
  }
  if (p.sectionName) {
    caption += '在' + String(p.sectionName).trim() + '环节';
  }
  const descPart = String(p.description || '').trim().slice(0, 20).replace(/。/g, '');
  caption += descPart;
  const photographerSuffix = p.photographerName ? `（摄影：${String(p.photographerName).trim()}）` : '';
  let full = caption + photographerSuffix;
  if (full.length > 50) {
    // 超长优先保留摄影署名，压缩前面的描述部分
    const maxCaptionLen = Math.max(0, 50 - photographerSuffix.length);
    full = caption.slice(0, maxCaptionLen) + photographerSuffix;
    if (full.length > 50) full = full.slice(0, 50); // 极端兜底，防止署名本身超长
  }
  return full;
}

function generateCaptions({ photos } = {}) {
  const list = Array.isArray(photos) ? photos : [];
  return list.map((p) => ({ photoId: p && p.id, caption: buildCaption(p) }));
}

module.exports = { detectUnsupportedFacts, checkFacts, checkForbiddenWords, generateCaptions, hasDraftQuantity };
