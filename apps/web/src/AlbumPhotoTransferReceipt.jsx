import React from 'react';
import { ArrowRight, Check, X } from 'lucide-react';
import { Button } from './ui';
import { request } from './services/request';
import { navigate } from './utils/navigation';
import { buildPhotoFocusUrl } from './utils/photoFocus';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import './AlbumPhotoTransferReceipt.css';

export default function AlbumPhotoTransferReceipt({ receipt, placement, onDismiss, onOpened }) {
  const regionRef = React.useRef(null);
  const pending = React.useRef(null);
  const [check, setCheck] = React.useState(null);
  const currentCheck = check?.receipt === receipt ? check : null;

  React.useLayoutEffect(() => {
    // The dialog can return focus to the transfer button when skipped items stay selected.
    const frame = receipt?.restoreFocus && requestAnimationFrame(() => {
      const active = document.activeElement;
      const albumSelect = placement === 'album' && active.matches('.album-action-bar__select, .detail-bottom-nav-item--select, .album-batch-primary');
      if (active === document.body || albumSelect) {
        regionRef.current?.focus({ preventScroll: true });
      }
    });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      pending.current?.abort();
      pending.current = null;
    };
  }, [receipt, placement]);

  async function openTarget() {
    if (pending.current) return;
    const { targetProjectId, photoIds, unitId } = receipt;
    const href = buildPhotoFocusUrl(targetProjectId, photoIds[0]);
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setCheck({ receipt, busy: true });
    try {
      // Shared albums use the normal detail URL and the receiving workspace's read grant.
      const result = await request(`/api/projects/${targetProjectId}/sharing-status`, {
        headers: workspaceHeaders(unitId), signal, timeoutMs: 6000,
      });
      if (signal.aborted) return;
      if (!result || !Object.hasOwn(result, 'sharing')) throw new Error('Missing album access response');
      if (navigate(href, { initialViews: { albumTransferReview: true } })) onOpened?.();
    } catch (error) {
      if (!signal.aborted) {
        const unavailable = error.status === 403 || error.status === 404;
        const message = unavailable ? '目标相册已删除或你已无权查看。' : error.status === 401
          ? '登录已过期，请重新登录。' : '暂时无法确认目标相册能否打开，请重试。';
        setCheck({ receipt, message });
      }
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setCheck(previous => previous?.busy ? null : previous);
      }
    }
  }

  return <section className={receipt ? `album-photo-transfer-receipt is-${placement}` : 'album-photo-transfer-receipt-idle'}
    aria-label={receipt ? '照片转存回执' : undefined} ref={regionRef} tabIndex={receipt ? -1 : undefined}
    data-glass={receipt ? 'readable' : undefined}>
    <div role="status" className={receipt ? 'album-photo-transfer-receipt__summary' : undefined}>
      {receipt && <><Check size={18} aria-hidden="true" /><div>
        <strong>已{receipt.mode === 'move' ? '移动' : '复制'} {receipt.photoIds.length} 张照片到「{receipt.targetName}」</strong>
        {(receipt.targetDescription || receipt.skippedCount > 0) && <div className="album-photo-transfer-receipt__meta">
          {[receipt.targetDescription, receipt.skippedCount > 0 && `跳过 ${receipt.skippedCount} 张`].filter(Boolean).join(' · ')}
        </div>}
      </div></>}
    </div>
    {receipt && <>
      <div className="album-photo-transfer-receipt__actions">
        <Button type="tertiary" aria-disabled={currentCheck?.busy || undefined} onClick={openTarget}
          icon={<ArrowRight size={16} />}>{currentCheck?.busy ? '正在检查相册' : '查看目标相册'}</Button>
        <Button type="tertiary" aria-label="关闭转存回执" icon={<X size={17} />} onClick={onDismiss} />
      </div>
      {currentCheck?.message && <p role="alert" className="album-photo-transfer-receipt__error">{currentCheck.message}</p>}
    </>}
  </section>;
}
