import React from 'react';
import './AlbumRecommendationReview.css';

export default function AlbumRecommendationReview({ scope, count, pending, loading, videoOnly, canSelect, onExit }) {
  const heading = React.useRef(null);
  React.useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: 'start' });
  }, []);

  return <section className="album-recommendation-review" aria-labelledby="album-recommendation-heading" data-glass="readable">
    <div>
      <h2 ref={heading} tabIndex={-1} id="album-recommendation-heading">AI 推荐照片</h2>
      <p role="status" aria-atomic="true">
        {scope} · {loading ? '正在加载' : `${count} 张候选${pending ? ` · ${pending} 张分析中` : ''}`}
      </p>
      {!loading && (videoOnly || !count || canSelect) && <p>
        {videoOnly ? '当前只看视频。返回相册可调整筛选。'
          : count ? '打开照片复核，勾选要暂存或转存的照片。'
          : pending ? '分析完成后可查看候选。' : '当前范围没有 AI 推荐照片。'}
      </p>}
    </div>
    {!canSelect && <button type="button" onClick={onExit}>返回相册</button>}
  </section>;
}
