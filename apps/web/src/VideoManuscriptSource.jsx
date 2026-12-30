import React from 'react';
import { Button, Toast } from './ui';
import { ExcerptDialog } from './NewsExcerpt';
import PublishedReference from './PublishedReference';
import VideoActivityExcerpt from './VideoActivityExcerpt';
import { getToken, tabWorkspaceHeaders } from './services/sessionToken';
import { readVideoActivityAlbums, videoSourceAlbum } from './utils/videoActivitySources';

function sourceLabel({ name, originName, edition }) {
  return [name, edition, originName && originName !== name && `来自${originName}编辑台`].filter(Boolean).join(' · ');
}

function version(source) {
  const timestamp = source.savedAt || source.takenAt;
  const label = sourceLabel(source);
  if (!timestamp) return source.edition ? `${label} · 本机保存` : label;
  return [label, source.savedAt ? '本机保存' : '转入', new Date(timestamp).toLocaleString('zh-CN', { hour12: false })].join(' · ');
}

function SourceAlbumButton({ source, workspaceId, disabled, onLoad }) {
  const [loading, setLoading] = React.useState(false);
  const pending = React.useRef(null);
  const load = React.useRef(onLoad);
  React.useLayoutEffect(() => { load.current = disabled ? null : onLoad; }, [disabled, onLoad]);
  React.useLayoutEffect(() => () => pending.current?.abort(), []);

  async function importVideos() {
    if (pending.current || disabled) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const scope = tabWorkspaceHeaders(getToken());
      const changed = '账号或工作空间已变化，请重新打开来源报道';
      if (scope?.['x-mamage-unit-id'] !== String(workspaceId ?? 'legacy')) throw new Error(changed);
      const checkScope = () => {
        if (scope !== tabWorkspaceHeaders(getToken())) throw new Error(changed);
      };
      const albums = await readVideoActivityAlbums(source.eventId, controller.signal, source.assetId);
      if (controller.signal.aborted) return;
      checkScope();
      const matches = albums.filter(album => album.projectId === source.projectId);
      if (matches.length !== 1) throw new Error('无法确认报道的来源相册或环节');
      if (source.sectionId !== undefined && matches[0].sectionId !== source.sectionId) {
        throw new Error('报道的相册或环节关联已变化，请重新取用报道');
      }
      if (!load.current) return Toast.info('正在处理视频，请稍后重试');
      // The editor rechecks this exact binding before loading and merging the videos.
      await load.current(source.eventId, matches[0], { assetId: source.assetId, signal: controller.signal, checkScope });
    } catch (failure) {
      if (!controller.signal.aborted) Toast.warning(failure.message || '无法核对来源相册，请重试');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return <Button size="small" loading={loading} disabled={disabled} onClick={importVideos}>载入来源相册视频</Button>;
}

export default function VideoManuscriptSource({ userId, workspaceId, incoming, activityIntent, loadingActivityAlbum, onLoadActivityAlbum,
  publicationTitle, currentPublication, onAdoptTitle, onAppend }) {
  const sourceAlbum = videoSourceAlbum(activityIntent);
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
  const sourceTitle = typeof current?.title === 'string' ? current.title.replace(/\s*[\r\n]+\s*/g, ' ').trim() : '';

  function verifiedSource() {
    if (dialog.currentVideoSources) {
      const options = dialog.currentVideoSources(userId, workspaceId);
      const index = options.findIndex(item => item.id === current.id);
      const latest = options[index];
      if (!latest || latest.title !== current.title || latest.body !== current.body || latest.editAt !== current.editAt) {
        setDialog(latest ? { ...dialog, options, index, revision: dialog.revision + 1 } : null);
        Toast.warning(latest ? '本机稿件已更新，请从新版本重新选段' : '本机稿件已移除，请重新选择');
        return null;
      }
    }
    return current;
  }

  function append(text) {
    const source = verifiedSource();
    return source ? onAppend({ text, sourceTitle: source.title, sourceVersion: version(source) }) : false;
  }

  return <div className="ve-manuscript-source">
    {incoming?.text && <Button size="small" onClick={() => setDialog({
      options: [{ ...incoming, body: incoming.text }], index: 0,
    })}>从来稿选段</Button>}
    <Button size="small" theme="borderless" loading={loading} onClick={open}>从本机稿件选段</Button>
    {userId && workspaceId !== undefined && <>
      <VideoActivityExcerpt activityIntent={activityIntent} onAppend={onAppend} />
      {sourceAlbum?.projectId && onLoadActivityAlbum && <SourceAlbumButton
        key={`${sourceAlbum.eventId}:${sourceAlbum.assetId}:${sourceAlbum.projectId}:${sourceAlbum.sectionId}`} source={sourceAlbum}
        workspaceId={workspaceId} disabled={loadingActivityAlbum} onLoad={onLoadActivityAlbum} />}
      <PublishedReference receive userId={userId} workspaceId={workspaceId} disabled={loading || loadingActivityAlbum}
        current={currentPublication} appendLabel="追加到文案"
        onAppend={source => onAppend({
          text: source.body, sourceTitle: source.title, sourceUrl: source.url,
          sourceVersion: ['已发稿', source.platformName || source.platform, source.publishedOn].filter(Boolean).join(' · '),
        })} />
    </>}
    {current && <ExcerptDialog key={`${dialog.index}:${dialog.revision || 0}`} label="选段写视频文案"
      original={{ ...current, label: sourceLabel(current) }}
      replaceLabel="追加到文案" onClose={() => setDialog(null)} onUse={append}>
      {dialog.options.length > 1 && <select className="ve-manuscript-select" aria-label="选择本机稿件" value={dialog.index}
        onChange={event => setDialog({ ...dialog, index: Number(event.target.value) })}>
        {dialog.options.map((source, i) => <option key={i} value={i}>
          {sourceLabel(source)} · {source.title || source.body.slice(0, 36)}
        </option>)}
      </select>}
      {sourceTitle && onAdoptTitle && <Button size="small" className="ve-manuscript-adopt" disabled={sourceTitle === publicationTitle}
        onClick={() => { if (verifiedSource()) onAdoptTitle(sourceTitle); }}>
        {sourceTitle === publicationTitle ? '已采用来稿标题' : '采用来稿标题'}
      </Button>}
    </ExcerptDialog>}
  </div>;
}
