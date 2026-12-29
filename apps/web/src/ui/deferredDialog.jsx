import React from 'react';
import { Button, Modal } from './index';
import useDeferredComponent from './useDeferredComponent';

// Embedded tools already live in a dialog. Keep the parent and its selection
// mounted when the tool needs a retry, without stacking a second modal.
export function deferredPanel(load, title) {
  return function DeferredPanel(props) {
    const { Component, failed, loading, retry } = useDeferredComponent(load);
    if (Component) return <Component {...props} />;
    if (failed) return <div role="alert">
      {title}加载失败。<Button size="small" onClick={retry}>重试</Button>
      {props.onCancel && <Button size="small" onClick={props.onCancel}>取消</Button>}
    </div>;
    return loading ? <span role="status">正在加载{title}…</span> : null;
  };
}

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
