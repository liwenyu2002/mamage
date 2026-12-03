import React from 'react';
import PageControls from './PageControls';
import ComposerCardAction from './ComposerCardAction';
import './favoritesPanel.css';

function RemoveFavorite({ name, disabled, onClick }) {
  return <button type="button" className="wxc-fav-remove" title="取消收藏" disabled={disabled} aria-label={`取消收藏：${name}`} onClick={onClick}>×</button>;
}

function FavoritesPanel({
  styleFavs = [],
  photoFavs = [],
  snippets,
  isPending,
  renderBlockHtml,
  renderSnippetHtml,
  onInsertBlock,
  onInsertPhoto,
  onInsertSnippet,
  onRemoveFav,
}) {
  const snippetFavs = snippets.items;
  const layoutFavs = React.useMemo(() => [
    ...styleFavs.map(fav => {
      const block = { id: fav.refKey, ...fav.payload };
      return { fav, block, preview: renderBlockHtml?.(block) };
    }),
    ...snippetFavs.map(fav => ({ fav, preview: renderSnippetHtml?.(fav) })),
  ].sort((a, b) => (Date.parse(b.fav.createdAt) || 0) - (Date.parse(a.fav.createdAt) || 0)
    || Number(b.fav.id) - Number(a.fav.id)), [styleFavs, snippetFavs, renderBlockHtml, renderSnippetHtml]);

  return (
    <div className="wxc-fav-panel">
      <section className="wxc-fav-section">
        <div className="wxc-fav-section-title">排版收藏</div>
        {layoutFavs.length === 0 && !snippets.busy && !snippets.error ? (
          <div className="wxc-fav-empty">在样式库或画布中点 ★ 收藏</div>
        ) : (
          <div className="wxc-fav-layout-grid">
            {layoutFavs.map(({ fav, block, preview }) => {
              const name = fav.payload?.name || (block ? '未命名样式' : '未命名排版');
              return <div key={fav.id} className={block ? 'wxc-fav-block' : 'wxc-fav-snippet'}>
                <ComposerCardAction label={`插入${name}`} onClick={() => block ? onInsertBlock(block) : onInsertSnippet?.(fav)}
                  drag={block && { kind: 'style-block', data: { type: block.type, blockId: fav.refKey }, ghostLabel: name }} />
                <div className="wxc-fav-preview-stage" inert="" aria-hidden="true">
                  <div className="wxc-fav-preview-canvas" dangerouslySetInnerHTML={{ __html: preview || '' }} />
                </div>
                <div className="wxc-fav-block-meta">
                  <span className={block ? 'wxc-fav-block-name' : 'wxc-fav-snippet-name'}>{name}</span>
                  {!block && <span className="wxc-fav-snippet-count">{fav.payload?.blocks?.length || 0} 块</span>}
                </div>
                <RemoveFavorite name={name} disabled={isPending(fav.kind, fav.refKey)} onClick={() => onRemoveFav(fav)} />
              </div>;
            })}
          </div>
        )}
        <PageControls pages={snippets} loadingText="正在读取排版收藏…" moreText="加载更多排版收藏" />
      </section>

      <section className="wxc-fav-section">
        <div className="wxc-fav-section-title">照片收藏</div>
        {photoFavs.length === 0 ? (
          <div className="wxc-fav-empty">在相册里点 ★ 收藏</div>
        ) : (
          <div className="wxc-fav-photo-grid">
            {photoFavs.map((fav) => {
              const photo = fav.payload || {};
              const name = photo.description || photo.title || `照片 ${fav.refKey}`;
              return <div key={fav.id} className="wxc-fav-photo-card">
                <ComposerCardAction label={`插入${name}`} onClick={() => onInsertPhoto(photo)}
                  drag={{ kind: 'photo-item', data: photo, ghostLabel: name }} />
                <img src={photo.thumbUrl || photo.url} alt="" loading="lazy" draggable={false} />
                <RemoveFavorite name={name} disabled={isPending(fav.kind, fav.refKey)} onClick={() => onRemoveFav(fav)} />
              </div>;
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export default FavoritesPanel;
