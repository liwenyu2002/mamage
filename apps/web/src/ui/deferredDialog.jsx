import React from 'react';
import { Button, Modal } from './index';
import useDeferredComponent from './useDeferredComponent';

// The dialog owns chunk failure and retry. A rejected import must never
// dismount the editor behind it or discard an unsaved manuscript.
export default function deferredDialog(load, title) {
  return function DeferredDialog({ onClose, ...props }) {
    // Controlled dialogs may keep their state between opens without loading on first paint.
    const enabled = props.visible !== false;
    const { Component: Dialog, failed, loading, retry } = useDeferredComponent(load, enabled);
    if (Dialog) return <Dialog {...props} onClose={onClose} />;
    if (!enabled || (!loading && !failed)) return null;
    return <Modal visible lockBackground title={title} onCancel={onClose}
      footer={failed ? <Button onClick={retry}>重试</Button> : null}>
      <p role="status">{failed ? '暂时无法打开，请重试。' : '正在打开…'}</p>
    </Modal>;
  };
}
