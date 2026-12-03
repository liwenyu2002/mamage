export function formatVideoSemanticTime(value, withMilliseconds = false) {
  const numeric = Number(value);
  const millis = Number.isFinite(numeric) ? Math.max(0, Math.round(numeric * 1000)) : 0;
  const whole = Math.floor(millis / 1000);
  const parts = [Math.floor(whole % 3600 / 60), whole % 60];
  if (whole >= 3600) parts.unshift(Math.floor(whole / 3600));
  const clock = parts.map(n => String(n).padStart(2, '0')).join(':');
  return withMilliseconds ? clock + '.' + String(millis % 1000).padStart(3, '0') : clock;
}

export function seekMediaTime(video, seconds) {
  if (!video || video.readyState < 1 || !Number.isFinite(seconds) || seconds < 0) return false;
  try {
    video.currentTime = Number.isFinite(video.duration) ? Math.min(seconds, video.duration) : seconds;
    return true;
  } catch { return false; }
}

export function seekToTranscriptEvidence(video, evidence) {
  if (evidence?.source === 'transcript') seekMediaTime(video, evidence.startSeconds);
}
