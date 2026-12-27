import React from 'react';
import { Archive, ArrowLeft, Check, Download, FolderInput, ListTree, MoreHorizontal, Trash2 } from 'lucide-react';
import './AlbumSelectionBar.css';

export default function AlbumSelectionBar({
  count, allSelected, onToggleAll, onDone, onTransfer, onDownload, onSelectOwn,
  onMoveSection, assigningSection, onDelete, deleteDisabled, onStore, onFunctions, functionsRef,
  doneLabel, toggleAllDisabled = false, hasUnloadedResults = false,
}) {
  const selectAllLabel = hasUnloadedResults ? '全选已加载' : '全选';
  const done = React.useRef(null);
  React.useLayoutEffect(() => { if (!doneLabel) done.current?.focus({ preventScroll: true }); }, [doneLabel]);
  const dense = Boolean(onTransfer && onStore && onDownload && onMoveSection);

  return <nav className="album-batch-bar" aria-label="相册底部操作" data-glass="readable">
    <div className="album-batch-summary">
      <span className="album-batch-count" role="status" aria-atomic="true">已选 <strong>{count}</strong> 项</span>
      <button type="button" aria-label={allSelected ? '取消全选' : undefined} disabled={toggleAllDisabled} onClick={onToggleAll}>{allSelected ? '清除' : selectAllLabel}</button>
      {onSelectOwn && <button type="button" aria-label="仅选我上传的" onClick={onSelectOwn}>选我的</button>}
      <button type="button" ref={done} onClick={onDone} aria-label={doneLabel || '完成选择'}>{doneLabel ? <ArrowLeft aria-hidden="true" /> : <Check aria-hidden="true" />}{doneLabel || '完成'}</button>
      {onFunctions && <button type="button" ref={functionsRef} onClick={onFunctions} aria-label="打开功能" aria-haspopup="dialog">
        <MoreHorizontal aria-hidden="true" />
      </button>}
    </div>
    <div className="album-batch-actions" data-dense={dense}>
      {onTransfer && <button type="button" className="album-batch-primary" disabled={!count} onClick={onTransfer}>
        <FolderInput aria-hidden="true" />转到相册
      </button>}
      {onStore && <button type="button" disabled={!count} onClick={onStore}><Archive aria-hidden="true" />存入中转站</button>}
      {onDownload && <button type="button" className={onTransfer ? undefined : 'album-batch-primary'}
        disabled={!count} onClick={onDownload} aria-label="直接下载"><Download aria-hidden="true" />下载</button>}
      {onMoveSection && <button type="button" disabled={!count || assigningSection} onClick={onMoveSection}>
        <ListTree aria-hidden="true" />移入环节
      </button>}
      {onDelete && <button type="button" className="album-batch-delete" disabled={!count || deleteDisabled}
        aria-label="删除所选内容" onClick={onDelete}><Trash2 aria-hidden="true" />删除</button>}
    </div>
  </nav>;
}
