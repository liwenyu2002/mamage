import React from 'react';

export default function PageControls({ pages, emptyText, loadingText = '加载中…', moreText = '加载更多' }) {
  if (pages.busy) return <div className="wxc-alb-state" role="status">{loadingText}</div>;
  if (pages.error) return <div className="wxc-alb-state wxc-alb-state--error" role="alert">
    {pages.error}<button type="button" className="wxc-alb-retry-btn" onClick={pages.loadNext}>重试</button>
  </div>;
  if (pages.hasMore) return <button type="button" className="wxc-alb-loadmore" onClick={pages.loadNext}>{moreText}</button>;
  return pages.items.length || !emptyText ? null : <div className="wxc-alb-state">{emptyText}</div>;
}
