import React from 'react';
import { Button, Modal } from './index';

// The dialog owns chunk failure and retry. A rejected import must never
// dismount the editor behind it or discard an unsaved manuscript.
export default function deferredDialog(load, title) {
  let loaded;
  return function DeferredDialog({ onClose, ...props }) {
    const [Dialog, setDialog] = React.useState(() => loaded);
    const [attempt, retry] = React.useReducer(n => n + 1, 0);
    const [status, setStatus] = React.useState('');
    React.useEffect(() => {
      if (Dialog) return;
      let open = true;
      const timer = setTimeout(() => setStatus('loading'), 120);
      load().then(module => {
        loaded = module.default;
        if (open) setDialog(() => loaded);
      }, () => { if (open) setStatus('error'); }).finally(() => clearTimeout(timer));
      return () => { open = false; clearTimeout(timer); };
    }, [attempt, Dialog]);

    if (Dialog) return <Dialog {...props} onClose={onClose} />;
    if (!status) return null;
    const failed = status === 'error';
    return <Modal visible lockBackground title={title} onCancel={onClose}
      footer={failed ? <Button onClick={() => { setStatus('loading'); retry(); }}>重试</Button> : null}>
      <p role="status">{failed ? '暂时无法打开，请重试。' : '正在打开…'}</p>
    </Modal>;
  };
}
