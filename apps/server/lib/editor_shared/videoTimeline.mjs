export function clamp(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : min;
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

export function captionRange(caption, duration) {
  const start = clamp(caption.at ?? caption.start, 0, duration);
  const end = clamp(caption.end ?? start + (Number(caption.duration) || 3.5), Math.min(start + 0.15, duration), duration);
  return { start, end };
}

export function renderLimitMessage(project) {
  for (const [track, label, limit] of [['video', '视频片段', 120], ['audio', '音频片段', 24], ['caption', '字幕', 500]]) {
    const count = trackClips(project, track).length;
    if (count > limit) return `当前工程含 ${count} 个${label}，单次最多导出 ${limit} 个`;
  }
  return '';
}
