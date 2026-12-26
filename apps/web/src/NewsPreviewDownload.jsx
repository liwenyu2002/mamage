import React from 'react';
import { Button, Modal, Toast } from './ui';
import { IconDownload } from './ui/icons';

export default function NewsPreviewDownload({ articleRef, disabled, headers, title, html }) {
  const request = React.useRef(null);
  const [busy, setBusy] = React.useState(false);
  const [image, setImage] = React.useState(null);
  React.useEffect(() => {
    setImage(null);
    setBusy(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [headers, title, html]);
  React.useEffect(() => () => { if (image) URL.revokeObjectURL(image); }, [image]);

  const capture = async () => {
    const article = articleRef.current;
    if (!article || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const { exportArticlePreview } = await import(/* webpackChunkName: "news-preview-export" */ './utils/newsPreviewExport');
      const blob = await exportArticlePreview(article, headers, controller.signal);
      if (!controller.signal.aborted) setImage(URL.createObjectURL(blob));
    } catch (error) {
      if (!controller.signal.aborted) Toast.error(error.message || '长图生成失败，请重试');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  return <>
    <Button size="small" theme="borderless" icon={<IconDownload />} onClick={capture}
      loading={busy} disabled={disabled}>导出长图</Button>
    {image && <Modal visible title="预览长图" width={920} onCancel={() => setImage(null)}
      footer={<Button onClick={() => {
        const link = document.createElement('a');
        link.href = image;
        link.download = (title || '稿件').replace(/[\\/:*?"<>|]/g, '_').slice(0, 70) + '.png';
        link.click();
      }}>下载图片</Button>}>
      <img src={image} alt="长图预览" style={{ width: '100%', height: 'auto', display: 'block' }} />
    </Modal>}
  </>;
}
