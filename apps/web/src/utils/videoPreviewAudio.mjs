export function sharesPreviewClock(clip, item, next, duration) {
  if (!item || item.overlap || next?.overlap || Number(item.clip.speed || 1) !== 1) return false;
  const start = Number(clip.timelineStart) || 0;
  const inPoint = Number(clip.inPoint ?? 0);
  const end = Math.min(duration, start + Number(clip.outPoint) - inPoint);
  return start >= item.start && end <= item.end &&
    Math.abs(inPoint - (start - item.start + Number(item.clip.inPoint ?? item.clip.start ?? 0))) < 0.001;
}
