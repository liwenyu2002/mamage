import React from 'react';
import { Button, Toast } from './ui';
import { ExcerptDialog } from './NewsExcerpt';
import VideoActivityExcerpt from './VideoActivityExcerpt';

function sourceLabel({ name, originName, edition }) {
  return [name, edition, originName && originName !== name && `来自${originName}编辑台`].filter(Boolean).join(' · ');
}

function version(source) {
  const timestamp = source.savedAt || source.takenAt;
  const label = sourceLabel(source);
  if (!timestamp) return source.edition ? `${label} · 本机保存` : label;
  return [label, source.savedAt ? '本机保存' : '转入', new Date(timestamp).toLocaleString('zh-CN', { hour12: false })].join(' · ');
}

export default function VideoManuscriptSource({ userId, workspaceId, incoming, activityIntent, onAppend }) {
  const [dialog, setDialog] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const open = async () => {
    setLoading(true);
    try {
      const { currentVideoSources } = await import(/* webpackChunkName: "video-manuscripts" */ './utils/videoManuscripts');
      if (!mounted.current) return;
      const options = currentVideoSources(userId, workspaceId);
      if (options.length) setDialog({ options, index: 0, currentVideoSources, revision: 0 });
      else Toast.info('当前小组还没有可摘录的本机稿件');
    } catch {
      if (mounted.current) Toast.warning('暂时无法读取本机稿件，请重试');
    } finally { if (mounted.current) setLoading(false); }
  };
  const current = dialog?.options[dialog.index];
  function append(text) {
    if (dialog.currentVideoSources) {
      const options = dialog.currentVideoSources(userId, workspaceId);
      const index = options.findIndex(item => item.id === current.id);
      const latest = options[index];
      if (!latest || latest.title !== current.title || latest.body !== current.body || latest.editAt !== current.editAt) {
        setDialog(latest ? { ...dialog, options, index, revision: dialog.revision + 1 } : null);
        Toast.warning(latest ? '本机稿件已更新，请从新版本重新选段' : '本机稿件已移除，请重新选择');
        return false;
      }
    }
    return onAppend({ text, sourceTitle: current.title, sourceVersion: version(current) });
  }

  return <div className="ve-manuscript-source">
    {incoming?.text && <Button size="small" onClick={() => setDialog({
      options: [{ ...incoming, body: incoming.text }], index: 0,
    })}>从来稿选段</Button>}
    <Button size="small" theme="borderless" loading={loading} onClick={open}>从本机稿件选段</Button>
    {userId && workspaceId !== undefined && <VideoActivityExcerpt activityIntent={activityIntent} onAppend={onAppend} />}
    {current && <ExcerptDialog key={`${dialog.index}:${dialog.revision || 0}`} label="选段写视频文案"
      original={{ ...current, label: sourceLabel(current) }}
      replaceLabel="追加到文案" onClose={() => setDialog(null)} onUse={append}>
      {dialog.options.length > 1 && <select className="ve-manuscript-select" aria-label="选择本机稿件" value={dialog.index}
        onChange={event => setDialog({ ...dialog, index: Number(event.target.value) })}>
        {dialog.options.map((source, i) => <option key={i} value={i}>
          {sourceLabel(source)} · {source.title || source.body.slice(0, 36)}
        </option>)}
      </select>}
    </ExcerptDialog>}
  </div>;
}
