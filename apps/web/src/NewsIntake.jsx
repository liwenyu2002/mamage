import React from 'react';
import { FileInput, PenLine, ArrowRightLeft } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import { CHANNELS, isSocialChannel, MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
import { articleBodyMarkdown } from './utils/newsArticle';
import { normalizeManuscriptHandoff, plainTextToManuscriptMarkdown } from './utils/manuscriptHandoff';
import { newsPlainText } from './utils/newsPlainText';
import './NewsIntake.css';

export function ImportManuscript({ selectedPhotos, workspaceId, busy, hasDraft, material, onUse, onWrite, incoming, onDismiss, saveError }) {
  const field = React.useRef(null);
  const read = React.useRef(0);
  const [file, setFile] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  React.useEffect(() => () => { read.current++; }, []);

  async function choose(event) {
    const selected = event.target.files?.[0];
    event.target.value = '';
    if (!selected) return;
    const request = ++read.current;
    setLoading(true);
    try {
      const { readManuscript, applyManuscriptImageMatches } = await import(/* webpackChunkName: "read-manuscript" */ './utils/readManuscript');
      const doc = await readManuscript(selected, { extractImages: true });
      if (request !== read.current) return;
      if (!doc.title && !doc.markdown.trim() && !doc.images?.length) {
        Toast.warning(doc.omittedImages ? '文档只有图片，请从相册选图' : '没找到可编辑的文字');
        return;
      }
      let review = null;
      if (doc.images?.length) {
        try {
          const { default: Review } = await import(/* webpackChunkName: "news-word-photos" */ './NewsWordPhotos');
          review = { Review, images: doc.images, apply: matches => applyManuscriptImageMatches(doc, matches) };
        } catch {
          if (request !== read.current) return;
          Toast.warning('暂时无法比对图片，可先导入文字');
          if (!doc.title && !doc.markdown.trim()) return;
        }
      }
      if (request === read.current) setFile({ name: selected.name, title: doc.title, markdown: doc.markdown,
        text: doc.markdown.includes('<table>') ? newsPlainText(doc.markdown) : undefined,
        omittedImages: doc.omittedImages, tableLayoutWarnings: doc.tableLayoutWarnings, review });
    } catch (error) {
      if (request === read.current) Toast.error(error.message || '读取稿件失败');
    } finally {
      if (request === read.current) setLoading(false);
    }
  }

  const draft = incoming || file;
  const close = () => {
    if (incoming) onDismiss?.();
    else setFile(null);
  };
  return <>
    <div className="news-intake">
      {!hasDraft && <Button size="small" icon={<PenLine size={15} />} disabled={busy}
        onClick={onWrite}>{material.trim() ? '直接编辑原文' : '直接写稿'}</Button>}
      <Button size="small" icon={<FileInput size={15} />} loading={loading} disabled={busy || !!draft}
        onClick={() => field.current?.click()} title="支持 Word 文档、Markdown 和纯文本">导入文稿</Button>
      <input ref={field} hidden type="file" accept=".docx,.md,.txt" aria-label="选择本地文稿" onChange={choose} />
    </div>
    {draft && <ManuscriptChoice key={incoming ? 'incoming' : 'file'} draft={draft} incoming={incoming} busy={busy} hasDraft={hasDraft}
      workspaceId={workspaceId} selectedPhotos={selectedPhotos}
      material={material} onUse={onUse} close={close} saveError={saveError} />}
  </>;
}

function ManuscriptPreview({ body }) {
  const [expanded, setExpanded] = React.useState(false);
  const [clipped, setClipped] = React.useState(false);
  const target = React.useRef(null);
  const previewId = React.useId();
  const summary = React.useMemo(() => body?.replace(/^ {0,3}#{1,6}[ \t]+/gm, '').replace(/\r?\n[ \t\r\n]*/g, ' ').trim(), [body]);
  React.useLayoutEffect(() => {
    const node = target.current;
    if (!node) return;
    node.scrollTop = 0;
    if (expanded) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1 || /\n[^\n]*\n[^\n]*\n/.test(body));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body, expanded]);
  if (!body) return null;
  return <>
    <p id={previewId} ref={target} className={expanded ? 'is-expanded' : undefined}>{expanded ? body : summary}</p>
    {(clipped || expanded) && <Button theme="borderless" size="small"
      aria-controls={previewId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起正文' : '展开全文'}
    </Button>}
  </>;
}

export function ManuscriptChoice({ draft, incoming, busy, hasDraft, material = '', onUse, close, selectedPhotos, workspaceId, saveError }) {
  const [matches, setMatches] = React.useState(() => new Map());
  const Review = draft.review?.Review;
  const textOnlyEmpty = !draft.title?.trim() && !draft.markdown.trim();
  const materialEmpty = draft.plain
    ? !draft.title?.trim() && !(draft.text ?? draft.markdown).trim()
    : textOnlyEmpty;
  const omitted = (draft.omittedImages || 0) - matches.size;
  const take = mode => {
    if (busy) return;
    if (!Review) {
      if (onUse(draft, mode) !== false) close();
      return;
    }
    const ids = new Map(Array.from(matches, ([n, photo]) => [n, photo.id]));
    const confirmed = draft.review.images.flatMap(({ number }) => matches.has(number) ? [matches.get(number)] : []);
    const doc = draft.review.apply(ids);
    const converted = normalizeManuscriptHandoff({ markdown: doc.markdown, photos: confirmed });
    if (!converted.ok) { Toast.warning(converted.message); return; }
    if (onUse({ name: draft.name, title: doc.title, markdown: converted.markdown, photos: converted.photos }, mode) !== false) close();
  };
  return <Modal visible title={incoming ? `取用${incoming.name}稿件` : '导入文稿'} width={528} onCancel={close}
      footer={<div className="news-import-actions">
        <Button theme="borderless" onClick={close}>取消</Button>
        <Button disabled={busy || materialEmpty} onClick={() => take('material')}>{material.trim() ? '追加为材料' : '用作材料'}</Button>
        <Button type="primary" disabled={busy || (textOnlyEmpty && !draft.photos?.length && !matches.size)} onClick={() => take('edit')}>{hasDraft ? '替换本稿' : '直接编辑'}</Button>
      </div>}>
      <div className="news-import-preview">
        <strong>{draft.title || draft.name}</strong>
        {saveError && <p role="alert">{saveError === 'conflict'
          ? '其他页面更新了目标稿，未导入。请先核对两份稿件。'
          : '本机未能保存稿件。请释放空间后重试，当前选图仍保留。'}</p>}
        {draft.tableLayoutWarnings > 0 && <span role="status">
          有 {draft.tableLayoutWarnings} 个表格的行列或合并布局无法完整导入。已按原顺序保留可读取的内容，请核对。
        </span>}
        <ManuscriptPreview body={draft.text ?? draft.markdown} />
        {Review && <Review images={draft.review.images} workspaceId={workspaceId} selectedPhotos={selectedPhotos}
          matches={matches} onChange={setMatches} />}
        {omitted > 0 && <span>{Review ? `未确认的 ${omitted} 张配图将略过。` : `已略过 ${omitted} 张文档配图，可从相册重新选图。`}</span>}
        {draft.unlinkedImages > 0 && <span role="status">有 {draft.unlinkedImages} 张正文配图未关联可用图库照片，将略过。可从相册重新选图。</span>}
        {draft.photos?.length > 0 && <span>带入 {draft.photos.length} 张图库照片。</span>}
        {hasDraft && <span>{incoming ? '替换会同时更新正文和配图，可撤销。' : '替换后可撤销。'}追加材料会保留现有正文。</span>}
      </div>
    </Modal>;
}

export function TransferManuscript({ source, home, content, note, photos, onTransfer, disabled }) {
  const [open, setOpen] = React.useState(false);
  if (!onTransfer) return null;
  const transfer = destination => {
    const social = isSocialChannel(source);
    const text = social ? note.text : articleBodyMarkdown(content.markdownText, content.title);
    const name = CHANNELS.find(item => item.key === source)?.name || '当前';
    if (destination.editor === 'video') {
      const excerpt = social ? text : newsPlainText(text);
      if (!excerpt.trim()) { Toast.info('文稿没有可取用的正文'); return; }
      if (onTransfer(destination, { title: social ? note.title : content.title, text: excerpt, name, takenAt: Date.now() })) setOpen(false);
      return;
    }
    const socialDestination = isSocialChannel(destination.key);
    const addGalleryBlocks = social && !socialDestination;
    // Only transfer published pictures. A source album can still hold images
    // which an editor deliberately removed from the document.
    const converted = normalizeManuscriptHandoff({
      markdown: addGalleryBlocks ? plainTextToManuscriptMarkdown(text) : social ? '' : text,
      photos: social ? note.photos : content.photos,
      selectedPhotos: photos,
      deliveryPhotoIds: social ? content.extra?.deliveryPhotoIds ?? note.photos.map(p => p.id) : [],
      appendUnplaced: addGalleryBlocks,
      reportUnlinkedImages: !social && source !== 'wechat_article' && socialDestination,
    });
    if (!converted.ok) { Toast.warning(converted.message); return; }
    const title = social ? note.title : content.title || '';
    const hashtags = note ? note.hashtags : content.extra?.hashtags;
    const markdown = social && socialDestination ? text : converted.markdown;
    const hasTopics = socialDestination && hashtags?.length;
    if (!title.trim() && !converted.photos.length && !hasTopics &&
        !(social ? text.trim() : newsPlainText(markdown))) {
      Toast.info('没有可转入的正文或图库配图');
      return;
    }
    const article = {
      title, markdown, photos: converted.photos, name, unlinkedImages: converted.unlinkedImages,
      text, plain: social, hashtags,
    };
    if (onTransfer(destination, article)) setOpen(false);
  };
  return <>
    <Button size="small" theme="borderless" className="news-tool-secondary" title="转到其他平台" aria-label="转到其他平台"
      icon={<ArrowRightLeft size={16} />} disabled={disabled} onClick={() => setOpen(true)}><span>转到其他平台</span></Button>
    {open && <Modal visible title="选一个编辑台" width={414} onCancel={() => setOpen(false)} footer={null}>
      <div className="news-transfer-list">
        <p>图文稿可带上文字和配图，视频文案可摘选正文。</p>
        {CHANNELS.filter(item => item.key !== home && item.key !== source).map(item =>
          <Button key={item.key} onClick={() => transfer(item)}>{item.name}</Button>)}
        {(!note || note.text.trim()) &&
          <Button onClick={() => transfer(MEDIA_STUDIO_PLATFORMS.find(item => item.editor === 'video'))}>视频发布文案</Button>}
      </div>
    </Modal>}
  </>;
}

export function materialText(draft) {
  return [draft.title, draft.plain ? draft.text ?? draft.markdown : newsPlainText(articleBodyMarkdown(draft.markdown, draft.title))].filter(Boolean).join('\n\n');
}
