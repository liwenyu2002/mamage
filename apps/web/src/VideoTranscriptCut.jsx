import React from 'react';
import { Modal } from './ui';
import VideoTranscript from './VideoTranscript';
import { seekMediaTime } from './utils/videoTime';
import { getVideoTranscript, hasCueRange } from '../../server/lib/editor_shared/videoEvidence.mjs';

export default function VideoTranscriptCut({ source, onClose, onInsert }) {
  const transcript = React.useMemo(() => {
    const full = getVideoTranscript(source.analysis);
    const segments = Array.isArray(full?.segments) ? full.segments : [];
    return { ...full, segments: segments.filter(cue => hasCueRange(cue, source.duration, 0.08) && typeof cue.text === 'string' && cue.text.trim()) };
  }, [source.analysis, source.duration]);
  const [selected, setSelected] = React.useState(null);
  const [mediaFailed, setMediaFailed] = React.useState(false);
  const [playbackNote, setPlaybackNote] = React.useState('');
  const player = React.useRef(null);
  const excerpt = React.useRef(null);
  const playExcerpt = (video, cue) => {
    if (!video || !cue || !seekMediaTime(video, Number(cue.start))) return;
    video.play().catch(error => {
      if (error.name !== 'AbortError' && player.current === video && excerpt.current === cue) setPlaybackNote('点播放器的播放键试听本段。');
    });
  };
  const preview = (_start, cue) => {
    setSelected(cue);
    setPlaybackNote('');
    excerpt.current = cue;
    playExcerpt(player.current, cue);
  };
  React.useEffect(() => {
    const video = player.current;
    if (!video || !selected) return undefined;
    let timer;
    const scheduleEnd = () => {
      clearTimeout(timer);
      if (video.paused || video.seeking || video.readyState < 2) return;
      if (excerpt.current !== selected) return;
      if (video.currentTime < Number(selected.start) - 0.12) {
        video.pause();
        setPlaybackNote('原片暂时无法跳播到这句，已保留选段。');
        return;
      }
      const remaining = Number(selected.end) - video.currentTime;
      if (remaining <= 0.01) video.pause();
      else timer = setTimeout(scheduleEnd, Math.max(16, remaining / video.playbackRate * 1000));
    };
    const events = ['playing', 'seeked', 'ratechange', 'timeupdate'];
    for (const event of events) video.addEventListener(event, scheduleEnd);
    scheduleEnd();
    return () => {
      clearTimeout(timer);
      for (const event of events) video.removeEventListener(event, scheduleEnd);
    };
  }, [selected, mediaFailed]);
  const clear = () => { player.current?.pause(); excerpt.current = null; setSelected(null); setPlaybackNote(''); };
  return <Modal visible title={source.name} width={690} onCancel={onClose} okText="加入时间线和原话字幕"
    okButtonProps={{ disabled: !selected }} onOk={() => { if (selected) onInsert(selected); }}>
    <div className="ve-transcript-cut">
      {source.url && !source.offline && !mediaFailed
        ? <video ref={player} controls playsInline preload="metadata" src={source.url} poster={source.thumbUrl || undefined}
          aria-label="原片试听" onError={() => setMediaFailed(true)}
          onLoadedMetadata={event => playExcerpt(event.currentTarget, excerpt.current)} onPlay={event => {
            const video = event.currentTarget, cue = excerpt.current;
            if (cue && (video.currentTime < cue.start || video.currentTime >= cue.end)) seekMediaTime(video, Number(cue.start));
          }} /> : <p role="status">原片暂时无法试听，可按已保存的转写选段。</p>}
      {playbackNote && !mediaFailed && <p role="status">{playbackNote}</p>}
      <VideoTranscript transcript={transcript} onSeek={preview} selected={selected} onClearSelection={clear} searchThreshold={1} />
      {!transcript.segments.length && <p role="status">这份转写没有可用于剪辑的起止时间。</p>}
      {selected && <p className="ve-transcript-choice" role="status">截取时长 {(Number(selected.end) - Number(selected.start)).toFixed(2)} 秒</p>}
    </div>
  </Modal>;
}
