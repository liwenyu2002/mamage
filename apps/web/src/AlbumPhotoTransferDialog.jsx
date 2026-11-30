import React from 'react';
import { Copy, FolderInput, Search, Scissors } from 'lucide-react';
import { Button, Modal, Spin, Toast } from './ui';
import { albumPhotoTransferError, listAlbumPhotoTransferTargets, submitAlbumPhotoTransfer } from './services/photoAlbumTransferService';
import './AlbumPhotoTransferDialog.css';

export default function AlbumPhotoTransferDialog({
  photoIds, unitId, allowMove = false, ignoredCount = 0, onClose, onComplete,
}) {
  const [mode, setMode] = React.useState('copy');
  const [albums, setAlbums] = React.useState(null);
  const [targetId, setTargetId] = React.useState(null);
  const [query, setQuery] = React.useState('');
  const [loadError, setLoadError] = React.useState('');
  const [submitError, setSubmitError] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const submitLock = React.useRef(false);
  const searchId = React.useId();
  const radioGroup = React.useId();
  const count = photoIds.length;
  const title = allowMove ? '转到相册' : '复制到相册';
  const target = albums?.find(album => album.id === targetId);

  React.useEffect(() => {
    const controller = new AbortController();
    setAlbums(null);
    setLoadError('');
    listAlbumPhotoTransferTargets({ photoIds, unitId, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const next = result.albums || [];
      setAlbums(next);
      setTargetId(id => next.some(album => album.id === id) ? id : null);
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(albumPhotoTransferError(error));
    });
    return () => controller.abort();
  }, [photoIds, unitId, retry]);

  const term = query.trim().toLocaleLowerCase();
  const filtered = (albums || []).filter(album =>
    [album.name, album.unitName, album.date].some(value => value?.toLocaleLowerCase().includes(term)));
  const selectMode = next => { setMode(next); setSubmitError(''); };
  async function submit() {
    if (submitLock.current || !target) return;
    submitLock.current = true;
    setBusy(true);
    setSubmitError('');
    let result;
    try {
      result = await submitAlbumPhotoTransfer({ photoIds, unitId, mode, targetProjectId: target.id });
    } catch (error) {
      setSubmitError(albumPhotoTransferError(error));
      if (error?.message === 'ALBUM_TRANSFER_TARGET_UNAVAILABLE') setRetry(n => n + 1);
      return;
    } finally {
      setBusy(false);
      submitLock.current = false;
    }
    Toast.success(`已${mode === 'move' ? '移动' : '复制'} ${result.photoIds.length} 张照片到「${target.name}」`);
    onClose();
    onComplete?.(result);
  }

  return <Modal visible title={title} className="album-photo-transfer"
    closable={!busy} onCancel={onClose}
    footer={<>
      <Button type="tertiary" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="primary" loading={busy} disabled={busy || !target || !albums} onClick={submit}>
        {mode === 'move' ? '移动' : '复制'} {count} 张照片
      </Button>
    </>}>
    <div className="album-photo-transfer__summary">
      <div><strong>{count} 张照片</strong>
        {ignoredCount > 0 && <div className="album-photo-transfer__meta">不含 {ignoredCount} 个视频或未入库项目</div>}
      </div>
      {allowMove && <div className="album-photo-transfer__modes" role="group" aria-label="操作方式">
        <button type="button" disabled={busy} aria-pressed={mode === 'copy'} onClick={() => selectMode('copy')}><Copy size={15} aria-hidden="true" />复制</button>
        <button type="button" disabled={busy} aria-pressed={mode === 'move'} onClick={() => selectMode('move')}><Scissors size={15} aria-hidden="true" />移动</button>
      </div>}
    </div>
    {mode === 'move' && <p className="album-photo-transfer__notice">移动后，原相册不再保留这些照片。</p>}
    <label className="album-photo-transfer__label" htmlFor={searchId}>目标相册</label>
    <div className="album-photo-transfer__search">
      <Search size={17} aria-hidden="true" />
      <input id={searchId} type="search" placeholder="搜索相册或部门" aria-label="搜索相册或部门"
        value={query} disabled={busy} onChange={event => setQuery(event.target.value)} />
    </div>
    {loadError ? <div className="album-photo-transfer__state" role="alert">
      <span>{loadError}</span><Button type="tertiary" size="small" onClick={() => setRetry(n => n + 1)}>重试</Button>
    </div> : albums === null ? <div className="album-photo-transfer__state" role="status"><Spin size="small" />正在加载相册</div>
      : filtered.length === 0 ? <div className="album-photo-transfer__state">{term ? '没有找到匹配的相册' : '没有其他可写入的相册'}</div>
        : <div className="album-photo-transfer__list" role="group" aria-label="可写入的相册">
          {filtered.map(album => <label className="album-photo-transfer__album" key={album.id}>
            <input type="radio" name={radioGroup} checked={album.id === targetId} disabled={busy} onChange={() => {
              setTargetId(album.id); setSubmitError('');
            }} />
            <FolderInput size={18} aria-hidden="true" />
            <span className="album-photo-transfer__name">
              <strong>{album.name}</strong>
              <span className="album-photo-transfer__meta">{[album.unitName, album.date].filter(Boolean).join(' · ')}</span>
            </span>
            {album.shared && <span className="album-photo-transfer__shared">共同编辑</span>}
          </label>)}
        </div>}
    {target && <div className="album-photo-transfer__chosen">已选：{target.name}</div>}
    {submitError && <div className="album-photo-transfer__error" role="alert">{submitError}</div>}
  </Modal>;
}
