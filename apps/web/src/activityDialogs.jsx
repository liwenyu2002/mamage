import React from 'react';
import { Button, Modal } from './ui';

// Don't load the article layout engine for every draft or the lookup form
// for every video. Keep the parent editor mounted on slow or failed imports.
function deferredDialog(load, title) {
  return function DeferredDialog({ onClose, ...props }) {
    const [Dialog, setDialog] = React.useState(null);
    const [attempt, retry] = React.useReducer(n => n + 1, 0);
    const [status, setStatus] = React.useState('');
    React.useEffect(() => {
      let open = true;
      const timer = setTimeout(() => setStatus('loading'), 120);
      load().then(module => { if (open) setDialog(() => module.default); },
        () => { if (open) setStatus('error'); }).finally(() => clearTimeout(timer));
      return () => { open = false; clearTimeout(timer); };
    }, [attempt]);

    if (Dialog) return <Dialog {...props} onClose={onClose} />;
    if (!status) return null;
    const failed = status === 'error';
    return <Modal visible lockBackground title={title} onCancel={onClose}
      footer={failed ? <Button onClick={() => { setStatus('loading'); retry(); }}>重试</Button> : null}>
      <p role="status">{failed ? '暂时无法打开，请重试。' : '正在打开…'}</p>
    </Modal>;
  };
}

export const AlbumArticleReader = deferredDialog(
  () => import(/* webpackChunkName: "album-article-reader" */ './AlbumArticleReader'), '文章阅读');
export const ActivityLookup = deferredDialog(
  () => import(/* webpackChunkName: "activity-lookup" */ './ActivityLookup'), '取用活动资料');
