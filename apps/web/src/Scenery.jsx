import React from 'react';
import { Button, Empty, SegmentedControl } from './ui';
import PhotoImage from './PhotoImage';
import { SearchSkeleton } from './SearchFeedback';
import { fetchSceneryPhotos } from './services/photoQueryService';
import './Scenery.css';

const galleryLayouts = [{ value: 'grid', label: '宫格' }, { value: 'masonry', label: '瀑布流' }];

export default function Scenery({ unitId, onPreview }) {
  const [galleryMode, setGalleryMode] = React.useState('masonry');
  const [state, setState] = React.useState({ list: [], loading: true, nextCursor: null });
  const [unavailable, setUnavailable] = React.useState(() => new Set());
  const requestRef = React.useRef(null);

  const load = React.useCallback(async before => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setState(old => ({ ...old, loading: true, error: null }));
    try {
      const result = await fetchSceneryPhotos({ before, unitId, signal: controller.signal });
      if (controller.signal.aborted) return;
      setState(old => ({
        list: before ? [...old.list, ...result.list] : result.list,
        nextCursor: result.nextCursor, loading: false
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      const denied = [401, 403].includes(Number(error.status));
      setState(old => ({
        list: denied ? [] : old.list,
        nextCursor: denied ? null : old.nextCursor,
        error: denied ? '当前账号无权查看这些照片。' : '暂时无法加载照片。',
        loading: false, denied
      }));
    }
  }, [unitId]);

  React.useEffect(() => {
    void load(null);
    return () => requestRef.current?.abort();
  }, [load]);

  const visiblePhotos = state.list.filter(photo => (photo.thumbUrl || photo.url) && !unavailable.has(photo.id));
  const unavailableCount = state.list.length - visiblePhotos.length;

  return (
    <section className="scenery-page" aria-labelledby="scenery-title" aria-busy={state.loading}>
      <div className="scenery-toolbar">
        <div>
          <h1 id="scenery-title">风景</h1>
          <p>系统标注为无人或无可见人脸的照片</p>
        </div>
        <SegmentedControl label="照片排列" compact value={galleryMode} options={galleryLayouts} onChange={setGalleryMode} />
      </div>
      {state.loading && !state.list.length && <SearchSkeleton />}
      <div className="scenery-gallery" data-layout={galleryMode}>
        {visiblePhotos.map(photo => {
          const title = photo.title || photo.projectName || '照片';
          return <button key={photo.id} type="button" className="scenery-photo" title={title}
            onClick={() => onPreview(photo)} aria-label={`预览${title}`}>
            <PhotoImage src={photo.thumbUrl || photo.url} fallbackSrc={photo.url} alt={title} loading="lazy" decoding="async"
              onUnavailable={() => setUnavailable(ids => ids.has(photo.id) ? ids : new Set([...ids, photo.id]))} />
          </button>;
        })}
      </div>
      {unavailableCount > 0 && <p className="scenery-unavailable" role="status">{unavailableCount} 张照片暂时无法显示</p>}
      {state.error ? <div className="scenery-more" role="alert">
        <span>{state.error}</span>
        {!state.denied && <Button onClick={() => load(state.nextCursor)}>重试</Button>}
      </div> : !state.loading && !state.list.length ? <Empty description="当前空间暂无符合条件的照片" /> : null}
      {!state.error && state.nextCursor && <div className="scenery-more">
        <Button loading={state.loading} onClick={() => load(state.nextCursor)}>加载更多</Button>
      </div>}
    </section>
  );
}
