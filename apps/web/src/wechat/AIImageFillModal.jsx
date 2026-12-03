import React from 'react';
import { Modal } from '../ui';
import { searchPhotos } from '../services/photoQueryService';
import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { pickerPhoto } from './pickerPhoto';

export default function AIImageFillModal({ visible, ...props }) {
  return visible ? <ImageFill {...props} /> : null;
}

function ImageFill({ onClose, slots, headers, onApply }) {
  const [results, setResults] = React.useState({});
  const [loading, setLoading] = React.useState(true);
  const active = React.useRef(null);
  const load = React.useCallback(async (pending, signal) => {
    setLoading(true);
    const queries = [...new Set(pending.map(slot => slot.semantic))];
    try {
      const responses = await mapConcurrent(queries, 4, async semantic => {
        try {
          const data = await searchPhotos({ q: semantic + ' 推荐', pageSize: 6, headers, signal });
          return [semantic, { items: (data.list || []).map(photo => pickerPhoto(photo)).filter(Boolean), hint: data.search?.relaxedHint }];
        } catch {
          return [semantic, { items: [], failed: true }];
        }
      }, signal);
      if (signal.aborted) return;
      const byQuery = new Map(responses);
      setResults(previous => {
        const next = { ...previous };
        const used = new Set(Object.values(previous).filter(slot => !slot.skipped).map(slot => slot.selectedId));
        for (const slot of pending) {
          const result = byQuery.get(slot.semantic);
          const selectedId = result.items.find(photo => !used.has(photo.id))?.id;
          if (selectedId) used.add(selectedId);
          next[slot.uid] = { ...result, selectedId, skipped: false };
        }
        return next;
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [headers]);
  React.useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    setResults({});
    load(slots, controller.signal);
    return () => controller.abort();
  }, [slots, load]);

  const update = (uid, fields) => setResults(previous => ({ ...previous, [uid]: { ...previous[uid], ...fields } }));
  const failed = slots.filter(slot => results[slot.uid]?.failed);
  const picks = slots.flatMap(({ uid }) => {
    const row = results[uid];
    const item = !row?.skipped && row?.items.find(photo => photo.id === row.selectedId);
    return item ? [{ uid, item }] : [];
  });

  return <Modal visible title="AI 配图" onCancel={onClose} footer={null} width={720}>
    <div className="aif-intro">按图位检索照片。可换选或跳过，确认后才会替换。</div>
    {loading && <div className="ppk-empty" role="status">正在检索候选照片…</div>}
    {slots.map(slot => {
      const row = results[slot.uid];
      if (!row) return null;
      return <div key={slot.uid} className="aif-slot">
        <div className="aif-slot-head">
          <span className="aif-slot-name">{slot.semantic}</span>
          {row.hint && <span className="aif-slot-hint">{row.hint}</span>}
          {row.items.length > 0 && <button type="button" className={`aif-skip${row.skipped ? ' is-on' : ''}`}
            aria-pressed={row.skipped} onClick={() => update(slot.uid, { skipped: !row.skipped })}>{row.skipped ? '已跳过' : '跳过此图'}</button>}
        </div>
        {row.items.length > 0 ? <>
          <div className="aif-cands">
            {row.items.map(it => <button key={it.id} type="button"
              className={`aif-cand${!row.skipped && row.selectedId === it.id ? ' is-selected' : ''}`}
              aria-pressed={!row.skipped && row.selectedId === it.id}
              onClick={() => update(slot.uid, { selectedId: it.id, skipped: false })}
              title={[it.description, it.projectTitle].filter(Boolean).join(' · ')}>
              <img src={it.thumbUrl} alt={it.description || `照片 ${it.id}`} loading="lazy" />
            </button>)}
          </div>
          {!row.selectedId && !row.skipped && <div className="aif-none">候选照片已用于其他图位，可点选复用。</div>}
        </> : <div className="aif-none">{row.failed ? '检索暂时失败' : '没有匹配照片，此图位保留。'}</div>}
      </div>;
    })}
    <div className="aif-actions">
      {failed.length > 0 && <button type="button" className="tpl-btn" disabled={loading}
        onClick={() => load(failed, active.current.signal)}>
        重试 {failed.length} 个图位</button>}
      <button type="button" className="tpl-btn is-primary" disabled={loading || !picks.length}
        onClick={() => { onApply(picks); onClose(); }}>替换 {picks.length} 张占位图</button>
    </div>
  </Modal>;
}
