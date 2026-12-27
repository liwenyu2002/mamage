import React from 'react';
import { CaptionsOff, Check, Download, FileDown, Redo2, Undo2 } from 'lucide-react';
import { Button, SegmentedControl } from './ui';
import { TransferManuscript } from './NewsIntake';
import { CancelArchive, useMediaArchive } from './useMediaArchive';
import { socialDeliveryText } from './utils/socialNote';

const views = [{ value: 'preview', label: '预览' }, { value: 'editor', label: '编辑' }];

function DeliveryButton({ note, userId, workspaceId, platform, disabled }) {
  const [task, start] = useMediaArchive(workspaceId, platform);
  const save = () => start(() => ({ ...socialDeliveryText(note), photos: note.photos, xhsPages: note.xhsPages, userId }));
  if (task) return <CancelArchive task={task} />;
  const missing = note.missingPhotoIds.length || note.xhsPagesInvalid;
  const empty = !note.body && !note.title && !note.photos.length && !note.xhsPages?.length;
  return <Button size="small" type="primary" icon={<Download size={15} />} disabled={!!missing || disabled || empty}
    title={missing ? '请先核对缺失的配图' : platform === 'weibo' ? '打包微博全文和有序配图' : '按顺序打包配图、标题和正文'}
    onClick={save}>下载图文包</Button>;
}

function WordButton({ onExport }) {
  const [state, setState] = React.useState('idle');
  React.useEffect(() => {
    if (state !== 'done') return;
    const timer = setTimeout(() => setState('idle'), 2200);
    return () => clearTimeout(timer);
  }, [state]);
  return <Button className="news-tool-secondary" size="small" loading={state === 'exporting'}
    icon={state === 'done' ? <Check size={16} /> : <FileDown size={16} />} title="导出 Word 文档"
    aria-label="导出 Word 文档" onClick={async () => {
      setState('exporting');
      setState(await onExport() ? 'done' : 'idle');
    }}><span aria-live="polite">{state === 'done' ? '已导出' : 'Word'}</span></Button>;
}

export default function NewsDocumentToolbar({
  content, note, photos, channel, home, userId, workspaceId, view, onView, busy, chars, onStep, onPendingTopic,
  imageArchive, showCaptionControl, onClearCaptions, onCopyTitle, onCopyBody, onTransfer, onWord, onCompose, onCheck, checking,
}) {
  const empty = !content.markdownText?.trim();
  const xhs = channel === 'xiaohongshu';
  return <div className="news-result-heading" data-social={note ? 'true' : undefined}>
    <div className="news-result-title"><h3>稿件</h3>
      <span>{chars} 字 · {content.manual || !content.sourceJobId ? '草稿' : '生成稿'}</span>
    </div>
    <div className="news-document-controls">
      <div className="news-view-controls">
      <div className="news-edit-history" aria-label="编辑撤销">
        <Button size="small" theme="borderless" icon={<Undo2 />} aria-label="撤销编辑" title="撤销上一次编辑，最多 10 次"
          disabled={busy || !content.history?.length} onClick={() => onStep('undo')} />
        <Button size="small" theme="borderless" icon={<Redo2 />} aria-label="重做编辑" title="重做编辑"
          disabled={busy || !content.redoHistory?.length} onClick={() => onStep('redo')} />
      </div>
      <SegmentedControl label="稿件视图" kind="tabs" value={view} options={views} onChange={onView} />
      </div>
      <div className="news-delivery-actions">
      {!note && view === 'editor' && (showCaptionControl || onClearCaptions) && <Button className="news-tool-secondary" size="small"
        theme="borderless" icon={<CaptionsOff size={16} />} aria-label="清空图题" title="移除当前稿件的所有图题"
        disabled={busy || !onClearCaptions} onClick={onClearCaptions}><span>清空图题</span></Button>}
      {xhs && <Button size="small" theme="borderless" disabled={!note.title} onClick={onCopyTitle}>复制标题</Button>}
      {onPendingTopic && <Button size="small" onClick={onPendingTopic} title="请先添加或清空正在输入的话题">话题待确认</Button>}
      <Button size="small" theme="borderless" onClick={onCopyBody} disabled={!!onPendingTopic || (note ? !note.body : empty)}
        aria-label={xhs ? '复制正文+话题' : undefined}>
        {xhs ? <>复制正文<span className="news-copy-label-long">+话题</span></> : note ? '复制全文' : '复制正文'}
      </Button>
      {onCheck && <Button size="small" theme="borderless" onClick={onCheck}
        aria-label="核对当前稿" loading={checking} disabled={busy || empty}>核对<span className="news-copy-label-long">当前稿</span></Button>}
      <TransferManuscript source={channel} home={home} content={content} photos={photos} note={note}
        disabled={busy || !!onPendingTopic || !!note?.missingPhotoIds?.length || note?.xhsPagesInvalid} onTransfer={onTransfer} />
      {imageArchive && (view !== 'preview' || channel !== 'wechat_article') && <CancelArchive task={imageArchive} />}
      {note && <DeliveryButton key={channel} note={note} userId={userId} workspaceId={workspaceId} platform={channel} disabled={!!onPendingTopic} />}
      {channel === 'wechat_article' && <Button size="small" type="primary" disabled={busy || empty}
        onClick={onCompose}>确认内容，选择样式</Button>}
      {!note && <WordButton key={channel} onExport={onWord} />}
      </div>
    </div>
  </div>;
}
