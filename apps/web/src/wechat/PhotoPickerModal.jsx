import React from 'react';
import { Modal, Toast } from '../ui';
import AlbumPanel from './AlbumPanel';
import { pickerPhoto } from './pickerPhoto';
import { searchPhotos } from '../services/photoQueryService';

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
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          className="wxc-photopick-thumb"
          onClick={() => onPick(it)}
          title={it.description || `照片 #${it.id}`}
        >
          {it.thumbUrl ? (
            <img src={it.thumbUrl} alt={it.description || `#${it.id}`} loading="lazy" />
          ) : (
            <span className="wxc-photopick-fallback">#{it.id}</span>
          )}
        </button>
      ))}
    </div>
  );
}

function AiSearchTab({ onPick, headers }) {
  const [q, setQ] = React.useState('');
  const [items, setItems] = React.useState([]);
  const [hint, setHint] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [searched, setSearched] = React.useState(false);

  const active = React.useRef(null);
  React.useEffect(() => () => active.current?.abort(), [headers]);

  const run = React.useCallback(() => {
    const query = q.trim();
    if (!query) { Toast.warning('输入描述，如：讲台演讲 特写 推荐'); return; }
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setItems([]);
    setBusy(true);
    setHint('');
    searchPhotos({ q: query, pageSize: 24, headers, signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setItems((result.list || []).map(photo => pickerPhoto(photo)).filter(Boolean));
        setHint(result.search?.relaxedHint || '');
      })
      .catch(error => { if (!controller.signal.aborted) setHint(error.message || '搜索失败，请重试'); })
      .finally(() => { if (!controller.signal.aborted) { setBusy(false); setSearched(true); } });
  }, [q, headers]);

  return (
    <div>
      <div className="ppk-search-row">
        <input
          className="ppk-search-input"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') run(); }}
          placeholder="自然语言搜全库：如「王婧琦 讲台 特写」或「颁奖 合影 推荐」"
        />
        <button type="button" className="ppk-search-btn" disabled={busy} onClick={run}>
          {busy ? '搜索中…' : 'AI 搜图'}
        </button>
      </div>
      {hint ? <div className="ppk-hint">{hint}</div> : null}
      {busy && !items.length ? <div className="ppk-empty">AI 正在理解并检索照片…</div> : null}
      {!busy && searched && !hint && !items.length ? <div className="ppk-empty">没有匹配的照片，换个说法试试（如加「推荐」、去「特写」）</div> : null}
      {items.length > 0 && <PhotoGrid items={items} onPick={onPick} />}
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
