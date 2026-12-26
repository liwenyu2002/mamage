import React from 'react';
import { Modal } from '../ui';
import { searchPhotos } from '../services/photoQueryService';
import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { pickerPhoto } from './pickerPhoto';
import PhotoChoice from './PhotoChoice';
import PhotoAlbumLink from '../PhotoAlbumLink';
import { PhotoFieldLabel } from '../PhotoFieldLabel';
import { listLayoutPhotos } from './docModel';
import { indexLayoutPhotos, selectSlotPhotos, slotPhotoSource } from './selectSlotPhotos.mjs';

export default function AIImageFillModal({ visible, ...props }) {
  return visible ? <ImageFill {...props} /> : null;
}

const emptySelection = { rows: {}, usedSources: new Set() };

function ImageFill({ onClose, slots, headers, doc, onApply }) {
  const [{ rows: results, usedSources }, setSelection] = React.useState(emptySelection);
  const inLayout = React.useMemo(() => indexLayoutPhotos(listLayoutPhotos(doc), window.location.origin), [doc]);
  const [loading, setLoading] = React.useState(true);
  const [applying, setApplying] = React.useState(false);
  const active = React.useRef(null);
  const load = React.useCallback(async (pending, signal) => {
    setLoading(true);
    const slotCounts = new Map();
    for (const { semantic } of pending) slotCounts.set(semantic, (slotCounts.get(semantic) || 0) + 1);
    try {
      const responses = await mapConcurrent([...slotCounts], 4, async ([semantic, count]) => {
        try {
          const data = await searchPhotos({ q: semantic + ' 推荐', mediaType: 'image', pageSize: Math.max(6, count), headers, signal });
          return [semantic, { items: (data.list || []).map(photo => pickerPhoto(photo)).filter(Boolean), hint: data.search?.relaxedHint }];
        } catch {
          return [semantic, { items: [], failed: true }];
        }
      }, signal);
      if (signal.aborted) return;
      const byQuery = new Map(responses);
      setSelection(previous => {
        const next = { ...previous.rows };
        const used = new Set(previous.usedSources);
        for (const { items } of byQuery.values()) {
          for (const photo of items) if (inLayout(photo)) used.add(slotPhotoSource(photo));
        }
        const picks = selectSlotPhotos(pending, byQuery, previous.rows, used);
        for (const slot of pending) {
          const response = byQuery.get(slot.semantic);
          const selectedId = picks.get(slot.uid);
          const order = photo => photo.id === selectedId ? 0 : used.has(slotPhotoSource(photo)) ? 2 : 1;
          const items = [...response.items].sort((a, b) => order(a) - order(b));
          next[slot.uid] = { ...response, items, selectedId, skipped: false };
        }
        return { rows: next, usedSources: used };
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [headers, inLayout]);
  React.useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    setSelection(emptySelection);
    load(slots, controller.signal);
    return () => controller.abort();
  }, [slots, load]);

  const update = (uid, fields) => {
    if (!applying) setSelection(previous => ({
      ...previous, rows: { ...previous.rows, [uid]: { ...previous.rows[uid], ...fields } },
    }));
  };
  const failed = slots.filter(slot => results[slot.uid]?.failed);
  const picks = slots.map(({ uid }) => ({ uid, item: selectedPhoto(results[uid]) })).filter(pick => pick.item);

  return <Modal visible title="AI 配图" onCancel={onClose} footer={null} width={720}>
    <div className="aif-intro">默认避开稿中已用的照片，为各图位选择不同来源的候选。可手动复用或跳过。</div>
    {loading && <div className="ppk-empty" role="status">正在检索候选照片…</div>}
    {slots.map(slot => results[slot.uid] && <ImageSlot key={slot.uid} slot={slot} row={results[slot.uid]}
      usedSources={usedSources} onChange={update} />)}
    <div className="aif-actions">
      {failed.length > 0 && <button type="button" className="tpl-btn" disabled={loading || applying}
        onClick={() => load(failed, active.current.signal)}>
        重试 {failed.length} 个图位</button>}
      <button type="button" className="tpl-btn is-primary" disabled={loading || applying || !picks.length}
        onClick={async () => {
          setApplying(true);
          try { if (await onApply(picks)) onClose(); }
          finally { setApplying(false); }
        }}>{applying ? '正在核对所选照片…' : `替换 ${picks.length} 张占位图`}</button>
    </div>
  </Modal>;
}

function selectedPhoto(row) {
  return row && !row.skipped ? row.items.find(photo => photo.id === row.selectedId) : null;
}

function ImageSlot({ slot, row, usedSources, onChange }) {
  const [expanded, setExpanded] = React.useState(false);
  const representatives = new Map();
  for (const photo of row.items) {
    const key = slotPhotoSource(photo);
    if (!representatives.has(key) || photo.id === row.selectedId) representatives.set(key, photo);
  }
  const copies = row.items.length - representatives.size;
  const selected = selectedPhoto(row);
  const items = expanded ? row.items : [...representatives.values()];
  return <div className="aif-slot">
    <div className="aif-slot-head">
      <span className="aif-slot-name">{slot.semantic}</span>
      {row.hint && <span className="aif-slot-hint">{row.hint}</span>}
      {row.items.length > 0 && <button type="button" className={`aif-skip${row.skipped ? ' is-on' : ''}`}
        aria-pressed={row.skipped} onClick={() => onChange(slot.uid, { skipped: !row.skipped })}>{row.skipped ? '已跳过' : '跳过此图'}</button>}
    </div>
    {row.items.length > 0 ? <>
      <div className="aif-cands">
        {items.map(photo => <PhotoChoice key={photo.id} item={photo}
          selected={!row.skipped && row.selectedId === photo.id} used={usedSources.has(slotPhotoSource(photo))}
          onPick={item => onChange(slot.uid, { selectedId: item.id, skipped: false })} />)}
      </div>
      {selected && (selected.description || selected.projectId) && <details className="aif-source" key={selected.id}>
        <summary><PhotoFieldLabel name={selected.description ? '核对图注' : '查看来源'} source={selected.description && selected.descriptionSource} /></summary>
        {selected.description && <p>{selected.description}</p>}
        {selected.projectId && <PhotoAlbumLink projectId={selected.projectId} photoId={selected.id} target="_blank"
          rel="noopener noreferrer" title="在新标签页中打开来源相册">在相册中定位照片</PhotoAlbumLink>}
      </details>}
      {copies > 0 && <button type="button" className="aif-copies" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起同源副本' : `查看 ${copies} 张同源副本`}</button>}
      {!row.selectedId && !row.skipped && <div className="aif-none">这些照片或其副本已在稿中或其他图位使用，可点选复用。</div>}
    </> : <div className="aif-none">{row.failed ? '检索暂时失败' : '没有匹配照片，此图位保留。'}</div>}
  </div>;
}
