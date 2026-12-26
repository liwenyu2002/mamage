import { hasCueRange } from './videoEvidence.mjs';

export function clamp(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : min;
}

const canvasPresets = {
  '16:9': [1920, 1080],
  '9:16': [1080, 1920],
  '1:1': [1080, 1080],
  '4:3': [1440, 1080],
};

export function videoCanvas(project, options = {}) {
  const ratio = options.aspectRatio || project.aspectRatio || project.canvas?.aspectRatio || '16:9';
  const [width, height] = Object.hasOwn(canvasPresets, ratio) ? canvasPresets[ratio] : canvasPresets['16:9'];
  return {
    width: 2 * Math.floor(clamp(options.width || project.canvas?.width || width, 320, 3840) / 2),
    height: 2 * Math.floor(clamp(options.height || project.canvas?.height || height, 320, 3840) / 2),
    fps: clamp(options.fps || project.canvas?.fps || 25, 12, 60),
    ratio,
  };
}

export function clipFraming(clip) {
  const framing = clip?.framing;
  return {
    fit: framing?.fit === 'cover' ? 'cover' : 'contain',
    x: clamp(framing?.x ?? 0.5, 0, 1),
    y: clamp(framing?.y ?? 0.5, 0, 1),
  };
}

export function trackClips(project, kind) {
  const top = { video: 'clips', audio: 'audioClips', caption: 'captions' }[kind];
  if (Array.isArray(project?.[top])) return project[top];
  const tracks = Array.isArray(project?.tracks) ? project.tracks : [];
  const id = { video: 'V1', audio: 'A1', caption: 'T1' }[kind];
  const track = tracks.find(t => t?.id === id || kind === 'video' && t?.type === kind && t.primary)
    || tracks.find(t => t?.type === kind);
  return Array.isArray(track?.clips) ? track.clips : [];
}

export function clipDuration(clip) {
  const length = Number(clip?.outPoint ?? clip?.end) - Number(clip?.inPoint ?? clip?.start ?? 0);
  if (clip?.kind === 'blank') return Math.max(0.08, Number(clip.duration ?? length) || 0);
  return Math.max(0, length || 0) / clamp(clip?.speed || 1, 0.25, 4);
}

export function normalizeTransition(value) {
  const transition = String(value || '').trim().toLowerCase();
  return ['dissolve', 'fade', 'flash'].includes(transition) ? transition : 'cut';
}

function smoothStep(progress, span) {
  const t = clamp(progress / span, 0, 1);
  return t * t * (3 - 2 * t);
}

export function previewTransitionOpacity(transition, progress) {
  const p = clamp(progress, 0, 1);
  if (transition !== 'fade' && transition !== 'flash') return { incoming: p, solid: 0 };

  // FFmpeg fadeblack/fadewhite ease the outgoing and incoming shots over
  // different spans. The solid layer sits below the incoming shot in CSS.
  const outgoing = (1 - p) * (1 - smoothStep(p, 0.2));
  const incoming = p * smoothStep(p, 0.8);
  return { incoming, solid: incoming === 1 ? 1 : 1 - outgoing / (1 - incoming) };
}

export function buildOffsets(clips) {
  let end = 0, previousDuration = 0;
  return clips.map(clip => {
    const duration = clipDuration(clip);
    const proposed = normalizeTransition(clip.transition) === 'cut' ? 0 : Math.min(0.35, previousDuration / 2, duration / 2);
    const overlap = proposed >= 0.08 ? Number(proposed.toFixed(3)) : 0;
    const start = end - overlap;
    end = start + duration;
    previousDuration = duration;
    return { clip, start, end, duration, overlap };
  });
}

export function timelineDuration(clips) { return buildOffsets(clips).at(-1)?.end || 0; }

// Find the last starting item in an ordered timeline without scanning on every playback tick.
export function timelineItemIndex(items, time) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (items[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function clipSourceTime({ clip, start }, time) {
  const inPoint = Number(clip.inPoint ?? clip.start ?? 0);
  const outPoint = Number(clip.outPoint ?? clip.end);
  return clamp(inPoint + (time - start) * clamp(clip.speed || 1, 0.25, 4), inPoint, outPoint);
}

export function videoGain(clip, fallback = 1) {
  return clamp(clip.volume ?? fallback, 0, 4);
}

export const MIN_CAPTION_DURATION = 0.15;
const TAIL_CAPTION_DURATION = 1.5;
const CAPTION_END_ROUNDING = 0.005001;

export function isCaptionAtTail(time, duration) {
  return duration > 0 && Math.abs(Number(time) - duration) <= CAPTION_END_ROUNDING;
}

export function tailCaptionRange(duration, occupiedEnd = 0) {
  const start = Math.max(0, duration - TAIL_CAPTION_DURATION, occupiedEnd);
  if (duration <= 0 || duration - start + 1e-6 < Math.min(duration, MIN_CAPTION_DURATION)) return null;
  return { start, end: duration };
}

export function captionRange(caption, duration) {
  const requested = Number(caption.at ?? caption.start);
  if (isCaptionAtTail(requested, duration)) {
    return tailCaptionRange(duration);
  }
  const start = clamp(caption.at ?? caption.start, 0, duration);
  const end = clamp(caption.end ?? start + (Number(caption.duration) || 3.5), Math.min(start + MIN_CAPTION_DURATION, duration), duration);
  return { start, end };
}

export function transcriptCaptions(offsets) {
  const captions = [];
  for (const { clip, start } of offsets) {
    const cue = clip.transcriptCue;
    if (clip.kind === 'blank' || !hasCueRange(cue, Infinity) || typeof cue.text !== 'string' || !cue.text.trim()) continue;
    const inPoint = Number(clip.inPoint ?? clip.start ?? 0);
    const outPoint = Number(clip.outPoint ?? clip.end);
    const from = Math.max(inPoint, Number(cue.start));
    const to = Math.min(outPoint, Number(cue.end));
    if (!(to > from)) continue;
    const speed = clamp(clip.speed || 1, 0.25, 4);
    captions.push({
      clipId: clip.id,
      start: start + (from - inPoint) / speed,
      end: start + (to - inPoint) / speed,
      originalText: cue.text,
      clipped: from > Number(cue.start) || to < Number(cue.end),
      text: (typeof cue.correctedText === 'string' && cue.correctedText.trim()) || cue.text.trim(),
    });
  }
  return captions;
}

export function videoCaptionSegments(captions, spoken, duration) {
  const manual = captions.map(caption => ({ ...captionRange(caption, duration), text: caption.text }))
    .filter(caption => caption.start < caption.end && String(caption.text || '').trim());
  // A single subtitle track can show one cue at a time. Prefer selected speech,
  // then the incoming shot when speech overlaps. Manual cues keep their editor order.
  if (!spoken.length && manual.every((cue, index) => index === 0 || manual[index - 1].end <= cue.start)) return manual;
  const cues = [...spoken.slice().reverse(), ...manual];
  const times = [...new Set(cues.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
  const segments = [];
  for (let index = 0; index + 1 < times.length; index++) {
    const start = times[index], end = times[index + 1];
    const cue = cues.find(item => item.start <= start && start < item.end);
    if (!cue) continue;
    const last = segments.at(-1);
    if (last?.cue === cue && last.end === start) last.end = end;
    else segments.push({ cue, start, end, text: cue.text });
  }
  return segments;
}

export function renderLimitMessage(project) {
  for (const [track, label, limit] of [['video', '视频片段', 120], ['audio', '音频片段', 24], ['caption', '字幕', 500]]) {
    let count = trackClips(project, track).length;
    if (track === 'caption') {
      const spokenClips = trackClips(project, 'video').filter(clip => clip?.transcriptCue);
      count += transcriptCaptions(buildOffsets(spokenClips)).length;
    }
    if (count > limit) return `当前工程含 ${count} 个${label}，单次最多导出 ${limit} 个`;
  }
  return '';
}
