export function sharesPreviewClock(clip, item, next, duration) {
  if (!item || item.overlap || next?.overlap || Number(item.clip.speed || 1) !== 1) return false;
  const start = Number(clip.timelineStart) || 0;
  const inPoint = Number(clip.inPoint ?? 0);
  const end = Math.min(duration, start + Number(clip.outPoint) - inPoint);
  return start >= item.start && end <= item.end &&
    Math.abs(inPoint - (start - item.start + Number(item.clip.inPoint ?? item.clip.start ?? 0))) < 0.001;
}

const PRELOAD_SECONDS = 1;
const MAX_UPCOMING = 4;

// Keep every overlapping track, but only prime the nearest upcoming players.
export function previewAudioWindow(tracks, time, sharedKeys) {
  const items = [];
  let upcoming = 0;
  let sharedGain = 0;
  for (const track of tracks) {
    if (track.end <= time) continue;
    if (track.start > time + PRELOAD_SECONDS) break;
    const active = track.start <= time;
    if (sharedKeys.has(track.key)) {
      if (active) sharedGain += track.gain;
    } else if (active || upcoming < MAX_UPCOMING) {
      items.push(track);
      if (!active) upcoming++;
    }
  }
  return { items, sharedGain };
}
