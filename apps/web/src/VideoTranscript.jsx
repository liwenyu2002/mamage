import React from 'react';

import VideoTimeline from './VideoTimeline';
import { transcriptStatus } from './utils/videoAnalysis';

export default function VideoTranscript({ transcript, onSeek, selected, onClearSelection, searchThreshold = 8 }) {
  const [query, setQuery] = React.useState('');
  const [limit, setLimit] = React.useState(8);
  const segments = React.useMemo(() => (Array.isArray(transcript.segments) ? transcript.segments : [])
    .filter(item => typeof item?.text === 'string' && item.text.trim()), [transcript.segments]);
  const term = query.trim().toLowerCase();
  const matches = React.useMemo(() => term ? segments.filter(item => item.text.toLowerCase().includes(term)) : segments, [segments, term]);
  return <section className="viewer-video-semantic-section viewer-video-transcript-section" aria-label="声音转文字">
    <div className="viewer-video-transcript-head"><h4>声音转文字</h4><span>{transcriptStatus(transcript)}</span></div>
    {segments.length > searchThreshold && <input type="search" className="viewer-transcript-search" aria-label="查找转写内容"
      placeholder="查找转写内容" value={query} onChange={event => { setQuery(event.target.value); setLimit(8); onClearSelection?.(); }} />}
    {term && <p role="status" className="viewer-video-transcript-empty">{matches.length ? `找到 ${matches.length} 段` : '已转写内容中没有匹配片段'}</p>}
    <VideoTimeline items={matches.slice(0, limit)} className="viewer-video-transcript-list" onSeek={onSeek} selected={selected} />
    {matches.length > limit && <button type="button" className="viewer-video-transcript-toggle"
      onClick={() => setLimit(limit + 40)}>再看 {Math.min(40, matches.length - limit)} 段</button>}
    {limit > 8 && <button type="button" className="viewer-video-transcript-toggle" onClick={() => { setLimit(8); onClearSelection?.(); }}>收起转写</button>}
  </section>;
}
