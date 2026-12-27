import React from 'react';
import { FileInput, PenLine, ArrowRightLeft } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import PreviewBody from './ui/PreviewBody';
import NewsLocalManuscript from './NewsLocalManuscript';
import { CHANNELS, isSocialChannel, MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
import { articleBodyMarkdown, renderDraftArticle } from './utils/newsArticle';
import { sanitizeArticleBody } from './utils/newsMarkdown';
import {
  manuscriptAvailability, manuscriptMaterialText, manuscriptTopics, normalizeManuscriptHandoff,
  plainTextToManuscriptMarkdown, restoreManuscriptCaptions,
} from './utils/manuscriptHandoff';
import { newsPlainText } from './utils/newsPlainText';
import { parseRecordId } from './utils/recordId';
import './NewsIntake.css';

function wordTablePreview(markdown) {
  // Word import emits either Markdown table rows or HTML for merged/complex cells.
  if (!/<table[\s>]|^\s*\|/im.test(markdown)) return null;
  const body = sanitizeArticleBody(renderDraftArticle(markdown));
  if (!body) return null;
  const tables = Array.from(body.querySelectorAll('table')).filter(table => !table.parentElement.closest('table'));
  if (!tables.length) return null;
  const fragments = tables.map(table => {
    // Images stay in the existing matching workflow. Reference links are shown as labels.
    table.querySelectorAll('img').forEach(image => image.remove());
    table.querySelectorAll('a[href]').forEach(link => link.removeAttribute('href'));
    const fragment = body.ownerDocument.createDocumentFragment();
    fragment.appendChild(table);
    return fragment;
  });
  return { tables: fragments, text: newsPlainText(body.innerHTML) };
}

export function ImportManuscript({ selectedPhotos, userId, workspaceId, busy, hasDraft, material, onUse, onWrite, incoming, onDismiss, saveError, localTarget }) {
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
      // The delivery ZIP writes a UTF-8 正文.txt. Keep its literal text separately
      // from the generic import, which interprets headings and Markdown punctuation.
      let deliveryBody;
      if (selected.name === '正文.txt') {
        try { deliveryBody = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()); }
        catch { /* The generic text importer also accepts BOM-marked UTF-16. */ }
      }
      if (request !== read.current) return;
      const tablePreview = /\.docx$/i.test(selected.name) ? wordTablePreview(doc.markdown) : null;
      setFile({ name: selected.name, title: doc.title, markdown: doc.markdown,
        localText: /\.(?:txt|md)$/i.test(selected.name), deliveryBody,
        text: tablePreview?.text ?? (doc.markdown.includes('<table>') ? newsPlainText(doc.markdown) : undefined),
        previewTables: tablePreview?.tables, omittedImages: doc.omittedImages,
        tableLayoutWarnings: doc.tableLayoutWarnings, review });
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
      {localTarget && !busy && !draft && !loading && <NewsLocalManuscript
        key={JSON.stringify([localTarget.userId, workspaceId, localTarget.channel])}
        target={localTarget} workspaceId={workspaceId} material={material} saveError={saveError} />}
    </div>
    {draft && <ManuscriptChoice key={incoming ? 'incoming' : 'file'} draft={draft} incoming={incoming} busy={busy} hasDraft={hasDraft}
      userId={userId} workspaceId={workspaceId} selectedPhotos={selectedPhotos}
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

export function ManuscriptChoice({ draft, incoming, busy, hasDraft, material = '', onUse, close, selectedPhotos, userId, workspaceId, saveError }) {
  const [matches, setMatches] = React.useState(() => new Map());
  const [sourceError, setSourceError] = React.useState('');
  const [checkingCover, setCheckingCover] = React.useState(false);
  const coverCheck = React.useRef(null);
  React.useEffect(() => () => coverCheck.current?.abort(), [incoming]);
  const Review = draft.review?.Review;
  const availability = React.useMemo(() => manuscriptAvailability(draft), [draft]);
  const canEdit = availability.edit || matches.size > 0;
  const hashtags = manuscriptTopics(draft);
  const omitted = (draft.omittedImages || 0) - matches.size;
  const take = async mode => {
    if (busy || coverCheck.current || !(mode === 'material' ? availability.material : canEdit)) return;
    const error = incoming?.checkSource?.(userId, workspaceId);
    setSourceError(error || '');
    if (error) return;
    if (!Review) {
      let finalDraft = draft;
      if (mode === 'edit' && incoming?.refreshLayoutCover) {
        const controller = new AbortController();
        coverCheck.current = controller;
        setCheckingCover(true);
        try {
          const photos = await incoming.refreshLayoutCover(controller.signal);
          if (controller.signal.aborted) return;
          const changed = incoming.checkSource?.(userId, workspaceId);
          if (changed) { setSourceError(changed); return; }
          finalDraft = { ...draft, photos };
        } catch (error) {
          if (!controller.signal.aborted) setSourceError(error.message || '暂时无法复核封面原片，请重试。');
          return;
        } finally {
          if (coverCheck.current === controller) {
            coverCheck.current = null;
            if (!controller.signal.aborted) setCheckingCover(false);
          }
        }
      }
      if (onUse(finalDraft, mode, { fromIncoming: draft === incoming }) !== false) close();
      return;
    }
    const ids = new Map(Array.from(matches, ([n, photo]) => [n, photo.id]));
    const confirmed = draft.review.images.flatMap(({ number }) => matches.has(number) ? [matches.get(number)] : []);
    const doc = draft.review.apply(ids);
    const converted = normalizeManuscriptHandoff({ markdown: doc.markdown, photos: confirmed });
    if (!converted.ok) { Toast.warning(converted.message); return; }
    const confirmedDraft = { name: draft.name, title: doc.title, markdown: converted.markdown, photos: converted.photos };
    const confirmedAvailability = manuscriptAvailability(confirmedDraft);
    if (!(mode === 'material' ? confirmedAvailability.material : confirmedAvailability.edit)) return;
    if (onUse(confirmedDraft, mode) !== false) close();
  };
  return <Modal visible title={incoming ? `取用${incoming.name}稿件` : '导入文稿'} width={528} onCancel={close}
      footer={<div className="news-import-actions">
        <Button theme="borderless" onClick={close}>取消</Button>
        <Button disabled={busy || checkingCover || !availability.material} onClick={() => take('material')}>{material.trim() ? '追加为材料' : '用作材料'}</Button>
        <Button type="primary" loading={checkingCover} disabled={busy || checkingCover || !canEdit}
          onClick={() => take('edit')}>{hasDraft ? '替换本稿' : '直接编辑'}</Button>
      </div>}>
      <div className="news-import-preview">
        <strong>{draft.title || draft.name}</strong>
        {sourceError && <span role="alert">{sourceError}</span>}
        {!sourceError && saveError && <p role="alert">{saveError === 'conflict'
          ? '其他页面更新了目标稿，未导入。请先核对两份稿件。'
          : '本机未能保存稿件。请释放空间后重试，当前选图仍保留。'}</p>}
        {draft.tableLayoutWarnings > 0 && <span role="status">
          有 {draft.tableLayoutWarnings} 个表格的行列或合并布局无法完整导入。已按原顺序保留可读取的内容，请核对。
        </span>}
        <ManuscriptPreview body={draft.text ?? draft.markdown} />
        {draft.previewTables?.length > 0 && <div className="news-import-tables">
          <span>表格可横向滚动核对。</span>
          {draft.previewTables.map((table, index) => <PreviewBody key={index} className="news-import-table"
            role="region" aria-label={`表格 ${index + 1}`} tabIndex={0} value={table} />)}
        </div>}
        {hashtags?.length > 0 && <span>带入话题：{hashtags.join('、')}</span>}
        {Review && <Review images={draft.review.images} workspaceId={workspaceId} selectedPhotos={selectedPhotos}
          matches={matches} onChange={setMatches} />}
        {omitted > 0 && <span>{Review ? `未确认的 ${omitted} 张配图将略过。` : `已略过 ${omitted} 张文档配图，可从相册重新选图。`}</span>}
        {draft.unlinkedImages > 0 && <span role="status">有 {draft.unlinkedImages} 张正文配图未关联可用图库照片，将略过。可从相册重新选图。</span>}
        {draft.photos?.length > 0 && <span>带入 {draft.photos.length} 张图库照片。</span>}
        {availability.photoReview && <span role="status">{availability.photoReview.message}</span>}
        {hasDraft && <span>{incoming ? '替换会同时更新正文和配图，可撤销。' : '替换后可撤销。'}追加材料会保留现有正文。</span>}
      </div>
    </Modal>;
}

const videoDestination = MEDIA_STUDIO_PLATFORMS.find(item => item.editor === 'video');
const destinationType = channel => channel.editor === 'video' ? 'video' : isSocialChannel(channel.key) ? 'social' : 'article';

function prepareTransfer({ source, content, note, photos, open }) {
  // The layout editor serializes its canvas lazily. Keep that work outside its typing path.
  if (!open && content.read) return null;
  const social = Boolean(note);
  const title = (social ? note.title : content.title) || '';
  if (!open && (title.trim() || note?.text.trim())) return null;
  const text = social ? note.text : articleBodyMarkdown(content.markdownText, title);
  const excerpt = social ? text : newsPlainText(text);
  if (!open && excerpt.trim()) return null;
  const hashtags = manuscriptTopics(note || content);

  const name = CHANNELS.find(item => item.key === source)?.name || '当前';
  const options = {
    photos: social ? restoreManuscriptCaptions(note.photos, photos) : content.photos,
    selectedPhotos: photos,
    deliveryPhotoIds: social ? content.extra?.deliveryPhotoIds ?? note.photos.map(p => p.id) : [],
    reportUnlinkedImages: !social && source !== 'wechat_article',
  };
  const gallery = normalizeManuscriptHandoff({ ...options, markdown: social ? '' : text });
  const article = social ? normalizeManuscriptHandoff({
    ...options, markdown: plainTextToManuscriptMarkdown(text), appendUnplaced: true,
  }) : gallery;
  function prepare(target, converted) {
    if (!converted.ok) return { error: converted.message };
    const photoReview = target === 'social' && (content.read?.().photoReview || converted.photoReview);
    const draft = {
      target, title, markdown: social && target === 'social' ? text : converted.markdown,
      photos: converted.photos, name, unlinkedImages: target === 'social' ? converted.unlinkedImages : undefined,
      text, plain: social, hashtags, ...(photoReview && { photoReview }),
    };
    const available = manuscriptAvailability(draft);
    if (available.edit) return { draft };
    // A conflict needs an explanation at the chosen destination. Only a
    // genuinely empty handoff should remove an editor from the menu.
    return available.photoReview ? { error: available.photoReview.message } : null;
  }
  return {
    article: prepare('article', article),
    social: prepare('social', gallery),
    video: excerpt.trim() ? { draft: { title, text: excerpt, name } } : null,
  };
}

export function TransferManuscript({ source, home, content, note, photos, onTransfer, disabled }) {
  const [open, setOpen] = React.useState(false);
  const destinations = [...CHANNELS.filter(item => item.key !== home && item.key !== source), videoDestination];
  const prepared = React.useMemo(() => onTransfer && (!disabled || open)
    ? prepareTransfer({ source, content, note, photos, open })
    : null, [source, content, note, photos, open, onTransfer, disabled]);
  if (!onTransfer) return null;
  const available = prepared ? destinations.filter(item => prepared[destinationType(item)]) : destinations;
  function transfer(destination) {
    const option = prepared?.[destinationType(destination)];
    if (disabled || !option) return;
    if (option.error) { Toast.warning(option.error); return; }
    const draft = { ...option.draft };
    if (destination.editor === 'video') draft.takenAt = Date.now();
    if (destination.key === 'wechat_article' && isSocialChannel(source)) {
      const first = draft.photos?.[0];
      const photoId = parseRecordId(first?.id);
      if (photoId) draft.socialCoverCandidate = { photoId, projectId: parseRecordId(first.projectId) };
    }
    if (onTransfer(destination, draft)) setOpen(false);
  }
  return <>
    <Button size="small" theme="borderless" className="news-tool-secondary" title="转到其他平台" aria-label="转到其他平台"
      icon={<ArrowRightLeft size={16} />} disabled={disabled || !available.length} onClick={() => setOpen(true)}><span>转到其他平台</span></Button>
    {open && <Modal visible title="选一个编辑台" width={414} onCancel={() => setOpen(false)} footer={null}>
      <div className="news-transfer-list">
        {available.length ? <p>图文稿可带上文字和配图，视频文案可摘选正文。</p>
          : <p role="status">{content.read?.().message || '当前稿件没有可转出的内容'}</p>}
        {available.map(item => <Button key={item.key} disabled={disabled} onClick={() => transfer(item)}>
          {item.editor === 'video' ? '视频发布文案' : item.name}
        </Button>)}
      </div>
    </Modal>}
  </>;
}

export { manuscriptMaterialText as materialText };
