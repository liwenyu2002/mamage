import React from 'react';
import PreviewBody from '../ui/PreviewBody';
import { Crop, Download, ImagePlus, Moon, PanelRightClose, PanelRightOpen, Sun } from 'lucide-react';
import { Button, Modal, SegmentedControl, Toast } from '../ui';
import { downloadBlob } from '../utils/downloadBlob';
import { subscribeSessionChange } from '../services/sessionToken';
import { coverFilename, openCoverImage } from './coverFile';
import './articlePreview.css';

const modes = [
  { value: 'day', label: <><Sun size={14} aria-hidden="true" />日间</> },
  { value: 'night', label: <><Moon size={14} aria-hidden="true" />夜间</> },
];

function useCoverPreview(src, photoId, headers, enabled) {
  const [result, setResult] = React.useState(null);
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (!enabled || !src) return;
    const controller = new AbortController();
    let cover;
    const cancel = () => {
      controller.abort();
      cover?.release();
      cover = null;
      setResult(null);
    };
    const unsubscribe = subscribeSessionChange(() => {
      cancel();
      setResult({ src, photoId, headers, attempt, failed: true });
    });
    openCoverImage(src, headers, controller.signal, photoId).then(image => {
      if (controller.signal.aborted) { image.release(); return; }
      cover = image;
      setResult({ src, photoId, headers, attempt, url: image.url });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ src, photoId, headers, attempt, failed: true });
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, [src, photoId, headers, enabled, attempt]);
  const current = enabled && result?.src === src && result?.photoId === photoId &&
    result?.headers === headers && result?.attempt === attempt ? result : null;
  return { url: current?.url, failed: current?.failed, retry: () => setAttempt(value => value + 1) };
}

function CoverBox({ url, photoId, preview, square = false, title, headers, onPick, onEdit, onClear, onUseCandidate, applyingCandidate }) {
  const label = square ? '小图封面' : '大图封面';
  const pickLabel = `${url ? '更换' : '设置'}${label}`;
  const cropLabel = `裁剪${label}`;
  const downloadLabel = `下载${label}`;
  const [downloading, setDownloading] = React.useState(false);
  const downloadRequest = React.useRef(null);
  React.useEffect(() => {
    setDownloading(false);
    return () => {
      downloadRequest.current?.abort();
      downloadRequest.current = null;
    };
  }, [url, photoId, headers]);
  async function download() {
    if (!url || downloadRequest.current) return;
    const controller = new AbortController();
    downloadRequest.current = controller;
    setDownloading(true);
    let cover;
    try {
      cover = await openCoverImage(url, headers, controller.signal, photoId);
      if (!controller.signal.aborted) downloadBlob(cover.blob, coverFilename(title, square, cover.format));
    } catch (error) {
      if (!controller.signal.aborted) {
        Toast.error(error.message || '封面下载失败，请重试');
        preview.retry();
      }
    } finally {
      cover?.release();
      if (downloadRequest.current === controller) {
        downloadRequest.current = null;
        setDownloading(false);
      }
    }
  }
  return <div className={`wx-preview-cover${square ? ' is-square' : ''}`}>
    <div className="wx-preview-cover-label"><span>{label}</span><span>{square ? '1:1' : '2.35:1'}</span></div>
    <div className="wx-preview-cover-media">
      <button type="button" className="wx-preview-cover-pick" title={pickLabel} aria-label={pickLabel} onClick={onPick}>
        {preview.url ? <img src={preview.url} alt="" /> : <ImagePlus size={19} aria-hidden="true" />}
      </button>
      {preview.url ? <button type="button" className="wx-preview-cover-crop" title={cropLabel} aria-label={cropLabel} onClick={onEdit}>
        <Crop size={15} aria-hidden="true" />
      </button> : null}
    </div>
    {preview.url ? <Button size="small" theme="borderless" className="wx-preview-cover-action" icon={<Download size={14} />}
      loading={downloading} disabled={downloading} onClick={download}>{downloadLabel}</Button> : null}
    {url && !preview.url && <p className="wx-preview-cover-status" role="status">
      {preview.failed ? '封面无法加载' : '正在加载封面…'}
    </p>}
    {preview.failed && <>
      <Button size="small" theme="borderless" className="wx-preview-cover-action" aria-label={`重新加载${label}`} onClick={preview.retry}>重试</Button>
      <Button size="small" theme="borderless" className="wx-preview-cover-action" aria-label={`清除${label}`} onClick={onClear}>清除封面</Button>
    </>}
    {!url && onUseCandidate ? <Button size="small" theme="borderless" className="wx-preview-cover-action" disabled={Boolean(applyingCandidate)}
      loading={applyingCandidate === (square ? 'small' : 'big')} onClick={onUseCandidate}>
      用来稿首图作{label}
    </Button> : null}
  </div>;
}

const metaFields = [
  ['wxName', '公众号名称'],
  ['author', '作者'],
  ['publishTime', '发布时间', '如 2026-07-13 18:00'],
];

export default function ArticlePreviewModal({
  visible, onClose, isMobile,
  title = '', wxName = '', author = '', publishTime = '', body = null,
  coverBig = '', coverSmall = '', coverBigPhotoId, coverSmallPhotoId, coverHeaders, output = 'article', onOutputChange,
  onChangeMeta = () => {}, onPickCover = () => {}, onEditCover = () => {}, onUseCoverCandidate,
}) {
  const panelId = React.useId();
  const [mode, setMode] = React.useState('day');
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const [applyingCandidate, setApplyingCandidate] = React.useState(null);
  React.useEffect(() => { if (!visible) setDetailsOpen(false); }, [visible]);
  const detailsVisible = visible && (isMobile || detailsOpen);
  const bigPreview = useCoverPreview(coverBig, coverBigPhotoId, coverHeaders, detailsVisible);
  const smallPreview = useCoverPreview(coverSmall, coverSmallPhotoId, coverHeaders, detailsVisible);
  const titleText = title || '（未填标题）';
  const meta = { wxName, author, publishTime };
  // When no square cover is selected, WeChat takes the center of the wide cover.
  const smallForCard = coverSmall ? smallPreview.url : bigPreview.url;
  const detailsIcon = detailsOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />;
  async function applyCandidate(which) {
    setApplyingCandidate(which);
    try { await onUseCoverCandidate(which); } finally { setApplyingCandidate(null); }
  }

  return <Modal title="推文预览" visible={visible} onCancel={onClose} footer={null}
    className={`wx-preview-dialog${isMobile ? '' : ' is-desktop'}${detailsOpen ? ' is-details-open' : ''}`}
    width={isMobile ? 'calc(100vw - 16px)' : undefined}
    headerActions={isMobile ? null : <Button size="small" theme="borderless" className="wx-preview-details-toggle"
      icon={detailsIcon} aria-expanded={detailsOpen} aria-controls={panelId}
      title={detailsOpen ? '收起推文信息' : '展开推文信息'} onClick={() => setDetailsOpen(open => !open)}>
      推文信息
    </Button>}>
    <div className="wx-preview-layout">
      <div className="wx-preview-phone">
        <div className="wx-preview-controls"><SegmentedControl label="预览配色" className="wx-preview-modes" options={modes} value={mode} onChange={setMode} />
        {onOutputChange && <SegmentedControl label="预览内容" className="wx-preview-modes" value={output} onChange={onOutputChange}
          options={[{ value: 'article', label: '文章效果' }, { value: 'clipboard', label: '复制效果' }]} />}</div>
        <div className="wx-preview-screen" data-mode={mode} role="region" aria-label="手机文章预览" tabIndex={0}>
          <article className="wx-preview-article">
            <h1>{titleText}</h1>
            <div className="wx-preview-account">{wxName || '公众号名称'}</div>
            <div className="wx-preview-byline">{author || '作者'}<span aria-hidden="true">·</span>{publishTime || '刚刚'}</div>
            {/* Keep the original article colors intact to surface dark-mode readability issues. */}
            {body?.hasChildNodes() ? <PreviewBody className="wx-preview-body" value={body} /> :
            <div className="wx-preview-body"><p>正文为空</p></div>}
          </article>
        </div>
      </div>

      <aside className="wx-preview-details" id={panelId} aria-label="推文信息" hidden={!isMobile && !detailsOpen}>
        <section>
          <h2>封面</h2>
          <div className="wx-preview-covers">
            <CoverBox url={coverBig} photoId={coverBigPhotoId} preview={bigPreview} title={title} headers={coverHeaders} onPick={() => onPickCover('big')} onEdit={() => onEditCover('big')}
              onClear={() => onChangeMeta('coverBig', '')}
              onUseCandidate={onUseCoverCandidate && (() => applyCandidate('big'))} applyingCandidate={applyingCandidate} />
            <CoverBox url={coverSmall} photoId={coverSmallPhotoId} preview={smallPreview} title={title} headers={coverHeaders} square onPick={() => onPickCover('small')} onEdit={() => onEditCover('small')}
              onClear={() => onChangeMeta('coverSmall', '')}
              onUseCandidate={onUseCoverCandidate && (() => applyCandidate('small'))} applyingCandidate={applyingCandidate} />
          </div>
        </section>
        <section>
          <h2>信息</h2>
          <div className="wx-preview-fields">{metaFields.map(([field, label, placeholder]) => (
            <label key={field}><span>{label}</span>
              <input value={meta[field]} placeholder={placeholder} onChange={event => onChangeMeta(field, event.target.value)} />
            </label>
          ))}</div>
        </section>
        <section>
          <h2>分享 / 列表卡片</h2>
          <div className="wx-preview-share" role="group" aria-label="单图文分享卡片">
            {bigPreview.url ? <img src={bigPreview.url} alt="" /> : null}
            <div><strong>{titleText}</strong></div>
          </div>
          <div className="wx-preview-list-card" role="group" aria-label="次条列表卡片">
            <span>{titleText}</span>
            <div>{smallForCard ? <img src={smallForCard} alt="" /> : null}</div>
          </div>
        </section>
      </aside>
    </div>
  </Modal>;
}
