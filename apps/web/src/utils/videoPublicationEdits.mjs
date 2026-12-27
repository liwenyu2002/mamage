import { clipSourceTime } from '../../../server/lib/editor_shared/videoTimeline.mjs';
import { coverReference, isCover } from './videoPublicationHandoff.mjs';
import { formatVideoSemanticTime as clock } from './videoTime.js';

export function publicationShots(offsets, sources) {
  const byId = new Map(sources.map(source => [source.id, source]));
  return offsets.flatMap((offset, index) => {
    const { clip, start, end } = offset;
    if (clip.kind === 'blank' || !(end > start)) return [];
    // Exclude the overlap on both sides. A transition can use two sources.
    const first = Math.ceil((start + (offset.overlap || 0)) * 1000);
    const last = Math.ceil((end - (offsets[index + 1]?.overlap || 0)) * 1000) - 1;
    if (last < first) return [];
    const media = byId.get(clip.sourceId);
    const source = typeof media?.name === 'string' ? media.name.trim() : '';
    const localPreview = typeof media?.url === 'string' && media.url.startsWith('blob:') ? media.url : null;
    const title = [clip.title, clip.name, source].find(value => typeof value === 'string' && value.trim());
    return [{ offset, first, last, source, localPreview, title: title?.trim() || '片段 ' + (index + 1) }];
  });
}

export function selectCover(shot, milliseconds, text, cut) {
  const point = Math.min(shot.last, Math.max(shot.first, milliseconds)) / 1000;
  const sourceTime = clipSourceTime(shot.offset, point);
  return coverReference(shot, point, Number.isFinite(sourceTime) ? sourceTime : undefined, text, cut);
}

export function withCover(references, next) {
  const rest = references.filter(item => !isCover(item));
  return next ? [...rest, next] : rest;
}

function identity(item) {
  return JSON.stringify([item.kind, item.start, item.end, item.text, item.source, item.sourceStart,
    item.sourceEnd, item.original, Boolean(item.clipped)]);
}

export function changedReferences(references, evidence) {
  const available = new Set(evidence.map(identity));
  return references.filter(item => item.kind !== 'manuscript' && !isCover(item) && !available.has(identity(item)));
}

function withSources(draft, items, body) {
  const references = [...(draft.references || [])];
  const known = new Set(references.map(identity));
  for (const item of items) {
    const key = identity(item);
    if (!known.has(key)) references.push(item);
    known.add(key);
  }
  return { body, references };
}

const normalizeBreaks = text => text.replace(/\r\n?/g, '\n');
const quotedText = text => /^“.*”$/su.test(text) ? text : '“' + text + '”';

export function evidenceInPlace(body, text, action) {
  const content = '\n' + normalizeBreaks(body) + '\n';
  const block = '\n' + normalizeBreaks(action === 'quote' ? quotedText(text) : text) + '\n';
  if (action === 'quote') return content.includes(block);
  return action === 'lead' ? content.startsWith(block) : content.endsWith(block);
}

// Match the complete cue at line boundaries. Keep the actual line endings
// and leave any occurrence embedded in a hand-written paragraph alone.
export function arrangeEvidence(draft, item, action) {
  if (!item || item.clipped || !item.text.trim() || evidenceInPlace(draft.body, item.text, action)) return null;
  const parts = draft.body.split(/(\r\n?|\n)/);
  const lines = normalizeBreaks(item.text).split('\n');
  const index = parts.findIndex((part, i) => i % 2 === 0 && part === lines[0]
    && lines.every((line, j) => line === parts[i + 2 * j]));
  let rest = draft.body;
  let block = item.text;
  if (index >= 0) {
    const end = index + 2 * lines.length - 1;
    const before = parts.slice(0, index).join('');
    const after = parts.slice(end).join('');
    block = parts.slice(index, end).join('');
    if (action === 'quote') return withSources(draft, [item], before + quotedText(block) + after);
    rest = after ? before + after.replace(/^(?:\r\n?|\n){1,2}/, '') : before.replace(/(?:\r\n?|\n){1,2}$/, '');
  }
  if (action === 'quote') block = quotedText(block);
  const separator = (parts[1] || '\n').repeat(2);
  const body = (action === 'lead' ? [block, rest] : [rest, block]).filter(Boolean).join(separator);
  return withSources(draft, [item], body);
}

const chapterTime = item => clock(item.start, true).replace(/\.000$/, '');

export function chapterLine(item) {
  return chapterTime(item) + '  ' + normalizeBreaks(item.text);
}

function chapterSource(item) {
  // Two people can say the same words. A new cut can move a quote, but it
  // must still come from the same original recording and source range.
  return JSON.stringify([item.kind, normalizeBreaks(item.text), item.source, item.sourceStart, item.sourceEnd, item.original]);
}

function isChapter(item) {
  return ['title', 'caption', 'quote'].includes(item.kind) && !isCover(item)
    && Number.isFinite(item.start) && item.start >= 0 && typeof item.text === 'string' && !!item.text.trim();
}

// Keep separators in odd slots. A subtitle can span several lines, including
// empty ones. Group only an exact block, preserving its original line endings.
function chapterParts(body, items) {
  const parts = body.split(/(\r\n?|\n)/);
  const blocks = new Map();
  for (const item of items) {
    if (!isChapter(item) || !/[\r\n]/.test(item.text)) continue;
    const lines = chapterLine(item).split('\n');
    if (!blocks.has(lines[0])) blocks.set(lines[0], []);
    blocks.get(lines[0]).push(lines);
  }
  if (!blocks.size) return parts;
  for (const candidates of blocks.values()) candidates.sort((a, b) => b.length - a.length);
  const grouped = [];
  for (let i = 0; i < parts.length; i += 2) {
    const match = blocks.get(parts[i])?.find(lines => lines.every((line, j) => line === parts[i + 2 * j]));
    const last = i + 2 * ((match?.length || 1) - 1);
    grouped.push(last === i ? parts[i] : parts.slice(i, last + 1).join(''));
    if (last + 1 < parts.length) grouped.push(parts[last + 1]);
    i = last;
  }
  return grouped;
}

function canRetime(item) {
  // Older quote records without a recording or range remain readable, but
  // matching their words alone cannot establish who spoke them.
  return item.kind !== 'quote' || (!item.clipped && typeof item.source === 'string' && item.source.trim() &&
    typeof item.original === 'string' && item.original.trim() &&
    Number.isFinite(item.sourceStart) && item.sourceStart >= 0 &&
    Number.isFinite(item.sourceEnd) && item.sourceEnd > item.sourceStart);
}

// Manual captions have no recording ID. Only compare a unique, exact preview
// interval. A retimed line or a different kind of cue is not a text correction.
function subtitleKey(item) {
  if (item.kind === 'quote') return JSON.stringify([item.kind, item.source, item.sourceStart, item.sourceEnd, item.original]);
  if (item.kind === 'caption' && Number.isFinite(item.start) && item.start >= 0 &&
      Number.isFinite(item.end) && item.end > item.start) return JSON.stringify([item.kind, item.start, item.end]);
  return null;
}

function* revisedSubtitles(references, evidence) {
  if (!references.length) return;
  const current = new Map();
  for (const item of evidence) {
    const key = subtitleKey(item);
    if (!key) continue;
    current.set(key, current.has(key) || !canRetime(item) ? null : item);
  }
  for (const item of references) {
    const next = current.get(subtitleKey(item));
    if (!next?.text?.trim() || !item.text?.trim() || !canRetime(item)) continue;
    if (normalizeBreaks(next.text.trim()) !== normalizeBreaks(item.text.trim())) yield [item, next];
  }
}

export function revisedQuoteTexts(references, evidence) {
  const revisions = new Map();
  for (const [item, next] of revisedSubtitles(references, evidence)) revisions.set(item, next.text);
  return revisions;
}

// Only an explicit subtitle review may advance the source records. Keep the
// original wording and timecodes in the same history entry as the old draft.
export function reviewedPublicationDraft(draft, cut, evidence, subtitlesChecked) {
  const { previousVersions, ...previous } = draft;
  const history = Array.isArray(previousVersions) ? previousVersions : [];
  const references = Array.isArray(draft.references) ? draft.references : [];
  const updates = new Map(revisedSubtitles(references, evidence));
  if (updates.size && !subtitlesChecked) return null;
  const next = { ...draft, reviewedCut: cut, previousVersions: [...history, previous] };
  if (updates.size) next.references = references.map(item => updates.get(item) ?? item);
  return next;
}

export function pendingChapters(body, changed, evidence) {
  if (!changed.length || !body) return [];
  const lines = new Set(chapterParts(body, [...changed, ...evidence]).map(normalizeBreaks));
  const old = changed.filter(item => isChapter(item) && lines.has(chapterLine(item)));
  if (!old.length) return [];
  // An end-only trim does not change the published time or wording.
  const available = new Set();
  const bySource = new Map();
  for (const item of evidence) {
    if (!isChapter(item) || item.clipped || !Number.isFinite(item.end) || item.end <= item.start) continue;
    const key = chapterSource(item);
    available.add(chapterTime(item) + key);
    bySource.set(key, bySource.has(key) ? null : item);
  }
  const pending = new Map();
  for (const item of old) {
    const line = chapterLine(item);
    const key = chapterSource(item);
    const knownSource = canRetime(item);
    if (knownSource && available.has(chapterTime(item) + key)) continue;
    const next = knownSource ? bySource.get(key) ?? null : null;
    const previous = pending.get(line);
    pending.set(line, { line, text: item.text, next: previous && previous.next !== next ? null : next });
  }
  // A swap of identical lines or a many-to-one move would erase entries
  // during deduplication. Leave those decisions to the editor.
  const targets = new Map();
  for (const row of pending.values()) {
    if (!row.next) continue;
    const target = chapterLine(row.next);
    const other = targets.get(target);
    if (other) other.next = null;
    if (other || pending.has(target)) row.next = null;
    targets.set(target, row);
  }
  return [...pending.values()];
}

export function applyChapterReview(draft, pending, action) {
  const fixes = new Map();
  for (const row of pending) {
    if (row.next ? action === 'retime' : action === 'untimed') fixes.set(row.line, row);
  }
  if (!fixes.size) return null;
  const references = (draft.references || []).filter(isChapter);
  const parts = chapterParts(draft.body, [...references, ...pending.map(row => row.next).filter(Boolean)]);
  const keys = parts.map(normalizeBreaks);
  const existing = new Set(keys);
  const times = new Map(references.map(item => [chapterLine(item), item.start]));
  const added = [];
  // Reorder only a contiguous run of generated entries that was retimed.
  // Keep the original line endings, whitespace and surrounding prose intact.
  for (let i = 0; i < parts.length;) {
    if (!times.has(keys[i])) { i += 2; continue; }
    const start = i;
    const entries = [];
    let retimed = false;
    while (i < parts.length && times.has(keys[i])) {
      const line = parts[i];
      const fix = fixes.get(keys[i]);
      if (!fix) entries.push({ line, time: times.get(keys[i]) });
      else if (!fix.next) entries.push({ line: line.slice(line.indexOf('  ') + 2) });
      else {
        retimed = true;
        const replacement = chapterLine(fix.next);
        if (!existing.has(replacement)) {
          entries.push({ line: chapterTime(fix.next) + line.slice(line.indexOf('  ')), time: fix.next.start });
          existing.add(replacement);
        }
        added.push(fix.next);
      }
      i += 2;
    }
    if (retimed) entries.sort((a, b) => a.time - b.time);
    for (let j = start; j < i; j += 2) {
      const line = entries[(j - start) / 2]?.line;
      parts[j] = line ?? '';
      if (line === undefined) {
        if (j + 1 < parts.length) parts[j + 1] = '';
        else if (j > 0) parts[j - 1] = '';
      }
    }
  }
  const body = parts.join('');
  return body === draft.body ? null : withSources(draft, added, body);
}

export function existingChapterLines(draft, items) {
  return new Set(chapterParts(draft.body, [...(draft.references || []), ...items]).map(normalizeBreaks));
}

export function appendChapters(draft, selection, items = selection) {
  const existing = existingChapterLines(draft, items);
  const added = [];
  for (const item of [...selection].sort((a, b) => a.start - b.start)) {
    if (item.clipped || existing.has(chapterLine(item))) continue;
    added.push(item);
    existing.add(chapterLine(item));
  }
  if (!added.length) return null;
  const chapters = added.map(chapterLine).join('\n');
  return withSources(draft, added, draft.body.trim() ? draft.body + '\n\n' + chapters : chapters);
}

// Keep the credit in the copy itself. Only the line explicitly marked 摄制｜
// belongs to this control, even after an excerpt was appended below it.
export function filmingCredit(body) {
  return body.match(/^摄制｜(.*)$/mu)?.[1] ?? '';
}

export function editFilmingCredit(body, value) {
  const match = /^摄制｜.*$/mu.exec(body);
  const line = value ? '摄制｜' + value : '';
  if (!match) return [body, line].filter(Boolean).join('\n\n');
  const before = body.slice(0, match.index);
  const after = body.slice(match.index + match[0].length);
  if (line) return before + line + after;
  return before ? before.replace(/\n{1,2}$/, '') + after : after.replace(/^\n{1,2}/, '');
}
