import React from 'react';
import { Button, Modal, Toast } from './ui';
import { publicShareUrl } from './services/networkService';
import { copyText } from './utils/clipboard';

export default function useShareLink() {
  const [manualLink, setManualLink] = React.useState('');
  const copyShareLink = React.useCallback(async (share, successMessage) => {
    const url = publicShareUrl(share);
    if (!url) return Toast.warning('分享记录缺少可用链接');
    try {
      await copyText(url);
      Toast.success(successMessage);
    } catch { setManualLink(url); }
  }, []);
  const close = () => setManualLink('');
  const shareLinkDialog = manualLink && <Modal visible title="复制分享链接" onCancel={close}
    footer={<Button onClick={close}>完成</Button>}>
    <p>浏览器未能复制链接，可以选中后复制。</p>
    <input autoFocus className="mamage-input-wrapper" aria-label="分享链接" value={manualLink} readOnly
      onFocus={event => event.target.select()} />
  </Modal>;
  return { copyShareLink, shareLinkDialog };
}
