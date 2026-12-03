import React from 'react';
import { createClientRequestId } from './utils/clientRequestId';
import { Copy, FolderInput, Search, Scissors } from 'lucide-react';
import { Button, Input, Modal, SegmentedControl, Spin, Toast } from './ui';
import { albumPhotoTransferError, listAlbumPhotoTransferTargets, submitAlbumPhotoTransfer } from './services/photoAlbumTransferService';
import { albumTransferBatch } from '../../server/lib/editor_shared/albumTransferBatch.mjs';
import PhotoTransferBatchSelect from './PhotoTransferBatchSelect';
import './AlbumPhotoTransferDialog.css';

const TRANSFER_MODES = [
  { value: 'copy', label: '复制', icon: <Copy size={15} aria-hidden="true" /> },
  { value: 'move', label: '移动', icon: <Scissors size={15} aria-hidden="true" /> },
];

export default function AlbumPhotoTransferDialog({
  photoIds, photoLabels = {}, unitId, allowMove = false, ignoredCount = 0, onClose, onComplete,
}) {
  const [mode, setMode] = React.useState('copy');
  const [listing, setListing] = React.useState(null);
  const [targetId, setTargetId] = React.useState(null);
  const [query, setQuery] = React.useState('');
  const [loadError, setLoadError] = React.useState('');
  const [submitError, setSubmitError] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const submitLock = React.useRef(false);
  const requests = React.useRef(new Map());
  const searchId = React.useId();
  const radioGroup = React.useId();
  const [batchStart, setBatchStart] = React.useState(0);
  const batchIds = React.useMemo(() => albumTransferBatch(photoIds, batchStart), [photoIds, batchStart]);
  const albums = listing?.albums ?? null;
  const availableIds = listing ? batchIds.filter(id => listing.available.has(id)) : batchIds;
  const skippedIds = listing ? batchIds.filter(id => !listing.available.has(id)) : [];
  const title = allowMove ? '转到相册' : '复制到相册';
  const target = albums?.find(album => album.id === targetId);

  React.useEffect(() => {
    const controller = new AbortController();
    setListing(null);
    setLoadError('');
    listAlbumPhotoTransferTargets({ photoIds: batchIds, unitId, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const next = result.albums || [];
      setListing({ albums: next, available: new Set(result.availablePhotoIds ?? batchIds) });
      setTargetId(id => next.some(album => album.id === id) ? id : null);
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(albumPhotoTransferError(error));
    });
    return () => controller.abort();
  }, [batchIds, unitId, retry]);

  const term = query.trim().toLocaleLowerCase();
  const filtered = (albums || []).filter(album =>
    [album.name, album.unitName, album.date].some(value => value?.toLocaleLowerCase().includes(term)));
  const selectMode = next => { setMode(next); setSubmitError(''); };
  async function submit() {
    if (submitLock.current || !target || !availableIds.length) return;
    submitLock.current = true;
    setBusy(true);
    setSubmitError('');
    let result;
    try {
      const key = JSON.stringify([unitId, mode, target.id, availableIds]);
      if (!requests.current.has(key)) requests.current.set(key, createClientRequestId());
      result = await submitAlbumPhotoTransfer({ photoIds: availableIds, unitId, mode, targetProjectId: target.id, clientRequestId: requests.current.get(key) });
    } catch (error) {
      setSubmitError(albumPhotoTransferError(error));
      if (['ALBUM_TRANSFER_TARGET_UNAVAILABLE', 'PHOTO_NOT_FOUND'].includes(error?.message)) setRetry(n => n + 1);
      return;
    } finally {
      setBusy(false);
      submitLock.current = false;
    }
    Toast.success(`已${mode === 'move' ? '移动' : '复制'} ${result.photoIds.length} 张照片到「${target.name}」`);
    onClose();
    onComplete?.({ ...result, sourcePhotoIds: availableIds });
  }

  return <Modal visible title={title} className="album-photo-transfer"
    closable={!busy} onCancel={onClose}
    footer={<>
      <Button type="tertiary" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="primary" loading={busy} disabled={busy || !target || !availableIds.length} onClick={submit}>
        {mode === 'move' ? '移动' : '复制'} {availableIds.length} 张照片
      </Button>
    </>}>
    <div className="album-photo-transfer__summary">
      <div><strong>{photoIds.length} 张照片</strong>
        {ignoredCount > 0 && <div className="album-photo-transfer__meta">不含 {ignoredCount} 个视频或未入库项目</div>}
      </div>
      {allowMove && <SegmentedControl className="album-photo-transfer__modes" compact label="操作方式"
        options={TRANSFER_MODES} value={mode} onChange={selectMode} disabled={busy} />}
    </div>
    {batchIds.length < photoIds.length && <label className="album-photo-transfer__batch">
      本次处理
      <PhotoTransferBatchSelect count={photoIds.length} label="选择转移批次" start={batchStart} disabled={busy}
        onSelect={start => {
          setTargetId(null);
          setListing(null);
          setSubmitError('');
          setBatchStart(start);
        }} />
      <span className="album-photo-transfer__meta">其余 {photoIds.length - batchIds.length} 张将保持选中</span>
    </label>}
    {skippedIds.length > 0 && <details className="album-photo-transfer__skipped">
      <summary>{skippedIds.length} 张已移除或无复制权限，本次跳过</summary>
      <ul>{skippedIds.map(id => <li key={id}>{photoLabels[id] || '照片'} · #{id}</li>)}</ul>
    </details>}
    {mode === 'move' && <p className="album-photo-transfer__notice">移动后，原相册不再保留这些照片。</p>}
    <label className="mamage-field-label" htmlFor={searchId}>目标相册</label>
    <Input id={searchId} type="search" prefix={<Search size={17} />} placeholder="搜索相册或部门"
      value={query} disabled={busy} onChange={setQuery} />
    {loadError ? <div className="album-photo-transfer__state" role="alert">
      <span>{loadError}</span><Button type="tertiary" size="small" onClick={() => setRetry(n => n + 1)}>重试</Button>
    </div> : albums === null ? <div className="album-photo-transfer__state" role="status"><Spin size="small" inline tip="正在加载相册" /></div>
      : !availableIds.length ? <div className="album-photo-transfer__state" role="status">
        <span>本批暂无可转移的照片</span><Button type="tertiary" size="small" onClick={() => setRetry(n => n + 1)}>重新检查</Button>
      </div> : filtered.length === 0 ? <div className="album-photo-transfer__state">{term ? '没有找到匹配的相册' : '没有其他可写入的相册'}</div>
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
