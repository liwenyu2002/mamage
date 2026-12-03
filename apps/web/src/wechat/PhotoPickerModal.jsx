import { isComposingKey } from '../utils/keyboard';
import React from 'react';
import { Button, Modal } from '../ui';
import AlbumPanel from './AlbumPanel';
import { pickerPhoto } from './pickerPhoto';
import usePhotoSearchResults from '../usePhotoSearchResults';
import SearchFeedback, { SearchEmpty, SearchFailure } from '../SearchFeedback';

// 三源选图弹窗：中转站 / 相册 / AI 搜图。
// 修"换图死路"：原来只有中转站一个源，而编辑器内没有入站入口；现在相册浏览与
// 全库自然语言搜图（smart=1，含人物/场景/推荐质量解析）都在弹窗内完成。
// 选中统一走 onPick(item)，item 形状与中转站条目一致：{id, thumbUrl, fullUrl, description}。

function PhotoGrid({ items, onPick, emptyText }) {
  if (!items.length) {
    return <div className="ppk-empty">{emptyText || '暂无照片'}</div>;
  }
  return (
    <div className="wxc-photopick-grid">
      {items.map(item => {
        const label = item.description || item.title || `照片 #${item.id}`;
        const album = item.projectTitle && item.projectTitle !== label ? item.projectTitle : '';
        return <button key={item.id} type="button" className="wxc-photopick-thumb" onClick={() => onPick(item)}
          title={[label, album].filter(Boolean).join(' · ')}>
          {item.thumbUrl ? <img src={item.thumbUrl} alt="" loading="lazy" /> :
            <span className="wxc-photopick-fallback" aria-hidden="true">#{item.id}</span>}
          <span className="wxc-photopick-label">{label}</span>
          {album && <span className="wxc-photopick-album">{album}</span>}
        </button>;
      })}
    </div>
  );
}

function AiSearchTab({ onPick, headers }) {
  const [q, setQ] = React.useState('');
  const [submitted, setSubmitted] = React.useState('');
  const options = React.useMemo(() => submitted ? { q: submitted, headers, mediaType: 'image' } : null, [submitted, headers]);
  const search = usePhotoSearchResults(options);
  const items = React.useMemo(() => search.list.map(photo => pickerPhoto(photo)).filter(Boolean), [search.list]);
  const submit = event => {
    event.preventDefault();
    const query = q.trim();
    if (!query) return;
    if (query === submitted) search.setRelated(false);
    else setSubmitted(query);
  };

  return (
    <div>
      <form className="ppk-search-row" onSubmit={submit}>
        <input
          className="ppk-search-input"
          value={q}
          onChange={event => {
            const value = event.target.value;
            setQ(value);
            if (submitted && value.trim() !== submitted) setSubmitted('');
          }}
          onKeyDown={event => { if (event.key === 'Enter' && isComposingKey(event)) event.preventDefault(); }}
          aria-label="描述要查找的照片"
          placeholder="如「颁奖合影」或「讲台上的演讲特写」"
        />
        <button type="submit" className="ppk-search-btn" disabled={!q.trim() || search.loading}>
          {search.loading ? '搜索中…' : 'AI 搜图'}
        </button>
      </form>
      {submitted && <>
        <SearchFeedback search={search.search} loading={search.loading} phase={search.phase} found={items.length}
          displayedTotal={search.total} onRefresh={search.refresh}
          onRelated={() => search.setRelated(true)} onStrict={() => search.setRelated(false)} />
        <SearchFailure error={search.error} onRetry={search.retry} />
        {!search.loading && !search.error && !items.length && <SearchEmpty search={search.search} />}
        {items.length > 0 && <PhotoGrid items={items} onPick={onPick} />}
        {search.hasMore && <Button disabled={search.loading} onClick={search.loadMore}>加载更多照片</Button>}
      </>}
    </div>
  );
}

export default function PhotoPickerModal({ headers, visible, onClose, stationItems, onPick, replacing }) {
  const [tab, setTab] = React.useState('station');
  const close = React.useCallback(() => { setTab('station'); onClose(); }, [onClose]);

  return (
    <Modal
      visible={visible}
      title={replacing ? '选择照片（替换当前图片）' : '选择照片（插入画布）'}
      onCancel={close}
      footer={null}
      width={640}
    >
      <div className="ppk-tabs" role="tablist">
        {[['station', '中转站'], ['album', '相册'], ['ai', 'AI 搜图']].map(([key, name]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`ppk-tab${tab === key ? ' is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            {name}
          </button>
        ))}
      </div>
      {tab === 'station' ? (
        <PhotoGrid
          items={stationItems}
          onPick={onPick}
          emptyText="中转站还没有照片。可切换到「相册」或「AI 搜图」直接选。"
        />
      ) : null}
      {tab === 'album' ? <div className="ppk-album-panel"><AlbumPanel headers={headers} onInsertPhoto={onPick} /></div> : null}
      {tab === 'ai' ? <AiSearchTab headers={headers} onPick={onPick} /> : null}
    </Modal>
  );
}
