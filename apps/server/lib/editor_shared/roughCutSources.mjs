import { cleanText, quotedPhrases, getVideoTranscript, compactTranscriptSegments } from './videoEvidence.mjs';
import { clamp } from './videoTimeline.mjs';

const MAX_SOURCES = 60;
const MAX_DURATION = 4 * 60 * 60;

function textList(items, count, length) {
  return Array.isArray(items) ? items.slice(0, count).map(item => cleanText(item, length)).filter(Boolean) : [];
}

function transcriptEvidence(analysis, duration, phrases) {
  const transcript = getVideoTranscript(analysis) || (Array.isArray(analysis.global?.spokenHighlights)
    ? { segments: analysis.global.spokenHighlights } : null);
  if (!transcript) return null;
  const coverage = transcript.coverage;
  return {
    status: cleanText(transcript.status, 24) || 'unknown',
    coverage: coverage ? {
      start: clamp(coverage.start, 0, duration), end: clamp(coverage.end, 0, duration),
      complete: coverage.complete === true, truncated: coverage.truncated === true,
    } : null,
    segments: compactTranscriptSegments(transcript, 8, duration, phrases),
  };
}

function compactTemporalSegments(input, max, duration) {
  const source = Array.isArray(input) ? input : [];
  const normalized = source.map((segment) => ({
    start: clamp(segment?.start, 0, duration),
    end: clamp(segment?.end, 0, duration),
    summary: cleanText(segment?.summary, 180),
    scene: cleanText(segment?.scene, 120),
    eventStage: cleanText(segment?.eventStage, 120),
    tags: textList(segment?.tags, 8, 32),
    keyObjects: textList(segment?.keyObjects, 6, 64),
    visibleText: textList(segment?.visibleText, 6, 120),
    actions: textList(segment?.actions, 4, 48),
    keyMoment: Boolean(segment?.keyMoment),
  })).filter((segment) => segment.end - segment.start >= 0.05);
  if (normalized.length <= max) return normalized;
  const selected = new Map();
  normalized.filter((segment) => segment.keyMoment).slice(0, Math.ceil(max / 2)).forEach((segment) => selected.set(`${segment.start}-${segment.end}`, segment));
  for (let index = 0; selected.size < max && index < max; index += 1) {
    const sourceIndex = Math.round((index / Math.max(1, max - 1)) * (normalized.length - 1));
    const segment = normalized[sourceIndex];
    selected.set(`${segment.start}-${segment.end}`, segment);
  }
  return Array.from(selected.values()).sort((left, right) => left.start - right.start).slice(0, max);
}

function compactAnalysis(analysis, duration, phrases) {
  if (!analysis || typeof analysis !== 'object') return null;
  const { coverage, global } = analysis;
  return {
    summary: cleanText(analysis.summary, 240),
    semanticStatus: cleanText(analysis.semanticStatus, 24),
    coverage: coverage ? {
      duration: clamp(coverage.duration, 0, MAX_DURATION),
      segmentCount: clamp(coverage.segmentCount, 0, 48),
      visualSegments: clamp(coverage.visualSegments, 0, 48),
    } : null,
    transcript: transcriptEvidence(analysis, duration, phrases),
    global: global ? {
      title: cleanText(global.title, 120), description: cleanText(global.description, 360),
      summary: cleanText(global.summary, 360),
      totalSemantic: cleanText(global.totalSemantic || global.detailedSummary, 1800),
      event: cleanText(global.event, 160), setting: cleanText(global.setting, 160),
      tags: textList(global.tags, 12, 32), keyEntities: textList(global.keyEntities, 12, 100),
      visibleText: textList(global.visibleText, 12, 120), searchTerms: textList(global.searchTerms, 20, 80),
      keyMoments: compactTemporalSegments(global.keyMoments, 8, duration),
    } : null,
    segments: compactTemporalSegments(analysis.segments, 12, duration),
    scenes: ranges(analysis.scenes, duration),
    silences: ranges(analysis.silences, duration),
  };
}

function ranges(input, duration) {
  return (Array.isArray(input) ? input : []).slice(0, 80).map(item => ({
    start: clamp(item?.start, 0, duration), end: clamp(item?.end, 0, duration),
  })).filter(range => range.end > range.start);
}

export function prepareRoughCutSources(input, brief) {
  const phrases = quotedPhrases(brief);
  const groups = new Map(), sources = [];
  let eligibleCount = 0;
  for (const item of Array.isArray(input) ? input : []) {
    const duration = clamp(item?.duration, 0, MAX_DURATION);
    if (duration <= 0.15) continue;
    const index = ++eligibleCount;
    const projectId = cleanText(item.projectId || item.productionProjectId, 120);
    const group = projectId || index;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ item, index, projectId, duration });
  }
  // Advance one clip per album each pass, so a large first album cannot consume all 60 slots.
  for (let offset = 0; sources.length < Math.min(eligibleCount, MAX_SOURCES); offset++) {
    for (const group of groups.values()) {
      const entry = group[offset];
      if (!entry) continue;
      const { item, index, projectId, duration } = entry;
      sources.push({
        id: cleanText(item.id, 120) || 'source-' + index,
        name: cleanText(item.name, 200) || '素材 ' + index,
        duration, projectId, projectName: cleanText(item.projectName || item.productionProjectName, 200),
        timelineSectionName: cleanText(item.timelineSectionName, 160), photographerName: cleanText(item.photographerName, 120),
        createdAt: cleanText(item.createdAt, 80), description: cleanText(item.description, 500),
        aiScore: item.aiScore != null && item.aiScore !== '' && Number.isFinite(Number(item.aiScore)) ? Number(item.aiScore) : null,
        aiQuality: cleanText(typeof item.aiQuality === 'object'
          ? [item.aiQuality?.tier, item.aiQuality?.reason].filter(Boolean).join(' · ') : item.aiQuality, 160),
        tags: textList(item.tags, 12, 40), analysis: compactAnalysis(item.analysis, duration, phrases),
      });
      if (sources.length === MAX_SOURCES) break;
    }
  }
  return { sources, eligibleCount };
}
