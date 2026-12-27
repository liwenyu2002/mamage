import React from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2 } from 'lucide-react';
import { Button, Modal } from './ui';
import { isComposingKey } from './utils/keyboard';
import { paginateXhsCard } from './utils/xhsCardCanvas';
import { normalizeXhsPages } from './utils/xhsPages.mjs';
import { placeXhsCards, xhsCardRun } from './utils/xhsCardPlacement.mjs';
import { getPhotoId, getMediaThumbnail } from './utils/photoMedia';
import PhotoImage from './PhotoImage';
import './XhsCardEditor.css';

const themes = { paper: '纸白', blue: '钴蓝', ink: '墨色' };

const PhotoChoices = React.memo(function PhotoChoices({ photos, photoIds, change }) {
  return <div>
    <div className="xhs-card-label">拼图<small>已选 {photoIds.length} / 3</small></div>
    <div className="xhs-card-sources" role="group" aria-label="配图素材">
      {photos.map((photo, i) => {
        const id = getPhotoId(photo);
        if (!id) return null;
        const order = photoIds.indexOf(id);
        const selected = order >= 0;
        // A missing thumbnail can fall back to the original in normalized drafts.
        const src = getMediaThumbnail(photo);
        const thumb = src && src !== photo.url && src !== photo.fullUrl && !/[?&]original=1(?:[&#]|$)/.test(src);
        return <button key={id} type="button" aria-label={`配图素材 ${i + 1}`} aria-pressed={selected}
          disabled={!selected && photoIds.length >= 3}
          onClick={() => change({ photoIds: selected ? photoIds.filter(item => item !== id) : [...photoIds, id] })}>
          <PhotoImage src={thumb ? src : null} alt="" draggable={false} loading="lazy" decoding="async"
            unavailable={`素材 ${i + 1}`} />
          {selected && <span>{order + 1}</span>}
        </button>;
      })}
    </div>
  </div>;
});

function splitCard(card, previous) {
  if (!card.title.trim() && !card.body.trim() && !card.photoIds.length) return { pages: [] };
  try {
    const pages = paginateXhsCard(card, previous);
    if (!normalizeXhsPages(pages)) return { pages: [], error: '分页中有空白页，请检查换行和文字长度' };
    return { pages };
  } catch (error) {
    return { pages: [], error: error instanceof RangeError ? error.message : '无法分页，请检查文字内容' };
  }
}

export default function XhsCardEditor({ note, page, sequence, Preview, photos = note.photos || [], userId, workspaceId, referenceText,
  limit = 30, onApply, onClose }) {
  const editing = page?.kind === 'card';
  const [run] = React.useState(() => {
    if (!editing) return null;
    const { start, end, position } = xhsCardRun(sequence, page);
    return { previous: sequence.slice(start, end), position };
  });
  const [card, setCard] = React.useState(() => {
    if (run) {
      return { ...run.previous[0], body: run.previous.map(item => item.body).join('') };
    }
    const previous = note.xhsPages?.filter(item => item.kind === 'card').at(-1);
    return {
      kind: 'card', id: 'card-' + (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)),
      theme: previous?.theme || 'paper', title: previous ? '' : note.title || '', body: previous ? '' : note.text || '',
      photoIds: page?.kind === 'photo' ? [page.photoId] : [],
    };
  });
  const [position, setPosition] = React.useState(run?.position || 0);
  const [zoom, setZoom] = React.useState(false);
  const [applyError, setApplyError] = React.useState('');
  const draft = React.useDeferredValue(card);
  const { pages, error } = React.useMemo(() => splitCard(draft, run?.previous), [draft, run]);
  const index = Math.min(position, Math.max(0, pages.length - 1));
  const arranged = React.useMemo(() => placeXhsCards(sequence, page, pages), [sequence, page, pages]);
  const capacity = limit - arranged.length + pages.length;
  const warning = error || (pages.length > capacity ? `需要 ${pages.length} 页，当前还可用 ${capacity} 页` : '');
  const disabled = draft !== card || !pages.length || !!warning;

  const change = React.useCallback(fields => {
    setApplyError('');
    setCard(current => ({ ...current, ...fields }));
    if (!('body' in fields)) setPosition(0);
  }, []);
  const apply = async () => {
    if (disabled) return;
    setApplyError('');
    try {
      const result = await onApply(arranged, pages[editing ? index : 0]);
      if (typeof result === 'string') setApplyError(result);
    } catch {
      setApplyError('未能保存配图，请重试');
    }
  };

  // Keep the portal's shortcuts inside the dialog and leave native text undo intact.
  const handleKey = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (event.defaultPrevented || isComposingKey(event)) return;
      event.preventDefault();
      if (zoom) setZoom(false);
      else onClose();
    } else if ((event.ctrlKey || event.metaKey) && /^[zy]$/i.test(event.key)) {
      event.stopPropagation();
    }
  };

  return <div style={{ display: 'contents' }} onKeyDown={handleKey}>
    <Modal visible lockBackground maskClosable={false} title="设计配图" width={780} className="xhs-card-editor"
      onCancel={onClose} onOk={apply} okButtonProps={{ disabled }} okText={editing ? '保存修改' : '加入笔记'}>
      <div className="xhs-card-layout" data-zoom={zoom}>
        <div className="xhs-card-stage">
          <div className="xhs-card-sheet">
            {pages.length ? <Preview page={pages[index]} photos={photos} userId={userId} workspaceId={workspaceId}
              index={arranged.indexOf(pages[index])} total={arranged.length} alt={`配图预览 ${index + 1}`} />
              : <span>{error ? '暂时无法预览' : '输入文字即可预览'}</span>}
            {!!pages.length && <button type="button" className="xhs-card-zoom" aria-expanded={zoom}
              aria-label={zoom ? '缩小预览' : '放大预览'} title={zoom ? '缩小预览' : '放大预览'}
              onClick={() => setZoom(value => !value)}>
              {zoom ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>}
          </div>
          {pages.length > 1 && <div className="xhs-card-pager">
            <button type="button" aria-label="上一页" disabled={!index} onClick={() => setPosition(index - 1)}><ChevronLeft size={18} /></button>
            <span aria-live="polite">{index + 1} / {pages.length}</span>
            <button type="button" aria-label="下一页" disabled={index === pages.length - 1} onClick={() => setPosition(index + 1)}><ChevronRight size={18} /></button>
          </div>}
        </div>
        <div className="xhs-card-palette" role="group" aria-label="配图色彩">
          {Object.entries(themes).map(([theme, label]) => <button key={theme} type="button" data-theme={theme}
            aria-pressed={card.theme === theme} onClick={() => change({ theme })}>{label}</button>)}
        </div>
        <div className="xhs-card-fields">
          {run?.previous.length > 1 && <small>这 {run.previous.length} 页来自同一段文字，修改后会自动分页。</small>}
          <label>
            <span className="xhs-card-label">图上标题<small>{card.title.length} / 80</small></span>
            <textarea rows={1} aria-label="图上标题" value={card.title} placeholder="例如，周末校园观鸟"
              onChange={event => change({ title: event.target.value })} />
          </label>
          <div>
            <div className="xhs-card-label"><span>图上正文</span>
              {card.title.trim() && card.body && card.body === note.text &&
                <Button theme="borderless" size="small" onClick={() => change({ body: '' })}>只放标题</Button>}
              {referenceText?.trim() && !card.body.includes(referenceText) && <Button theme="borderless" size="small" title="追加到图上正文"
                onClick={() => change({ body: [card.body, referenceText].filter(Boolean).join('\n\n') })}>从材料取字</Button>}
              {!card.body && note.text?.trim() && referenceText !== note.text &&
                <Button theme="borderless" size="small" onClick={() => change({ body: note.text })}>用笔记正文</Button>}
            </div>
            <textarea rows={5} aria-label="图上正文" value={card.body} placeholder="时间、地点或活动详情，长文自动分页"
              onChange={event => change({ body: event.target.value })} />
          </div>
          {!!photos.length && <PhotoChoices photos={photos} photoIds={card.photoIds} change={change} />}
        </div>
      </div>
      {(warning || applyError) && <div role="alert" className="xhs-card-error">{warning || applyError}</div>}
    </Modal>
  </div>;
}
