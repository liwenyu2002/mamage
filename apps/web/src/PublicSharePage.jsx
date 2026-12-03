import React from 'react';
import ShareView from './ShareView';
import AppLoadingState from './ui/AppLoadingState';
import { usePublicShare } from './usePublicShare';
import './ui/backdrop.css';

export default function PublicSharePage() {
  const code = /^\/share\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
  const { result, reload } = usePublicShare(code);
  return <div style={{ minHeight: '100vh' }}>
    <div className="mamage-dynamic-backdrop" aria-hidden="true" />
    {result ? <ShareView share={result} onBack={() => window.location.replace('/')} onRetry={reload} />
      : <div className="share-page-loading" role="status"><AppLoadingState title="正在打开分享内容" subtitle="正在读取相册信息" /></div>}
  </div>;
}
