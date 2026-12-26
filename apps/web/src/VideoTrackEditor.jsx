import React from 'react';
import VideoEditorModal from './VideoEditorModal';
import { captionRange } from '../../server/lib/editor_shared/videoTimeline.mjs';

export default function VideoTrackEditor({ kind, clip, duration, onApply, onRemove, onClose }) {
  const transcript = kind === 'transcript';
  const caption = kind === 'caption';
  const range = caption ? captionRange(clip, duration) : null;
  const [start, setStart] = React.useState(String(caption ? range.start : clip.timelineStart || 0));
  const [end, setEnd] = React.useState(String(range?.end ?? ''));
  const [text, setText] = React.useState(clip.text || '');
  const [volume, setVolume] = React.useState(String(Math.round((clip.volume ?? 0.35) * 100)));
  const time = Number(start), finish = Number(end), level = Number(volume);
  const validStart = start !== '' && Number.isFinite(time) && time >= 0 && time < duration;
  const valid = transcript ? Boolean(text.trim()) : validStart && (caption ? text.trim() && finish > time && finish <= duration
    : volume !== '' && Number.isFinite(level) && level >= 0 && level <= 400);
  const label = transcript ? '原话字幕' : caption ? '字幕' : '背景音频';
  return <VideoEditorModal visible title={(transcript ? '校对' : '编辑') + label} okText="应用" width={400} onCancel={onClose}
    okButtonProps={{ disabled: !valid }} onOk={() => {
      if (!valid) return;
      if (transcript) { onApply({ text: text.trim() }); return; }
      onApply(caption ? { ...clip, at: time, start: time, end: finish, duration: finish - time, text: text.trim() }
        : { ...clip, timelineStart: time, volume: level / 100 });
    }}>
    <div className="ve-track-form">
      {(caption || transcript) && <label>字幕内容<textarea rows={2} value={text} onChange={event => setText(event.target.value)} /></label>}
      {transcript ? <>
        <label>原始转写<textarea rows={2} readOnly value={clip.originalText} /></label>
        <small>成片 {clip.start.toFixed(2)} 至 {clip.end.toFixed(2)} 秒，随片段裁切和变速调整。</small>
        {clip.clipped && <small>片段截断了这句原话，请校对字幕中实际保留的部分。</small>}
      </> : <>
        <label>开始时间（秒）<input type="number" min="0" max={duration} step="0.01" value={start} onChange={event => setStart(event.target.value)} /></label>
        {caption ? <label>结束时间（秒）<input type="number" min={start} max={duration} step="0.01" value={end} onChange={event => setEnd(event.target.value)} /></label>
          : <label>音量（%）<input type="number" min="0" max="400" value={volume} onChange={event => setVolume(event.target.value)} /></label>}
      </>}
      {!valid && <small role="status">{transcript ? '请填写字幕内容' : !validStart ? '开始时间须在主视频时间线内' : caption ? '请填写字幕，结束时间须晚于开始时间且不超过片尾' : '音量范围为 0 至 400%'}</small>}
      <button type="button" className="ve-track-remove" onClick={onRemove}>删除{label}</button>
    </div>
  </VideoEditorModal>;
}
