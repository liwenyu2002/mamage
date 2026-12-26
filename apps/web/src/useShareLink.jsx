import React from 'react';
import { Button, Modal, Toast } from './ui';
import { publicShareUrl } from './services/networkService';
import { copyText } from './utils/clipboard';

export default function useShareLink() {
  const [manualLink, setManualLink] = React.useState(null);
  const copyShareLink = React.useCallback(async (share, successMessage, isCurrent = () => true) => {
    if (!isCurrent()) return;
    const url = publicShareUrl(share);
    if (!url) return Toast.warning('分享记录缺少可用链接');
    try {
      await copyText(url, isCurrent);
      if (isCurrent()) Toast.success(successMessage);
    } catch { if (isCurrent()) setManualLink({ url, isCurrent }); }
  }, []);
  const close = () => setManualLink(null);
  const shareLinkDialog = manualLink?.isCurrent() && <Modal visible title="复制分享链接" onCancel={close}
    footer={<Button onClick={close}>完成</Button>}>
    <p>浏览器未能复制链接，可以选中后复制。</p>
    <input autoFocus className="mamage-input-wrapper" aria-label="分享链接" value={manualLink.url} readOnly
      onFocus={event => event.target.select()} />
  </Modal>;
  return { copyShareLink, shareLinkDialog };
}
