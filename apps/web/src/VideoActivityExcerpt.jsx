import React from 'react';
import { Button } from './ui';
import { ActivityLookup } from './activityDialogs';
import { ExcerptDialog } from './NewsExcerpt';
import { readVideoActivityAlbums, readVideoActivityReport, videoActivityReport } from './utils/videoActivitySources';

export default function VideoActivityExcerpt({ activityIntent, onAppend }) {
  const direct = videoActivityReport(activityIntent);
  const [lookup, setLookup] = React.useState(false);
  const [source, setSource] = React.useState(null);
  const [preview, setPreview] = React.useState(null);
  const [error, setError] = React.useState('');
  const pending = React.useRef(null);
  const append = React.useRef(onAppend);
  React.useLayoutEffect(() => { append.current = onAppend; }, [onAppend]);
  React.useLayoutEffect(() => () => pending.current?.abort(), []);
  const body = React.useMemo(() => {
    if (!preview) return '';
    // The archive stores paragraphs on single lines after the material header.
    const text = preview.text.replace(/\r\n/g, '\n');
    const header = /\n\n存档原文(?:（节选）)?\n/.exec(text);
    const content = header ? text.slice(header.index + header[0].length) : text;
    return content.split('\n').filter(line => line.trim() && line.trim() !== preview.url).join('\n\n');
  }, [preview]);

  React.useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    readVideoActivityReport(source, { signal: controller.signal }).then(report => {
      if (!controller.signal.aborted) setPreview(report);
    }, failure => {
      if (!controller.signal.aborted) setError(failure.message || '报道无法读取');
    });
    return () => controller.abort();
  }, [source]);

  function close() {
    pending.current?.abort();
    pending.current = null;
    setSource(null);
    setPreview(null);
    setError('');
  }

  async function confirm(text) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    try {
      const albums = await readVideoActivityAlbums(source.eventId, controller.signal);
      if (controller.signal.aborted) return;
      const latest = await readVideoActivityReport(source, { signal: controller.signal, version: preview.version });
      if (controller.signal.aborted) return;
      if (latest.unchanged !== true) {
        setPreview(latest);
        setError('报道已更新，请按新版本重新选择段落。');
        return;
      }
      const activity = {
        eventId: source.eventId, assetId: source.assetId, version: preview.version,
        albums: source.projectId ? albums.filter(album => album.projectId === source.projectId) : albums,
      };
      if (append.current({ text, sourceTitle: preview.title, sourceUrl: preview.url, activity }) !== false) {
        close();
        setLookup(false);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message || '报道或相册关系无法复核，请重试');
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return <>
    <Button size="small" theme="borderless" onClick={() => setLookup(true)}>从活动报道选段</Button>
    {direct && <Button size="small" onClick={() => setSource(direct)}>从带来的报道选段</Button>}
    {lookup && <ActivityLookup onClose={() => setLookup(false)}
      onPickReport={report => setSource(videoActivityReport(report))} />}
    {source && <ExcerptDialog key={`${source.eventId}:${source.assetId}:${preview?.version || ''}`}
      label="选段写视频文案" original={{ label: '活动报道', title: preview?.title, body }}
      replaceLabel="追加到文案" onClose={close} onUse={text => { void confirm(text); return false; }}>
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">正在加载已确认报道…</p>}
      {preview && <>
        <p>出处 · {preview.url}</p>
        <p role="status">{!preview.hasOriginal ? '未存原文，提供已确认摘要' : preview.partial ? '仅存部分原文' : '已确认存档原文'}
          {preview.stale && ' · 原文已更新，使用确认时的版本'}</p>
      </>}
    </ExcerptDialog>}
  </>;
}
