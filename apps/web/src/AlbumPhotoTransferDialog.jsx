import React from 'react';
import { Check, CircleAlert, Copy, Scissors, Search } from 'lucide-react';
import { Button, Input, Modal, Spin } from './ui';
import { createClientRequestId } from './utils/clientRequestId';
import { albumPhotoTransferError, listAlbumPhotoTransferTargets, submitAlbumPhotoTransfer } from './services/photoAlbumTransferService';
import { albumTransferBatch } from '../../server/lib/editor_shared/albumTransferBatch.mjs';
import PhotoTransferBatchSelect from './PhotoTransferBatchSelect';
import { parseRecordId } from './utils/recordId';
import './AlbumPhotoTransferDialog.css';

const TRANSFER_MODES = [
  { value: 'copy', label: '复制', Icon: Copy },
  { value: 'move', label: '移动', Icon: Scissors },
];
const UNCONFIRMED_RECEIPT = '尚未收到完整的转存回执，可重试核对本次操作。';

function describeAlbums(albums) {
  const counts = new Map();
  const entries = albums.map(album => {
    const metadata = [album.shared && '共同编辑', album.unitName, album.date].filter(Boolean).join(' · ');
    const key = JSON.stringify([album.name, metadata]);
    counts.set(key, (counts.get(key) || 0) + 1);
    return { album, metadata, key };
  });
  return entries.map(({ album, metadata, key }) => ({
    ...album,
    description: [metadata, counts.get(key) > 1 && `相册 #${album.id}`].filter(Boolean).join(' · '),
  }));
}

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
  const [batchStart, setBatchStart] = React.useState(0);
  const submitLock = React.useRef(false);
  const requests = React.useRef(new Map());
  const feedbackRef = React.useRef(null);
  const searchId = React.useId();
  const destinationId = React.useId();
  const targetGroup = React.useId();
  const batchIds = React.useMemo(() => albumTransferBatch(photoIds, batchStart), [photoIds, batchStart]);
  const albums = listing?.albums ?? null;
  const availableIds = listing ? batchIds.filter(id => listing.available.has(id)) : [];
  const skippedIds = listing ? batchIds.filter(id => !listing.available.has(id)) : [];
  const isMove = mode === 'move';
  const action = isMove ? '移动' : '复制';
  const title = allowMove ? '转到相册' : '复制到相册';
  const target = albums?.find(album => album.id === targetId);

  React.useEffect(() => {
    const controller = new AbortController();
    setListing(null);
    setLoadError('');
    listAlbumPhotoTransferTargets({ photoIds: batchIds, unitId, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const next = describeAlbums(result.albums || []);
      setListing({ albums: next, available: new Set(result.availablePhotoIds ?? batchIds) });
      setTargetId(id => next.some(album => album.id === id) ? id : null);
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(albumPhotoTransferError(error));
    });
    return () => controller.abort();
  }, [batchIds, unitId, retry]);

  React.useLayoutEffect(() => {
    if (busy) feedbackRef.current?.focus({ preventScroll: true });
  }, [busy]);

  const term = query.trim().toLocaleLowerCase();
  const words = term.split(/\s+/);
  const filtered = (albums || []).filter(album => {
    const text = `${album.name} ${album.description}`.toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });

  const hasResults = filtered.length > 0 && availableIds.length > 0;

  function reloadTargets() {
    setListing(null);
    setLoadError('');
    setRetry(n => n + 1);
  }

  function recheckTargets() {
    document.getElementById(searchId)?.focus();
    reloadTargets();
  }

  async function submit(event) {
    if (submitLock.current || !target || !availableIds.length) return;
    const restoreFocus = event.detail === 0;
    submitLock.current = true;
    setBusy(true);
    setSubmitError('');
    let result;
    try {
      const key = JSON.stringify([unitId, mode, target.id, availableIds]);
      if (!requests.current.has(key)) requests.current.set(key, createClientRequestId());
      result = await submitAlbumPhotoTransfer({
        photoIds: availableIds, unitId, mode, targetProjectId: target.id, clientRequestId: requests.current.get(key),
      });
    } catch (error) {
      setSubmitError(error instanceof SyntaxError ? UNCONFIRMED_RECEIPT : albumPhotoTransferError(error));
      if (error?.message === 'ALBUM_TRANSFER_TARGET_UNAVAILABLE') setTargetId(null);
      if (['ALBUM_TRANSFER_TARGET_UNAVAILABLE', 'PHOTO_NOT_FOUND'].includes(error?.message)) reloadTargets();
      return;
    } finally {
      setBusy(false);
      submitLock.current = false;
    }
    const destinationIds = Array.isArray(result?.photoIds) ? result.photoIds.map(parseRecordId) : [];
    if (result?.mode !== mode || parseRecordId(result.targetProjectId) !== target.id ||
      destinationIds.length !== availableIds.length || destinationIds.includes(null) ||
      new Set(destinationIds).size !== destinationIds.length ||
      (isMove ? destinationIds.some((id, index) => id !== availableIds[index])
        : destinationIds.some(id => availableIds.includes(id)))) {
      setSubmitError(UNCONFIRMED_RECEIPT);
      return;
    }
    onClose();
    onComplete?.({ ...result, targetProjectId: target.id, photoIds: destinationIds, sourcePhotoIds: availableIds,
      targetName: target.name, targetDescription: target.description, skippedCount: skippedIds.length, unitId, restoreFocus });
  }

  return <Modal visible title={title} className="album-photo-transfer" lockBackground
    closable={!busy} onCancel={onClose}
    footer={<>
      <div className="album-photo-transfer__destination" id={destinationId}>
        {target ? <>
          <span className="album-photo-transfer__destination-label">{action}到</span>
          <strong>{target.name}</strong>
          {target.description && <span className="album-photo-transfer__meta">{target.description}</span>}
        </> : <span className="album-photo-transfer__meta">请选择目标相册</span>}
      </div>
      <div className="album-photo-transfer__feedback" ref={feedbackRef} tabIndex={-1}>
        {busy && <div role="status">正在{action} {availableIds.length} 张照片，请稍候…</div>}
        {submitError && <div className="album-photo-transfer__error" role="alert">{submitError}</div>}
      </div>
      <Button type="tertiary" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="primary" loading={busy} disabled={!target || !availableIds.length}
        aria-describedby={destinationId} onClick={submit}>{action} {availableIds.length} 张照片</Button>
    </>}>
    <div className="album-photo-transfer__summary">
      <strong>已选 {photoIds.length} 张照片</strong>
      {ignoredCount > 0 && <span className="album-photo-transfer__meta">不含 {ignoredCount} 个视频或未入库项目</span>}
    </div>
    {allowMove && <div className="album-photo-transfer__modes" role="group" aria-label="操作方式">
      {TRANSFER_MODES.map(({ value, label, Icon }) => <Button className="album-photo-transfer__mode" key={value}
        disabled={busy} aria-pressed={mode === value} icon={<Icon size={16} />} onClick={() => {
          setMode(value);
          setSubmitError('');
        }}>
        {label}{mode === value && <Check size={14} aria-hidden="true" />}
      </Button>)}
    </div>}
    <p className={`album-photo-transfer__effect${isMove ? ' is-move' : ''}`}>
      {isMove && <CircleAlert size={15} aria-hidden="true" />}
      {isMove ? '原相册将移除本次移动的照片。' : '原位置保留本次复制的照片。'}
    </p>
    {batchIds.length < photoIds.length && <div className="album-photo-transfer__batch">
      <span>本次处理</span>
      <PhotoTransferBatchSelect count={photoIds.length} label="选择转移批次" start={batchStart} disabled={busy}
        onSelect={start => {
          setTargetId(null);
          setListing(null);
          setSubmitError('');
          setBatchStart(start);
        }} />
      <span className="album-photo-transfer__meta">其余 {photoIds.length - batchIds.length} 张将保持选中</span>
    </div>}
    {skippedIds.length > 0 && <details className="album-photo-transfer__skipped">
      <summary>{skippedIds.length} 张已移除或无复制权限，本次跳过</summary>
      <ul>{skippedIds.map(id => <li key={id}>{photoLabels[id] || '照片'} · #{id}</li>)}</ul>
    </details>}

    <div className="album-photo-transfer__search-label">
      <label className="mamage-field-label" htmlFor={searchId}>目标相册</label>
      <span aria-live="polite">
        {hasResults && !busy && <span className="album-photo-transfer__meta">{filtered.length} 个相册</span>}
      </span>
    </div>
    <Input id={searchId} className="album-photo-transfer__search" type="search" prefix={<Search size={17} />}
      placeholder="搜索相册或部门" value={query} disabled={busy} onChange={setQuery} showClear={!busy}
      onClear={() => document.getElementById(searchId)?.focus()} />
    {loadError ? <div className="album-photo-transfer__state">
      <span role="alert">{loadError}</span><Button type="tertiary" onClick={recheckTargets}>重试</Button>
    </div> : albums === null ? <div className="album-photo-transfer__state" role="status"><Spin size="small" inline tip="正在加载相册" /></div>
      : !availableIds.length ? <div className="album-photo-transfer__state">
        <span role="status">本批暂无可转移的照片</span><Button type="tertiary" onClick={recheckTargets}>重新检查</Button>
      </div> : filtered.length === 0 ? <p className="album-photo-transfer__state" role="status">
        {term ? '没有找到匹配的相册' : '没有其他可写入的相册'}
      </p> : <fieldset className="album-photo-transfer__list" disabled={busy}>
        <legend className="album-photo-transfer__sr-only">可写入的相册</legend>
        {filtered.map(album => <label className="album-photo-transfer__album" key={album.id}>
          <input type="radio" name={targetGroup} checked={album.id === targetId} onChange={() => {
            setTargetId(album.id);
            setSubmitError('');
          }} />
          <span>
            <strong>{album.name}</strong>
            {album.description && <span className="album-photo-transfer__meta">{album.description}</span>}
          </span>
        </label>)}
      </fieldset>}
  </Modal>;
}
