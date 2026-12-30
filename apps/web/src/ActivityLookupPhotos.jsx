import React from 'react';
import { Button, Select } from './ui';
import { activityRequest } from './activityAssetsApi';
import { articlePhotoPath } from './useArticlePhotoLookup';
import { request } from './services/request';
import { normalizeNewsPhoto } from './utils/newsPhotoSelection';
import { parseRecordId } from './utils/recordId';
import './ActivityLookupPhotos.css';

export async function readActivityPhotoMatches(projectId, assetId, { signal, headers }) {
  const result = await activityRequest(articlePhotoPath(projectId, assetId), { signal, headers });
  const row = result?.matches?.find(match => parseRecordId(match?.id) === assetId);
  const ids = ['ready', 'partial'].includes(row?.state) && Array.isArray(row.photoIds)
    ? [...new Set(row.photoIds.map(parseRecordId).filter(Boolean))] : [];
  return { ids, partial: row?.state === 'partial', pending: result?.pending || result?.state === 'pending' };
}

export async function readActivityMatchedPhotos(projectId, ids, { signal, headers, projection }) {
  const photos = new Map();
  for (let start = 0; start < ids.length; start += 200) {
    const photoIds = ids.slice(start, start + 200);
    const result = await request('/api/photos/station-items', {
      method: 'POST', data: { photoIds, projection }, headers, signal, cache: 'no-store',
    });
    if (!Array.isArray(result.items)) throw Error('无法核对本册照片，请重试');
    for (const row of result.items) {
      if (parseRecordId(row?.projectId) !== projectId || typeof row.url !== 'string' || !row.url.trim()) continue;
      const photo = normalizeNewsPhoto(row);
      if (photo) photos.set(parseRecordId(photo.id), photo);
    }
  }
  return ids.flatMap(id => photos.has(id) ? [photos.get(id)] : []);
}

export default function ActivityLookupPhotos({ albums, assetId, headers, attached, remaining, onPick, disabled }) {
  const [open, setOpen] = React.useState(false);
  const [chosenAlbum, setChosenAlbum] = React.useState(null);
  const [picked, setPicked] = React.useState(new Set());
  const [revision, refresh] = React.useReducer(value => value + 1, 0);
  const [result, setResult] = React.useState(null);
  const projectId = chosenAlbum || (albums.length === 1 ? albums[0].projectId : null);

  React.useEffect(() => {
    if (!open || !projectId) return;
    const controller = new AbortController();
    const options = { signal: controller.signal, headers };
    async function load() {
      const match = await readActivityPhotoMatches(projectId, assetId, options);
      const photos = match.ids.length ? await readActivityMatchedPhotos(projectId, match.ids, options) : [];
      if (!options.signal.aborted) setResult({ projectId, revision, ...match, photos });
    }
    load().catch(error => {
      if (!options.signal.aborted) setResult({ projectId, revision, error: error.message || '无法核对本册照片' });
    });
    return () => controller.abort();
  }, [open, projectId, assetId, headers, revision]);

  function reset() {
    setPicked(new Set());
    onPick(null);
  }

  const current = result?.projectId === projectId && result.revision === revision ? result : null;
  const photos = current?.photos || [];
  const availableIds = photos.map(photo => parseRecordId(photo.id)).filter(id => !attached.has(id));
  const already = photos.length - availableIds.length;
  const unpicked = availableIds.filter(id => !picked.has(id));
  const slots = Math.max(0, remaining - picked.size);

  function updatePicked(next) {
    setPicked(next);
    onPick({ projectId, ids: availableIds.filter(id => next.has(id)) });
  }

  function toggle(id) {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    updatePicked(next);
  }

  return <section className="activity-lookup-photo-options" aria-label="本册匹配照片">
    <Button size="small" disabled={disabled} aria-expanded={open} onClick={() => {
      if (open) reset();
      else setResult(null);
      setOpen(!open);
    }}>同时选用本册匹配照片</Button>
    {open && <>
      {albums.length > 1 && <Select className="activity-lookup-source" aria-label="匹配照片所在相册"
        disabled={disabled} value={projectId || ''} onChange={value => {
          reset(); setResult(null); setChosenAlbum(parseRecordId(value));
        }}>
        <option value="">选择相册</option>
        {albums.map(album => <option key={album.projectId} value={album.projectId}>{album.title}</option>)}
      </Select>}
      {projectId && (!current ? <p role="status">正在核对本册匹配照片…</p>
        : current.error ? <p role="alert">{current.error}</p>
        : photos.length ? <>
          <p className="activity-lookup-meta">匹配不代表已获刊用授权，发布前请核实。选用照片会加入写作材料，可在稿件中另行插入。</p>
          <p role="status">本册可用 {photos.length} 张{current.partial ? '（部分匹配）' : ''} · 已在写作材料 {already} 张 · 本次选用 {picked.size} 张</p>
          {availableIds.length > 0 && remaining > 0 && <div className="activity-lookup-actions">
            <Button size="small" disabled={disabled || !slots || !unpicked.length}
              onClick={() => updatePicked(new Set([...picked, ...unpicked.slice(0, slots)]))}>
              {slots && slots < unpicked.length ? `按顺序再选 ${slots} 张` : '全选可用配图'}
            </Button>
            <Button size="small" disabled={disabled || !picked.size} onClick={reset}>清空本次选用</Button>
          </div>}
          <ol className="activity-lookup-photo-picks">
            {photos.map((photo, index) => {
              const id = parseRecordId(photo.id);
              const added = attached.has(id);
              const label = photo.originalFilename || `照片 #${id}`;
              return <li key={id}><label>
                <input type="checkbox" checked={added || picked.has(id)}
                  disabled={disabled || added || (!picked.has(id) && !slots)}
                  onChange={() => toggle(id)} />
                <img src={photo.thumbUrl} alt="" loading="lazy" />
                <span>{index + 1}. {label}{added && '（已在写作材料）'}</span>
              </label></li>;
            })}
          </ol>
          {picked.size >= remaining && <p role="status">已达稿件配图上限</p>}
        </> : <p role="status">{current.pending ? '本册配图仍在核对，可稍后刷新。' : '暂无可用匹配。可在报道阅读页查找本册配图。'}</p>)}
      {current && (!photos.length || current.partial) && <Button size="small" disabled={disabled} onClick={() => {
        reset(); refresh();
      }}>刷新本册匹配</Button>}
    </>}
  </section>;
}
