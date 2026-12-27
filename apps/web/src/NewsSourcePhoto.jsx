import React from 'react';
import { Button, Modal } from './ui';
import useDeferredComponent from './ui/useDeferredComponent';
import { readableStationPhotos } from './services/newsStationPhotos';
import { resolveAssetUrl } from './services/request';

// Load the full viewer only on an explicit inspection. Start checking photo
// access in parallel, and reuse the exact same chunk as the album viewer.
const loadViewer = () => import(/* webpackChunkName: "photo-preview" */ './PhotoPreviewOverlay.jsx');

export default function NewsSourcePhoto(props) {
  return <ScopedNewsSourcePhoto key={JSON.stringify([props.workspaceId, props.id])} {...props} />;
}

function ScopedNewsSourcePhoto({ id, label, workspaceId, caption, onEditCaption, onReplace, onClose }) {
  const { Component: PhotoPreviewOverlay, failed, retry: retryViewer } = useDeferredComponent(loadViewer);
  const [state, setState] = React.useState(null);
  const [attempt, retry] = React.useReducer(value => value + 1, 0);
  React.useEffect(() => {
    const controller = new AbortController();
    setState(null);
    readableStationPhotos([{ id }], { workspaceId, signal: controller.signal, requireScopedProjection: true })
      .then(([photo]) => {
        if (controller.signal.aborted) return;
        setState(photo ? { photo } : { message: '这张照片已移除或当前没有查看权限' });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        const unavailable = [401, 403, 404].includes(error.status);
        setState({ message: unavailable ? '这张照片已移除或当前没有查看权限' : '读取照片暂时失败', retryable: !unavailable });
      });
    return () => controller.abort();
  }, [id, workspaceId, attempt]);
  if (!PhotoPreviewOverlay) return <Modal visible title={label} onCancel={onClose} footer={null}>
    {failed ? <p role="alert">预览工具加载失败 <Button onClick={retryViewer}>重试</Button></p>
      : <p role="status">正在打开原图…</p>}
  </Modal>;
  const photo = state?.photo;
  const status = !state ? '正在读取原图' : state.message && <>{state.message}
    {state.retryable ? <button type="button" onClick={retry}>重试</button>
      : onReplace && <button type="button" onClick={onReplace}>更换此图</button>}</>;
  return <PhotoPreviewOverlay visible initialOriginal initialDetails={onEditCaption ? true : undefined} title={label} statusContent={status}
    src={resolveAssetUrl(photo?.thumbUrl)} originalSrc={resolveAssetUrl(photo?.url)}
    metadata={photo} descriptionLabel={onEditCaption ? '图库图注' : undefined} onClose={onClose}>
    {photo && (onEditCaption || caption) && <section className="viewer-source-caption" aria-label="稿件图题">
      <div><strong>稿件图题</strong>{onEditCaption &&
        <button className="viewer-copy-text" type="button" onClick={onEditCaption}>编辑稿件图题</button>}</div>
      <p>{caption || '尚未填写图题'}</p>
    </section>}
  </PhotoPreviewOverlay>;
}
