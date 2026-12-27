import { localMinute } from './utils/projectCalendar';
import { hasOpenModal, isComposingKey } from './utils/keyboard';
import ComposerCardAction from './wechat/ComposerCardAction';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { changedCreationReceipt, createClientRequestId } from './utils/clientRequestId';
import { parseRecordId } from './utils/recordId';
import { PREVIEW_IMG, isPlaceholderImage } from './wechat/imagePlaceholders';
import { photoCardContent, photoCardSource, replacePickedRawPhoto } from './wechat/pickerPhoto';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import useNavigation from './useNavigation';
import { copyText } from './utils/clipboard';
import { describeLayoutOmissions, semanticLayoutExport } from './wechat/layoutSemanticExport';
import { readErrorBody } from './services/httpError.mjs';
import DOMPurify from './utils/articlePurifier';
import PreviewBody from './ui/PreviewBody';
import { Layout, Button, Input, Modal, Toast, Typography, Empty } from './ui';
import { ImportManuscript, materialText, TransferManuscript } from './NewsIntake';
import PublishedReference from './PublishedReference';
import { makePublishedWechatDraft, publicationClip } from './utils/publicationClips';
import { manuscriptSourceCheck } from './utils/manuscriptHandoff';
import { isSocialChannel } from './utils/mediaPlatforms';
import { newsPlainText } from './utils/newsPlainText';
import { includeLayoutCover, layoutCoverChoices, layoutCoverUrl, layoutManuscriptSource, matchesLayoutCover } from './wechat/layoutManuscriptTransfer';
import { coverIdentity, sameCoverRendition, setCoverSlot } from './wechat/coverIdentity';
import { NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';
import { getPhotoId } from './utils/photoMedia';
import { recheckDraftPhotos } from './services/wechatRecoveryPhotosService';
import { requestOriginalBatch } from './utils/galleryOriginals';
import useComposerStationPhotos from './wechat/useComposerStationPhotos';
import { request } from './services/request';
import { assertCurrentSession, getToken, sessionHeaders, tabWorkspaceHeaders } from './services/sessionToken';
import {
  listCompositions, saveComposition, getComposition, updateComposition, deleteComposition,
  isArchiveChangedError, isArchiveLimitError, getArchiveLimitFromError,
} from './services/wechatCompositionService';
import { THEME_PRESETS, BUILTIN_BLOCKS_BY_ID, applyBlock } from './wechat/themes';
import { copyWechatRichText, copyWechatSvgSource, renderClipboardArticle, renderClipboardPreview, renderLinkedWechatPreview } from './wechat/wechatExport';
import { buildWechatMobilePreview, PREVIEW_SIZE_MESSAGE } from './wechat/wechatMobilePreview';
import { checkDelivery, checkDeliveryCovers, failedPhotoIssues, inspectClipboardOutput } from './wechat/deliveryCheck';
import { useNewsImageDownload } from './wechat/useNewsImageDownload';
import { missingRequiredFields } from './utils/wechatRequiredFields';
import useDeferredComponent from './ui/useDeferredComponent';
import ComposerToolRail from './wechat/ComposerToolRail';
import AlbumPanel from './wechat/AlbumPanel';
import FavoritesPanel from './wechat/FavoritesPanel';
import deferredDialog from './ui/deferredDialog';
import RawImagesModal from './wechat/RawImagesModal';
import useComposerFavorites from './wechat/useComposerFavorites';
import { makeUid, markdownToDoc, docToPreview, docToPlainText, splitPastedToParagraphs, rawBlockPreview, sanitizeRawHtml, sanitizeParaHtml, replaceRawPhotoSrc, listRawPhotos, listLayoutPhotos, listRawPhotoGroups } from './wechat/docModel';
import { ARTICLE_TEMPLATES, draftPlaceholders, fillTemplateDraft } from './wechat/articleTemplates';
import TemplatePanel from './wechat/TemplatePanel';
import { autoTagThemeColors, detectThemePrimary } from './wechat/themeColor';
import { replaceBlockStyle, replacementError, versionedStyle } from './wechat/styleReplacement';
import { GALLERY_STYLES_BY_ID, galleryStyleHtml } from './wechat/galleryStyles';
import { isObservedGallery, observedGalleryHtml } from './wechat/observedGallery';
import { imageRunForUid } from './wechat/imageGroups';
import { createManualDraftEditor, useManualCompositionDrafts } from './useManualCompositionDrafts';
import { articleKey, wechatDraftKey, hasWechatDraft, compositionBackupKind, compositionName, ARCHIVE_NAME_LIMIT, readDraftSnapshot } from './utils/wechatDraftState';
import { articleBodyMarkdown } from './utils/newsArticle';
import { MAX_WECHAT_GROUP_PHOTOS } from './utils/newsImageGroups';
import useWechatDraftRecovery from './useWechatDraftRecovery';
import useComposerDraftQueue from './wechat/useComposerDraftQueue';
import useComposerStyleDrawer from './wechat/useComposerStyleDrawer';
import { createComposerHistory } from './wechat/composerHistory';
import { layoutSampleReferences, wechatSampleReference } from './wechat/sampleReferences';
import { IconSparkleAI, IconEditStroked, IconTrash } from './ui/icons';
import './wechat/composer.css';

const { Header, Content } = Layout;
const { Text } = Typography;
// 打开存档时与正文并行加载，直达编辑态时在首帧前发起。失败后允许重新请求。
let canvasImport;
function loadCanvasEditor() {
  if (!canvasImport) {
    canvasImport = import(/* webpackChunkName: "wechat-canvas" */ './wechat/CanvasEditor');
    canvasImport.catch(() => { canvasImport = null; });
  }
  return canvasImport;
}

const PhotoPickerModal = deferredDialog(
  () => import(/* webpackChunkName: "wechat-photo-picker" */ './wechat/PhotoPickerModal'), '选择照片');
const ImageEditorModal = deferredDialog(
  () => import(/* webpackChunkName: "wechat-image-editor" */ './wechat/ImageEditorModal'), '图片编辑');
const ImportPreviewModal = deferredDialog(
  () => import(/* webpackChunkName: "wechat-import-preview" */ './wechat/ImportPreviewModal'), '导入预览');
const ArticlePreviewModal = deferredDialog(
  () => import(/* webpackChunkName: "wechat-article-preview" */ './wechat/ArticlePreviewModal'), '推文预览');
const AIImageFillModal = deferredDialog(
  () => import(/* webpackChunkName: "wechat-image-fill" */ './wechat/AIImageFillModal'), 'AI 配图');

const loadSources = () => import(/* webpackChunkName: "wechat-publication-sources" */ './wechat/PublicationSources');
function PublicationSources(props) {
  const { Component, failed, retry } = useDeferredComponent(loadSources);
  if (Component) return <Component {...props} />;
  return failed ? <Button size="small" theme="borderless" onClick={retry}>重试加载出处</Button> : null;
}

const DEFAULT_THEME_KEY = 'minimal';
const EMPTY_STYLES = [];

// ── 草稿 vs 存档 ─────────────────────────────────────────────────
// 草稿（本节 DRAFT_KEY）：自动保存、单份、只存在本机 localStorage，画布任何变化都会静默写回，
// 标记"最近一次编辑状态"；换设备/清缓存/隐私模式即丢失，用户无感知、无需操作。
// 存档（下方 wechatCompositionService 对接 /api/wechat-compositions）：手动触发、可存多份、
// 落在服务端数据库、按用户隔离、跨设备可见；用户主动点「存档」保存一份具名快照，
// 点「存档记录」浏览/载入/覆盖/删除。两者互不依赖：载入或覆盖存档不会清空/暂停草稿的自动
// 持久化，画布状态变化后仍会照常写回 DRAFT_KEY（载入存档后的画布也会被当作新的草稿状态保存）。
const TITLE_LIMIT = 64;
const DIGEST_LIMIT = 120;

// 样式库面板：类型 tab 与每类的微缩预览示例文案
const BLOCK_TYPES = [
  { key: 'h2', name: '标题', sample: '标题样式' },
  { key: 'h3', name: '小标题', sample: '小标题样式' },
  { key: 'body', name: '正文', sample: '这是一段正文示例文字，用来预览正文卡片的排版、留白与配色效果。' },
  { key: 'quote', name: '引用', sample: '这是一段引用示例，感谢每一位参与者。' },
  { key: 'divider', name: '分隔线', sample: '' },
  { key: 'imageCard', name: '图片卡', sample: '图注示例' },
  { key: 'imageGroup', name: '组图', sample: '' },
  { key: 'signoff', name: '落款', sample: '— 完 —' },
];
const ACCENT_CHOICES = ['#111111', '#1f4e8c', '#e8590c', '#c0392b', '#2f9e44', '#7048e8', '#0c8599', '#d6336c'];


// 后端样式库行 → 前端 StyleBlock（id 加 db- 前缀避免与内置块撞名；dbId 留给删除接口）
function normalizeDbBlock(row) {
  return {
    id: `db-${row.id}`,
    dbId: row.id,
    type: row.type,
    name: row.name || '导入样式',
    htmlTemplate: row.html_template || row.htmlTemplate || '',
    accentEditable: !!(row.accent_editable || row.accentEditable),
    ...(row.inheritBody === true ? { inheritBody: true } : {}),
    source: row.source === 'observed' ? 'observed' : 'extracted',
    sourceUrl: row.source_url || row.sourceUrl || null,
    sourceTitle: row.sourceTitle, sourceAccount: row.sourceAccount,
    ...(row.type === 'imageGroup' ? { slots: row.slots, galleryKind: row.galleryKind, occurrenceSlots: row.occurrenceSlots,
      sourceImages: row.sourceImages,
      articleId: row.articleId, revisionId: row.revisionId } : {}),
  };
}

// 存档记录里的 updatedAt（ISO 字符串）→ 列表展示用的本地时间短格式；解析失败原样兜底
function formatArchiveTime(iso) {
  return localMinute(iso) || String(iso ?? '').slice(0, 16).replace('T', ' ');
}

// 新建/首次保存未命名推文时的默认文件名（带创建时刻，便于在文件管理器里区分）
function defaultFileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `未命名推文 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function restorePreviewMeta(meta) {
  const fields = ['wxName', 'author', 'publishTime', 'coverBig', 'coverSmall'];
  const restored = Object.fromEntries(fields.map(field => [field, typeof meta?.[field] === 'string' ? meta[field] : '']));
  for (const field of ['coverBig', 'coverSmall']) {
    if (!restored[field].trim()) continue;
    const key = `${field}PhotoId`;
    const storedId = typeof meta?.[key] === 'string' ? parseRecordId(meta[key]) : null;
    const id = storedId || coverIdentity(restored[field]).id;
    if (id) restored[key] = String(id);
  }
  return restored;
}

// The workspace confirms imports before mounting; reading initial state has no side effects.
function buildInitialState(stored, imported) {
  const draft = stored || {};
  const hasImport = !!(imported && (Array.isArray(imported.doc) || imported.title || imported.markdown));
  const input = hasImport ? imported : draft;
  const themeKey = input.themeKey || DEFAULT_THEME_KEY;
  const blockConfig = (input.blockConfig && typeof input.blockConfig === 'object') ? input.blockConfig : null;
  const effective = blockConfig || THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY];

  // Read all fields from the same snapshot. Old drafts can store the body as Markdown.
  let doc = [];
  if (Array.isArray(input.doc) && (hasImport || input.doc.length)) {
    doc = input.doc;
  } else if (typeof input.markdown === 'string' && input.markdown) {
    const markdown = hasImport ? articleBodyMarkdown(input.markdown, input.title) : input.markdown;
    doc = markdownToDoc(markdown, { blockConfig: effective });
  }
  const title = input.title || '';
  const digest = input.digest || '';
  const draftId = parseRecordId(draft.openId);
  const hasBody = doc.length > 0 || Boolean(title.trim() || digest.trim());
  // Older local snapshots don't record whether the server has this text. Recover them as a copy.
  const pendingCreation = !hasImport && typeof draft.pendingCreation?.id === 'string' && typeof draft.pendingCreation.name === 'string'
    ? draft.pendingCreation : null;
  const recover = !hasImport && (pendingCreation || draft.dirty === true || (hasBody && (!draftId || draft.v < 5)));
  const view = hasImport || recover ? 'editor' : 'manager';
  return {
    title,
    digest,
    meta: restorePreviewMeta(input.meta),
    doc,
    themeKey,
    blockConfig,
    sourceDocument: input.sourceDocument || null,
    layoutClips: Array.isArray(input.layoutClips) ? input.layoutClips : [],
    appliedTemplateKey: typeof input.appliedTemplateKey === 'string' ? input.appliedTemplateKey : null,
    historyRevision: input.composerHistoryRevision,
    imported: hasImport,
    view,
    pendingCreation,
    file: recover && !pendingCreation && draftId && draft.v >= 5
      ? { id: draftId, name: draft.openName || '', revision: parseRecordId(draft.revision) } : null,
    dirty: view === 'editor',
  };
}

function WechatComposer({ currentUser, workspaceId, initialArticle = null, active = true, onSnapshotChange, guided = false, loadedCanonicalDraft = false,
  draftStorageKey = null, guidedDraftState, draftSaveHandle, onStartAiWorkflow, onDraftSaved, recoveryDraftKey, onOpenContentDraft, onRemoveContentDraft, preferLibrary = false, onTransfer }) {
  const scopeHeaders = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const draftBase = wechatDraftKey(currentUser?.id, workspaceId);
  const DRAFT_KEY = draftBase && (draftStorageKey === draftBase || draftStorageKey?.startsWith(draftBase + ':')
    ? draftStorageKey : draftStorageKey ? null : draftBase);
  const { queue: queueDraft, flush: flushDraft, cancel: cancelDraft } = useComposerDraftQueue(DRAFT_KEY, loadedCanonicalDraft);
  const composerRoot = React.useRef(null);
  const [creationOpen, setCreationOpen] = React.useState(false);
  const [legacyAvailable, setLegacyAvailable] = React.useState(() => {
    try { return !guided && hasWechatDraft(readDraftSnapshot('wechat-composer-draft').draft); } catch { return false; }
  });
  const [manualEditor] = React.useState(() => guided ? null : createManualDraftEditor(DRAFT_KEY));
  const [initial] = React.useState(() => {
    const stored = manualEditor?.initial || readDraftSnapshot(DRAFT_KEY);
    return { ...buildInitialState(stored.draft, initialArticle),
      ...(guided && !guidedDraftState ? { localDraftVersion: { raw: stored.raw, revision: stored.draft?.workspaceSavedRevision } } : {}) };
  });
  const localDraftState = React.useRef(initial.localDraftVersion || { raw: null });
  const [title, setTitle] = React.useState(initial.title);
  const [digest, setDigest] = React.useState(initial.digest);
  const [sourceDocument, setSourceDocument] = React.useState(initial.sourceDocument);
  // 推文预览元信息：公众号名/作者/时间 + 大小图封面（仅用于「推文预览」的文章页与卡片，不进正文）
  const [previewMeta, setPreviewMeta] = React.useState(initial.meta);
  const [articlePreviewOpen, setArticlePreviewOpen] = React.useState(false);
  const [deliveryReview, setDeliveryReview] = React.useState(null);
  const deliveryCoverRequest = React.useRef(null);
  const [rawImagesUid, setRawImagesUid] = React.useState(null); // 「本块图片」列表弹层目标块 uid
  const setMetaField = React.useCallback((field, val, photoId) => setPreviewMeta(meta =>
    field === 'coverBig' || field === 'coverSmall' ? setCoverSlot(meta, field, val, photoId) : { ...meta, [field]: val }), []);
  // 主题模板 UI 已移除：themeKey 仅作为 blockConfig 未自定义时的预设兜底键保留（草稿兼容）。
  // setThemeKey 平时不用（没有主题选择 UI），仅供"载入存档"时按存档记录的 themeKey 恢复兜底预设。
  const [themeKey, setThemeKey] = React.useState(initial.themeKey);
  // 样式块自选：blockConfig=null 表示跟随主题预设；一旦在样式库里挑过块即转为自定义配置
  const [layout, setLayout] = React.useState(() => ({
    doc: initial.doc, blockConfig: initial.blockConfig, appliedTemplateKey: initial.appliedTemplateKey,
  }));
  const { doc, blockConfig } = layout;
  const layoutRef = React.useRef(layout);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const isMobile = useMaxWidth(768);
  const compact = useMaxWidth(520);
  const narrowStyles = useMaxWidth(968);
  const [digestOpen, setDigestOpen] = React.useState(false);

  // ── 画布文档（v3 编辑主源）────────────────────────────────
  const [selectedUid, setSelectedUid] = React.useState(null);
  const canvasRegionRef = React.useRef(null);
  const titleInputRef = React.useRef(null);
  const digestInputRef = React.useRef(null);
  const styleToggleRef = React.useRef(null);
  const styleCloseRef = React.useRef(null);
  const canvasApiRef = React.useRef(null); // CanvasEditor 命令式句柄（insertIntoRawCaret 容器内嵌套插入）
  const HISTORY_KEY = DRAFT_KEY ? `${DRAFT_KEY}:history` : null;
  const historyRef = React.useRef(null);
  const persistedHistory = React.useRef(null);
  if (!historyRef.current) {
    const recoveredKey = manualEditor?.initial?.key;
    // A staged replacement may have the same text as the outgoing draft.
    const keys = initial.imported && !loadedCanonicalDraft ? [] : [recoveredKey && recoveredKey + ':history', HISTORY_KEY];
    historyRef.current = createComposerHistory(layout, initial.historyRevision, keys);
  }
  const [historyTick, setHistoryTick] = React.useState(0); // 撤销/重做按钮禁用态的重渲信号
  const [replaceTarget, setReplaceTarget] = React.useState(null); // 换样式模式：目标块 uid
  const [pendingStyle, setPendingStyle] = React.useState(null);
  // 中转站选图目标：null=插新图块；uid 字符串=给 imageCard 块换图；{uid, imgIndex}=替换 raw 块内第 N 张图
  const [pickerTarget, setPickerTarget] = React.useState(null);
  const pickerIntent = React.useRef(null);

  const applyLayoutChange = React.useCallback((patch, { transient } = {}) => {
    const current = layoutRef.current;
    // 当前模板随画布保留，标题和摘要的变更记录只属于改写它们的那一步。
    const next = { doc: current.doc, blockConfig: current.blockConfig, appliedTemplateKey: current.appliedTemplateKey, ...patch };
    if (next.doc !== current.doc || next.blockConfig !== current.blockConfig || next.templateChange) {
      layoutRef.current = next;
      setLayout(next);
    }
    if (!transient) {
      const commitTyping = !Object.hasOwn(patch, 'doc') || Object.hasOwn(patch, 'appliedTemplateKey');
      if (commitTyping && historyRef.current.current().doc !== current.doc) {
        historyRef.current.push(current);
      }
      historyRef.current.push(layoutRef.current);
      setHistoryTick(t => t + 1);
    }
  }, []);

  const applyDocChange = React.useCallback((doc, options) => {
    applyLayoutChange({ doc }, options);
  }, [applyLayoutChange]);

  // Excerpts belong only to the local draft, including those needed by redo.
  const [layoutClips, setLayoutClips] = React.useState(initial.layoutClips);

  // ── 推文模板：套用 / 追加 / AI 填充 ──────────────────────────
  const [aiImageOpen, setAiImageOpen] = React.useState(false);

  // 画布中的占位图槽位：imageCard 且 src 是 data: 占位 SVG；语义取 caption「占位图：X」的 X
  const placeholderImageSlots = React.useMemo(() => (doc || [])
    .filter((b) => b.kind === 'styled' && b.type === 'imageCard' && isPlaceholderImage(b.src))
    .map((b) => ({ uid: b.uid, semantic: String(b.caption || '占位图').replace(/^占位图[：:]\s*/, '') || '配图' })), [doc]);

  const appliedTemplateKey = layout.appliedTemplateKey ?? null;
  const [aiBusy, setAiBusy] = React.useState(false);
  const [aiBrief, setAiBrief] = React.useState('');
  const [fillReview, setFillReview] = React.useState([]);

  const blocksFromTemplate = React.useCallback((tpl) => markdownToDoc(tpl.markdown, { blockConfig }), [blockConfig]);

  const docHasContent = React.useMemo(
    () => doc.some((b) => ((b.kind === 'para' || b.kind === 'raw') ? String(b.html || '').trim() : (b.content || b.src))),
    [doc]
  );

  const fillRequest = React.useRef(null);
  const cancelFill = React.useCallback(() => {
    fillRequest.current?.abort();
    fillRequest.current = null;
    setFillReview([]);
    setAiBusy(false);
  }, []);
  React.useEffect(() => () => fillRequest.current?.abort(), [scopeHeaders]);
  React.useEffect(() => { if (!active) cancelFill(); }, [active, cancelFill]);

  const templateDraft = React.useMemo(() => ({ doc, title, digest }), [doc, title, digest]);
  const currentDraft = React.useRef(templateDraft);
  React.useLayoutEffect(() => { currentDraft.current = templateDraft; }, [templateDraft]);

  // 以实际写入时的标题摘要为撤销起点，避免把请求期间的手改或整份文档存进历史差量。
  const applyTemplateEdit = React.useCallback((patch, { title, digest }) => {
    const current = currentDraft.current;
    if (title === current.title && digest === current.digest) {
      applyLayoutChange(patch);
      return;
    }
    applyLayoutChange({ ...patch, templateChange: {
      before: { title: current.title, digest: current.digest }, after: { title, digest },
    } });
    if (title !== current.title) setTitle(title);
    if (digest !== current.digest) setDigest(digest);
  }, [applyLayoutChange]);

  const handleApplyTemplate = React.useCallback((tpl) => {
    if (docHasContent && !window.confirm(`用模板「${tpl.name}」替换整个画布？当前内容将丢失（可撤销一次）。`)) return;
    cancelFill();
    applyTemplateEdit({ doc: blocksFromTemplate(tpl), appliedTemplateKey: tpl.key },
      { title: tpl.titleTemplate || '', digest: tpl.digestTemplate || '' });
    Toast.success(`已套用模板「${tpl.name}」，占位文等待填充`);
  }, [docHasContent, cancelFill, applyTemplateEdit, blocksFromTemplate]);

  const handleAppendTemplate = React.useCallback((tpl) => {
    cancelFill();
    applyLayoutChange({ doc: [...layoutRef.current.doc, ...blocksFromTemplate(tpl)], appliedTemplateKey: tpl.key });
    Toast.success(`已追加模板「${tpl.name}」`);
  }, [cancelFill, applyLayoutChange, blocksFromTemplate]);

  const emptyCanvas = doc.length === 0 || (doc.length === 1 && doc[0].kind === 'para' && !doc[0].html?.trim());
  const slots = React.useMemo(() => draftPlaceholders(templateDraft), [templateDraft]);
  const handleAiFill = async () => {
    if (fillRequest.current || (!slots.length && (!emptyCanvas || !aiBrief.trim()))) return;
    const starter = !slots.length && (ARTICLE_TEMPLATES.find(t => t.key === appliedTemplateKey) || ARTICLE_TEMPLATES[0]);
    const started = currentDraft.current;
    const templateDoc = starter ? blocksFromTemplate(starter) : null;
    const keys = starter ? draftPlaceholders({doc:templateDoc, title:starter.titleTemplate, digest:starter.digestTemplate}) : slots;
    const controller = new AbortController();
    fillRequest.current = controller;
    setFillReview([]);
    setAiBusy(true);
    try {
      const response = await request('/api/wechat-compositions/ai-fill', {
        method: 'POST', headers: scopeHeaders, signal: controller.signal,
        data: { slots: keys.map(key => ({key, label:key})), brief:aiBrief.trim(), titleHint:started.title },
      });
      if (controller.signal.aborted) return;
      // 输入或插入媒体后，画布引用会先于下一次渲染更新。
      const current = { ...currentDraft.current, doc: layoutRef.current.doc };
      if (starter && current.doc !== started.doc) return Toast.info('正文已有修改，已保留当前内容');
      const review = Array.isArray(response.needsReview) ? response.needsReview : [];
      setFillReview(review);
      const input = starter ? { ...current, doc:templateDoc } : current;
      const next = fillTemplateDraft(input, started, response, {title:TITLE_LIMIT, digest:DIGEST_LIMIT});
      const bodyChanged = next.doc.some((block, i) => block !== input.doc[i]);
      if (bodyChanged || next.title !== current.title || next.digest !== current.digest) {
        applyTemplateEdit({ doc: bodyChanged ? next.doc : current.doc,
          appliedTemplateKey: starter && bodyChanged ? starter.key : appliedTemplateKey }, next);
        Toast.success(next.filled ? `已填充 ${next.filled} 项模板内容` : '已更新标题或摘要');
      } else if (!review.length) {
        Toast.info('当前稿件没有可应用的填充内容');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const messages = {AI_FILL_TIMEOUT:'生成超时，可用当前简报重试', AI_FILL_INVALID_JSON:'生成结果中没有可填的文字，可用当前简报重试'};
        Toast.error(messages[error?.message] || (error?.status === 429 ? 'AI 填充太频繁，请稍后再试' : '生成未完成，可检查简报后重试'));
      }
    } finally {
      if (fillRequest.current === controller) { fillRequest.current = null; setAiBusy(false); }
    }
  };

  const navigateHistory = React.useCallback(direction => {
    const current = historyRef.current.current();
    const next = historyRef.current[direction]();
    if (!next) return;
    cancelFill();
    const undo = direction === 'undo';
    const change = (undo ? current : next).templateChange;
    if (change) {
      // 只还原模板改写且之后未被手改的字段。
      const from = undo ? change.after : change.before;
      const to = undo ? change.before : change.after;
      if (from.title !== to.title) setTitle(value => value === from.title ? to.title : value);
      if (from.digest !== to.digest) setDigest(value => value === from.digest ? to.digest : value);
    }
    layoutRef.current = next;
    setLayout(next);
    setSelectedUid(null);
    setHistoryTick(t => t + 1);
  }, [cancelFill]);
  const handleUndo = React.useCallback(() => navigateHistory('undo'), [navigateHistory]);
  const handleRedo = React.useCallback(() => navigateHistory('redo'), [navigateHistory]);

  // ⌘S 保存当前文件（含输入框内触发，拦掉浏览器保存网页对话框）；⌘Z / ⌘⇧Z 撤销/重做
  // （画布不拦截，父级统一处理；输入场景交还浏览器原生撤销）。saveOpen/view 用 ref 读最新值避免闭包过期。
  React.useEffect(() => {
    const onKey = (e) => {
      if (!active || e.defaultPrevented || isComposingKey(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!hasOpenModal() && viewRef.current === 'editor') saveOpenRef.current?.();
        return;
      }
      if (!mod || e.key.toLowerCase() !== 'z' || hasOpenModal()) return;
      const t = e.target;
      const typing = t && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
      if (typing) return;
      e.preventDefault();
      if (e.shiftKey) handleRedo(); else handleUndo();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, handleUndo, handleRedo]);

  const [libraryOpen, setLibraryOpen] = React.useState(false);
  const [libType, setLibType] = React.useState('h2');
  const [sideTab, setSideTab] = React.useState('style'); // 左侧面板顶层 Tab：style|album|fav
  // 秀米式工具栏视图开关（布局模式 / 编辑辅助），仅影响画布显示，不入草稿/导出；单独存本地
  const [layoutMode, setLayoutMode] = React.useState(false);
  const [editAids, setEditAids] = React.useState({ outline: false, index: false, zebra: false });
  React.useEffect(() => {
    try {
      const v = JSON.parse(localStorage.getItem('wechat-composer-view') || 'null');
      if (v && typeof v === 'object') {
        if (typeof v.layoutMode === 'boolean') setLayoutMode(v.layoutMode);
        if (v.editAids && typeof v.editAids === 'object') setEditAids((prev) => ({ ...prev, ...v.editAids }));
      }
    } catch (e) { /* ignore */ }
  }, []);
  React.useEffect(() => {
    try { localStorage.setItem('wechat-composer-view', JSON.stringify({ layoutMode, editAids })); } catch (e) { /* ignore */ }
  }, [layoutMode, editAids]);
  // 已访问过的 Tab 保持挂载（用 display 切换而非卸载），避免切走再切回丢失搜索词/滚动位置；
  // 但首次仍是懒加载——没点过的 Tab 不挂载、不发请求
  const [visitedTabs, setVisitedTabs] = React.useState(() => ({ style: true }));
  const switchSideTab = React.useCallback((key) => {
    setSideTab(key);
    setVisitedTabs((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  const favorites = useComposerFavorites(scopeHeaders, Boolean(visitedTabs.fav));
  const { styleBlock: styleFavs, photo: photoFavs } = favorites.byKind;
  const favoriteBlockKeys = React.useMemo(() => new Set(styleFavs.map((f) => f.refKey)), [styleFavs]);
  const favoritePhotoKeys = React.useMemo(() => new Set(photoFavs.map((f) => String(f.refKey))), [photoFavs]);
  const [styleLibrary, setStyleLibrary] = React.useState(null);
  const myBlocks = styleLibrary?.headers === scopeHeaders && styleLibrary.userId === currentUser?.id
    ? styleLibrary.blocks : EMPTY_STYLES;
  const [styleLibraryFailed, setStyleLibraryFailed] = React.useState(false);
  const styleRequest = React.useRef(null);
  const [reproduceUrl, setReproduceUrl] = React.useState('');
  const importRequest = React.useRef(null);
  const [importing, setImporting] = React.useState(false);
  const [sampleReferencesOpen, setSampleReferencesOpen] = React.useState(false);
  const [importResult, setImportResult] = React.useState(null); // 画布非空时的"替换/追加"确认弹层数据
  const [previewGen, setPreviewGen] = React.useState(false);     // 手机预览：生成中
  const mobilePreviewRequest = React.useRef(null);
  const [previewInfo, setPreviewInfo] = React.useState(null);    // { url, qrCode } | null，非空显示二维码弹层
  const [imgEditTarget, setImgEditTarget] = React.useState(null); // { uid, imgIndex?, src } | null，图片编辑器

  // ── 存档（服务端多份快照）──────────────────────────────────────
  const [archiveSaveOpen, setArchiveSaveOpen] = React.useState(false); // "存档"弹窗：输入名称后 POST
  const [archiveSaveName, setArchiveSaveName] = React.useState('');
  const [archiveList, setArchiveList] = React.useState([]);
  const [archiveListLoading, setArchiveListLoading] = React.useState(false);
  const [archiveListError, setArchiveListError] = React.useState(false);
  // 当前正在处理的行内操作，形如 "<id>:open" | "<id>:dup" | "<id>:delete"；
  // 用来单独给该行按钮加 loading，同时把该行其余按钮禁用，防止同一条文件并发操作
  const [archiveBusyKey, setArchiveBusyKey] = React.useState(null);
  const archiveOpenRef = React.useRef(null);
  const cancelArchiveOpen = React.useCallback(() => {
    const pending = archiveOpenRef.current;
    if (!pending) return;
    archiveOpenRef.current = null;
    setArchiveBusyKey(key => key === pending.key ? null : key);
  }, []);
  React.useLayoutEffect(() => {
    setArchiveBusyKey(key => key?.endsWith(':open') ? null : key);
    return () => { archiveOpenRef.current = null; };
  }, [scopeHeaders, currentUser?.id, currentUser?.organization_id, active]);

  // ── 推文文件管理器 ────────────────────────────────────────────
  // view=manager：文件列表（新建/打开/重命名/复制/删除）；view=editor：画布编辑当前文件。
  // openId=当前编辑的服务端文件 id（null=尚未保存的新推文）；dirty=自上次保存/载入后有改动。
  // 文件列表复用上面的 archiveList* 状态（就是 /api/wechat-compositions 的列表）。
  const [view, setView] = React.useState(preferLibrary ? 'manager' : initial.view);
  // 切到观察页或内容稿时只隐藏工作区，保留画布、选区和命令式句柄。
  const needsCanvas = view === 'editor' || Boolean(archiveBusyKey?.endsWith(':open'));
  const { Component: CanvasEditor, failed: canvasFailed, retry: retryCanvas } =
    useDeferredComponent(loadCanvasEditor, needsCanvas);
  React.useLayoutEffect(() => {
    if (needsCanvas) loadCanvasEditor();
  }, [needsCanvas]);
  React.useEffect(() => {
    setDeliveryReview(null);
    return () => deliveryCoverRequest.current?.abort();
  }, [active, view, workspaceId, doc]);
  const { items: stationItems, confirmPhotos, cancelPick } = useComposerStationPhotos({
    open: pickerOpen, enabled: active && view === 'editor', userId: currentUser?.id, workspaceId,
  });
  const openPhotoPicker = React.useCallback(target => {
    cancelPick();
    pickerIntent.current = { layout: layoutRef.current, target };
    setPickerTarget(target);
    setPickerOpen(true);
  }, [cancelPick]);
  const closePhotoPicker = React.useCallback(() => {
    cancelPick();
    pickerIntent.current = null;
    setPickerOpen(false);
    setPickerTarget(null);
  }, [cancelPick]);
  const closeAiImagePicker = React.useCallback(() => {
    cancelPick();
    setAiImageOpen(false);
  }, [cancelPick]);
  const [parkedManual, setParkedManual] = React.useState(() => preferLibrary && initial.view === 'editor');
  const recovery = useWechatDraftRecovery(view === 'manager' ? recoveryDraftKey : null, onOpenContentDraft, onRemoveContentDraft, scopeHeaders);
  const cancelPendingOpen = React.useCallback(() => {
    cancelArchiveOpen();
    if (recovery.busy?.action === 'open') recovery.busy.controller.abort();
  }, [cancelArchiveOpen, recovery.busy]);
  // 切入推文观察只隐藏稿件库，不能等卸载才取消打开操作。
  const { url: routeUrl } = useNavigation();
  React.useLayoutEffect(() => {
    if (view === 'manager' && (!active || new URL(routeUrl, window.location.origin).searchParams.get('view') === 'monitor')) {
      cancelPendingOpen();
    }
  }, [view, active, routeUrl, cancelPendingOpen]);
  const manualLibrary = useManualCompositionDrafts(manualEditor, view === 'manager');
  const files = view === 'manager' ? [
    ...manualLibrary.drafts.filter(item => !parkedManual || item.key !== manualEditor?.initial?.key),
    ...archiveList.map(item => ({ ...item, key: 'file:' + item.id })),
    ...recovery.drafts.map(item => ({ ...item, recovery: true })),
  ].sort((a, b) => (new Date(b.updatedAt).getTime() || 0) - (new Date(a.updatedAt).getTime() || 0)) : [];
  const [file, setFile] = React.useState(initial.file);
  const [pendingCreation, setPendingCreation] = React.useState(initial.pendingCreation);
  const openId = file?.id ?? null;
  const openName = file?.name || '';
  const saveLock = React.useRef(false);
  const mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [dirty, setDirty] = React.useState(!preferLibrary && initial.dirty);
  const [saving, setSaving] = React.useState(false);
  const [localSaveFailed, setLocalSaveFailed] = React.useState(false);
  const [leavePrompt, setLeavePrompt] = React.useState(null); // {proceed} | null：有未保存改动时的三选一离开确认
  const [saveMode, setSaveMode] = React.useState('new');
  const saveCopy = saveMode === 'changed' || saveMode === 'missing';
  const [renameTargetId, setRenameTargetId] = React.useState(null);
  // loadingRef：程序化整批替换编辑器状态（载入/新建/复位）时置 true，让 dirty 副作用跳过这一批变更；
  // 首帧也当作一次程序化装载跳过，避免挂载即被标脏。
  const loadingRef = React.useRef(true);
  const saveOpenRef = React.useRef(null); // 供全局 ⌘S 读取最新 saveOpen，避免闭包过期
  const viewRef = React.useRef(initial.view);
  const pendingAfterSaveRef = React.useRef(null); // "保存并离开"新推文时：命名保存成功后要执行的后续动作
  React.useEffect(() => { viewRef.current = view; }, [view]);

  // 生效的块配置：自定义优先，否则用当前主题预设
  const effectiveConfig = React.useMemo(
    () => blockConfig || THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY],
    [blockConfig, themeKey]
  );
  const archiveContent = React.useMemo(() => ({ title, digest, doc, meta: previewMeta, themeKey,
    blockConfig: effectiveConfig, sourceDocument, draftKind: 'layout' }),
  [title, digest, doc, previewMeta, themeKey, effectiveConfig, sourceDocument]);
  // Local handoffs and previous versions retain excerpts. Archives and transfers never use this snapshot.
  const workspaceLayout = React.useMemo(() => layoutClips.length ? { ...archiveContent, layoutClips } : archiveContent,
    [archiveContent, layoutClips]);
  const transferSource = React.useMemo(() => layoutManuscriptSource(archiveContent), [archiveContent]);
  const [coverTransfer, setCoverTransfer] = React.useState(null);
  const [exportReview, setExportReview] = React.useState(null);
  const [checkingCover, setCheckingCover] = React.useState(false);
  const [coverTransferError, setCoverTransferError] = React.useState('');
  const coverRequest = React.useRef(null);
  React.useLayoutEffect(() => () => coverRequest.current?.abort(), [scopeHeaders, active]);
  const currentContent = React.useRef(archiveContent);
  React.useLayoutEffect(() => { currentContent.current = archiveContent; }, [archiveContent]);
  const candidatePreview = React.useRef(null);
  React.useLayoutEffect(() => {
    if (!articlePreviewOpen || !active || view !== 'editor') return;
    candidatePreview.current = {};
    return () => { candidatePreview.current = null; };
  }, [articlePreviewOpen, active, view, scopeHeaders]);
  const socialCoverCandidate = sourceDocument?.extra?.socialCoverCandidate;
  const coverCandidateId = parseRecordId(socialCoverCandidate?.photoId);
  const useCoverCandidate = which => {
    const field = which === 'small' ? 'coverSmall' : 'coverBig';
    const visit = candidatePreview.current;
    const draft = currentContent.current;
    if (!visit || !coverCandidateId || draft.meta[field]) return;
    const projectId = parseRecordId(socialCoverCandidate.projectId);
    return confirmPhotos([{ id: coverCandidateId }], ([photo]) => {
      if (projectId && projectId !== parseRecordId(photo.projectId)) {
        Toast.warning('来稿首图已移至其他相册，请重新选图');
        return false;
      }
      if (coverIdentity(photo.url, String(coverCandidateId)).conflict) {
        Toast.warning('封面图库编号不一致，请重新选图');
        return false;
      }
      const url = layoutCoverUrl(photo.url, coverCandidateId);
      setPreviewMeta(meta => meta[field] ? meta : setCoverSlot(meta, field, url, coverCandidateId));
      return true;
    }, () => candidatePreview.current === visit && currentContent.current === draft);
  };
  const clipboardScope = React.useRef(null);
  const clipboardPending = React.useRef(null);
  const [clipboardConfirmation, setClipboardConfirmation] = React.useState(null);
  React.useLayoutEffect(() => {
    clipboardScope.current = {};
    setClipboardConfirmation(null);
    return () => { clipboardScope.current = null; };
  }, [archiveContent, scopeHeaders, active, view]);
  React.useImperativeHandle(draftSaveHandle, () => ({ read: () => workspaceLayout, flush: flushDraft }), [workspaceLayout, flushDraft]);
  // 全局属性写回 blockConfig（body/accent/page）——一改即转为自定义配置，随草稿/文件持久化。
  // patch 是 {body?,accent?,page?} 顶层片段（body/page 传 null=复位默认）；ComposerToolRail 已合好子对象。
  const handleGlobalProps = React.useCallback((patch) => {
    applyLayoutChange({ blockConfig: { ...effectiveConfig, ...patch } });
  }, [effectiveConfig, applyLayoutChange]);
  // 页面级样式（背景/左右留白）→ 画布内联样式对象（导出侧走 docModel.computePageStyleString）
  const pageStyle = React.useMemo(() => {
    const p = effectiveConfig.page || {};
    const st = {};
    if (/^#[0-9a-fA-F]{6}$/.test(String(p.bg || ''))) st.backgroundColor = p.bg;
    if (p.paddingX != null && Number(p.paddingX) > 0) { st.paddingLeft = `${Number(p.paddingX)}px`; st.paddingRight = `${Number(p.paddingX)}px`; }
    return Object.keys(st).length ? st : null;
  }, [effectiveConfig.page]);
  const styleCatalog = React.useMemo(() => {
    const map = { ...BUILTIN_BLOCKS_BY_ID, ...GALLERY_STYLES_BY_ID, ...(sourceDocument?.styleBlocks || {}) };
    // 收藏快照先铺底（原 db 块被删后收藏/草稿仍可渲染），在库的真实块随后覆盖（数据更新鲜）
    styleFavs.forEach((f) => {
      if (f && f.refKey && f.payload && f.payload.htmlTemplate && !map[f.refKey]) {
        map[f.refKey] = { id: f.refKey, ...f.payload };
      }
    });
    myBlocks.forEach((b) => { map[b.id] = b; });
    return map;
  }, [myBlocks, styleFavs, sourceDocument]);
  // The catalog may refresh while a draft is open. An applied style's saved
  // definition takes precedence on the canvas, preview and clipboard.
  const blocksById = React.useMemo(() => ({ ...styleCatalog, ...sourceDocument?.styleBlocks }), [styleCatalog, sourceDocument]);
  const sampleReferences = React.useMemo(() => layoutSampleReferences(doc, sourceDocument, blocksById), [doc, sourceDocument, blocksById]);

  const renderOptions = React.useMemo(() => ({
    blocksById, globalAccent: effectiveConfig.accent, body: effectiveConfig.body, page: effectiveConfig.page,
  }), [blocksById, effectiveConfig.accent, effectiveConfig.body, effectiveConfig.page]);

  // 收藏面板里的多块排版使用正式导出链渲染，确保插入前看到的文字、图片、间距和主题效果
  // 与画布/公众号复制结果一致。
  const renderSnippetPreview = React.useCallback((favorite) => {
    const blocks = favorite && favorite.payload && Array.isArray(favorite.payload.blocks)
      ? favorite.payload.blocks
      : [];
    if (!blocks.length) return rawBlockPreview('<span style="color:#999;font-size:12px">收藏内容为空</span>');
    try {
      return docToPreview(blocks, renderOptions);
    } catch (e) {
      return rawBlockPreview('<span style="color:#999;font-size:12px">预览失败</span>');
    }
  }, [renderOptions]);

  // 推文预览与手机预览共用链接和原版样式，仅在预览打开时渲染。
  const [previewOutput, setPreviewOutput] = React.useState('article');
  const previewBody = React.useMemo(() => {
    if (!articlePreviewOpen) return null;
    try {
      return previewOutput === 'clipboard' ? renderClipboardPreview(doc, renderOptions)
        : renderLinkedWechatPreview(doc, renderOptions, true);
    } catch (e) {
      return null;
    }
  }, [articlePreviewOpen, previewOutput, doc, renderOptions]);

  // 「本块图片」列表：按 svg 分组，供叠层图逐张替换/编辑
  const rawImagesGroups = React.useMemo(() => {
    if (!rawImagesUid) return [];
    const b = doc.find((x) => x.uid === rawImagesUid);
    return b ? listRawPhotoGroups(b.html || '') : [];
  }, [rawImagesUid, doc]);

  React.useEffect(() => () => {
    styleRequest.current?.abort();
    styleRequest.current = null;
  }, [scopeHeaders, currentUser?.id]);

  const loadMyBlocks = React.useCallback(() => {
    if (styleRequest.current) return;
    const controller = new AbortController();
    styleRequest.current = controller;
    setStyleLibraryFailed(false);
    // The microtask lets a discarded mount clean up before starting a request.
    Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      try {
        const response = await request('/api/wechat-style/blocks', { headers: scopeHeaders, signal: controller.signal });
        if (controller.signal.aborted) return;
        const rows = Array.isArray(response?.blocks) ? response.blocks : Array.isArray(response) ? response : [];
        setStyleLibrary({ headers: scopeHeaders, userId: currentUser?.id, blocks: rows.map(normalizeDbBlock) });
      } catch {
        if (!controller.signal.aborted) setStyleLibraryFailed(true);
      }
    });
  }, [scopeHeaders, currentUser?.id]);

  const needsStoredStyles = doc.some(block => String(block.blockId || '').startsWith('db-'))
    || Boolean(blockConfig && Object.values(blockConfig).some(value => typeof value === 'string' && value.startsWith('db-')));
  React.useEffect(() => {
    if (!active || view !== 'editor') return undefined;
    const desktop = window.matchMedia('(min-width: 969px)');
    if (desktop.matches || libraryOpen || needsStoredStyles) { loadMyBlocks(); return undefined; }
    const onDesktop = event => { if (event.matches) loadMyBlocks(); };
    desktop.addEventListener('change', onDesktop);
    return () => desktop.removeEventListener('change', onDesktop);
  }, [active, view, libraryOpen, needsStoredStyles, loadMyBlocks]);



  React.useEffect(() => {
    if (initial.imported && !guided) Toast.success('已导入公众号草稿');
    // 只在挂载时触发一次；initial 本身不随渲染变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancelArticleImport = React.useCallback(() => {
    importRequest.current?.abort();
    importRequest.current = null;
    setImporting(false);
    setImportResult(null);
  }, []);
  React.useLayoutEffect(() => cancelArticleImport, [active, view, scopeHeaders, currentUser?.id, cancelArticleImport]);
  const closeStyleDrawer = React.useCallback(() => {
    // 在收起前取消，同一轮返回的结果也不能打开已缓存的预览。
    cancelArticleImport();
    setLibraryOpen(false);
  }, [cancelArticleImport]);
  const styleDrawerId = React.useId();
  const styleDrawerOpen = active && view === 'editor' && narrowStyles && libraryOpen;
  const styleDrawer = useComposerStyleDrawer(styleDrawerOpen, Boolean(importResult || pendingStyle || aiImageOpen),
    closeStyleDrawer, styleToggleRef, styleCloseRef);

  // 编辑器改动即标脏（供"保存/离开确认"判断）。整批程序化装载（载入文件/新建/复位）由 loadingRef 跳过；
  // 首帧也跳过（loadingRef 初值 true），避免挂载即被标脏。
  // 在布局提交阶段标记，让紧接着触发的离页保存能取到第一次编辑。
  React.useLayoutEffect(() => {
    if (loadingRef.current) { loadingRef.current = false; return; }
    setDirty(true);
  }, [archiveContent]);

  const writeLocalDraft = React.useCallback((attempt, edited, notify = true) => {
    if (!DRAFT_KEY || view !== 'editor' || (manualEditor && !edited)) return;
    let historyKey = manualEditor?.historyKey || HISTORY_KEY;
    const last = persistedHistory.current;
    const historyRevision = last?.layout === layout && last.tick === historyTick ? last.revision : createClientRequestId();
    let conflict = '';
    try {
      const draft = { ...archiveContent, blockConfig, composerHistoryRevision: historyRevision, v: 5, openId, openName, revision: file?.revision, dirty: edited,
        appliedTemplateKey: layout.appliedTemplateKey || undefined,
        layoutClips: layoutClips.length ? layoutClips : undefined,
        ...(attempt ? { pendingCreation: attempt } : {}) };
      if (manualEditor) {
        manualEditor.save(draft);
        // Manual editing forks the opened draft. Its recovery record and
        // history share a key, independent of the workspace's active article.
        const key = historyKey.slice(0, -':history'.length);
        localDraftState.current = { key, raw: localStorage.getItem(key) };
      } else {
        const state = (guidedDraftState || localDraftState).current;
        if (guided && (state.blocked || localStorage.getItem(DRAFT_KEY) !== state.raw)) {
          state.blocked = true;
          conflict = 'conflict';
          const base = wechatDraftKey(currentUser?.id, workspaceId);
          if (!base) throw Error('Draft recovery requires a local draft scope');
          const previous = state.conflict;
          const key = previous && localStorage.getItem(previous.key) === previous.raw
            ? previous.key : articleKey(base, createClientRequestId());
          // Recovery copies are independent drafts in the existing local library.
          const raw = JSON.stringify({ ...draft, openId: null, openName: '', revision: undefined,
            pendingCreation: undefined, dirty: true, savedAt: Date.now() });
          localStorage.setItem(key, raw);
          state.conflict = { key, raw };
          historyKey = key + ':history';
          conflict = 'conflict-copy';
        } else {
          const revision = createClientRequestId();
          const raw = JSON.stringify({ ...draft, workspaceSavedRevision: revision });
          localStorage.setItem(DRAFT_KEY, raw);
          state.raw = raw;
          state.revision = revision;
        }
      }
      if (notify) { setLocalSaveFailed(Boolean(conflict)); onDraftSaved?.(!conflict, conflict); }
    } catch {
      if (notify) { setLocalSaveFailed(true); onDraftSaved?.(false, conflict); }
      return false;
    }
    if (last?.key === historyKey && last.revision === historyRevision) return;
    historyRef.current.persist(historyKey, layout, historyRevision);
    persistedHistory.current = { key: historyKey, layout, tick: historyTick, revision: historyRevision };
  }, [DRAFT_KEY, HISTORY_KEY, manualEditor, guided, guidedDraftState, currentUser?.id, workspaceId,
    view, archiveContent, blockConfig, openId, openName, file?.revision, layout, historyTick, layoutClips, onDraftSaved]);
  React.useLayoutEffect(() => {
    if (!DRAFT_KEY || view !== 'editor' || (manualEditor && !dirty)) return;
    queueDraft(notify => writeLocalDraft(pendingCreation, dirty, notify));
  }, [DRAFT_KEY, view, manualEditor, queueDraft, writeLocalDraft, pendingCreation, dirty]);
  // Applying a layout is an explicit handoff. Commit it before any subsequent typing is coalesced.
  React.useEffect(() => { if (guided && initial.imported) flushDraft(); }, [guided, initial.imported, flushDraft]);
  React.useLayoutEffect(() => { if (!active) flushDraft(); }, [active, flushDraft]);
  React.useLayoutEffect(() => {
    if (!guided || !active || view !== 'editor') return undefined;
    // Workflow actions outside the canvas can read the draft before they switch views.
    const flushBeforeWorkflowAction = event => {
      if (composerRoot.current && !event.composedPath().includes(composerRoot.current)) flushDraft();
    };
    document.addEventListener('click', flushBeforeWorkflowAction, true);
    return () => document.removeEventListener('click', flushBeforeWorkflowAction, true);
  }, [guided, active, view, flushDraft]);
  React.useEffect(() => {
    onSnapshotChange?.(workspaceLayout);
  }, [onSnapshotChange, workspaceLayout]);

  // 在画布中插入一个新块：有选中块插其后，否则追加末尾；返回新块 uid
  const insertDocBlock = React.useCallback((block, position, nextConfig) => {
    const withUid = { ...block, uid: makeUid() };
    const next = [...doc];
    const idx = selectedUid ? next.findIndex((b) => b.uid === selectedUid) : -1;
    next.splice(position ?? (idx >= 0 ? idx + 1 : next.length), 0, withUid);
    applyLayoutChange({ doc: next, ...(nextConfig ? { blockConfig: nextConfig } : {}) });
    setSelectedUid(withUid.uid);
    return withUid.uid;
  }, [doc, selectedUid, applyLayoutChange]);

  const insertPanelPhoto = React.useCallback((photo, position) => {
    const content = photoCardContent(photo);
    if (!content.src) { Toast.warning('该照片缺少可用地址'); return; }
    insertDocBlock({ kind: 'styled', type: 'imageCard', blockId: effectiveConfig.imageCard, ...content, accent: null }, position);
    Toast.success('已插入图片卡');
  }, [effectiveConfig.imageCard, insertDocBlock]);

  const confirmCanvasPhotos = React.useCallback((items, apply, isTargetCurrent) => {
    const expectedLayout = layoutRef.current;
    return confirmPhotos(items, fresh => {
      if (layoutRef.current !== expectedLayout) {
        Toast.warning('画布已变化，请重新选择照片和位置');
        return false;
      }
      return apply(fresh);
    }, isTargetCurrent);
  }, [confirmPhotos]);

  const choosePanelPhoto = React.useCallback((photo, position) => {
    void confirmCanvasPhotos([photo], ([item]) => insertPanelPhoto(item, position));
  }, [confirmCanvasPhotos, insertPanelPhoto]);

  const handleApplyImagePicks = React.useCallback(picks => {
    if (!picks.length) return false;
    return confirmCanvasPhotos(picks.map(({ item }) => item), fresh => {
      const byUid = new Map(picks.map(({ uid }, index) => [uid, fresh[index]]));
      let replaced = 0;
      const next = layoutRef.current.doc.map(block => {
        const item = byUid.get(block.uid);
        if (!item || block.type !== 'imageCard' || !isPlaceholderImage(block.src)) return block;
        replaced++;
        return { ...block, ...photoCardContent(item) };
      });
      if (!replaced) return false;
      applyDocChange(next);
      Toast.success(`已替换 ${replaced} 张占位图（图注同步为照片描述）`);
      return true;
    });
  }, [applyDocChange, confirmCanvasPhotos]);

  // 复核通过后的选图：pickerTarget 按形态分发——对象={uid,imgIndex} 替换 raw 内第 N 图，
  // 字符串=imageCard 换图，null=插入新图片卡块
  const insertPhoto = React.useCallback((item) => {
    const source = photoCardSource(item);
    const url = source.src;
    if (!url) { Toast.warning('该照片缺少可用地址'); return; }
    if (pickerTarget && typeof pickerTarget === 'object' && pickerTarget.cover) {
      const identity = coverIdentity(url, String(source.photoId));
      if (identity.conflict) { Toast.warning('封面图库编号不一致，请重新选图'); return false; }
      setMetaField(pickerTarget.cover === 'small' ? 'coverSmall' : 'coverBig', layoutCoverUrl(url, source.photoId), source.photoId);
      Toast.success('已设置封面');
    } else if (pickerTarget?.insertStyle) {
      const blockId = pickerTarget.insertStyle;
      insertDocBlock({ kind: 'styled', type: 'imageCard', blockId, ...photoCardContent(item), accent: null },
        undefined, effectiveConfig.imageCard === blockId ? null : { ...effectiveConfig, imageCard: blockId });
      Toast.success('已插入图片卡');
    } else if (pickerTarget && typeof pickerTarget === 'object') {
      const { uid, imgIndex } = pickerTarget;
      const previous = doc.find(block => block.uid === uid && block.kind === 'raw');
      if (!previous) return false;
      const html = replacePickedRawPhoto(previous.html || '', imgIndex, source);
      if (html !== previous.html) {
        applyDocChange(doc.map(block => block === previous ? { ...block, html } : block));
        Toast.success('已替换图片');
      }
    } else if (pickerTarget) {
      const previous = doc.find(block => block.uid === pickerTarget && block.type === 'imageCard');
      if (!previous) return false;
      if (previous.src !== url || previous.photoId !== source.photoId || previous.altText !== source.altText) {
        applyDocChange(doc.map(block => block === previous ? { ...block, ...source } : block));
        Toast.success('已替换图片');
      }
    } else {
      insertPanelPhoto(item);
    }
    closePhotoPicker();
    return true;
  }, [pickerTarget, doc, applyDocChange, insertDocBlock, insertPanelPhoto, setMetaField, effectiveConfig, closePhotoPicker]);

  const choosePickerPhoto = item => {
    const intent = pickerIntent.current;
    if (!intent) return;
    if (intent.layout !== layoutRef.current || intent.target !== pickerTarget) {
      Toast.warning('画布已变化，请重新打开选图');
      return;
    }
    void confirmCanvasPhotos([item], ([photo]) => insertPhoto(photo), () => pickerIntent.current === intent);
  };

  const titleLen = React.useMemo(() => Array.from(String(title || '')).length, [title]);
  const digestLen = React.useMemo(() => Array.from(String(digest || '')).length, [digest]);
  const titleOver = titleLen > TITLE_LIMIT;
  const digestOver = digestLen > DIGEST_LIMIT;

  // ── 样式库交互 ────────────────────────────────────────────────

  const pickStyle = React.useCallback(id => versionedStyle(styleCatalog[id],
    currentContent.current.sourceDocument?.styleBlocks), [styleCatalog]);
  const keepStyleSnapshot = React.useCallback(style => {
    if (!style?.id.startsWith('db-') || style.type === 'imageGroup') return;
    setSourceDocument(current => {
      if (current?.styleBlocks?.[style.id]) return current;
      return { ...current, styleBlocks: { ...current?.styleBlocks, [style.id]: style } };
    });
  }, []);
  const requestStyleReplacement = React.useCallback((uid, id) => {
    const block = currentDraft.current.doc.find(item => item.uid === uid);
    const style = pickStyle(id);
    const error = style?.type === 'imageGroup' ? replaceBlockStyle(currentDraft.current.doc, uid, style).error : replacementError(block, style);
    if (error) { Toast.warning(error); return; }
    if (block.blockId === style.id || (style.type === 'imageGroup' && block.galleryStyle === id)) { Toast.info('已使用此样式'); return; }
    setSelectedUid(uid);
    setPendingStyle({ uid, style });
  }, [pickStyle]);

  const confirmStyleReplacement = () => {
    if (!pendingStyle) return;
    const result = replaceBlockStyle(currentDraft.current.doc, pendingStyle.uid, pendingStyle.style);
    if (result.error) { Toast.warning(result.error); setPendingStyle(null); return; }
    if (result.changed) { keepStyleSnapshot(pendingStyle.style); applyDocChange(result.doc); }
    setSelectedUid(pendingStyle.uid);
    setPendingStyle(null);
    setReplaceTarget(null);
    if (isMobile) closeStyleDrawer();
    Toast.success('已替换样式');
  };

  const replacementPreview = React.useMemo(() => {
    if (!pendingStyle) return '';
    const { style } = pendingStyle;
    const result = replaceBlockStyle(doc, pendingStyle.uid, style);
    if (result.error) return '';
    const block = result.doc.find(item => item.uid === pendingStyle.uid);
    const previewDoc = style.type === 'imageGroup'
      ? imageRunForUid(result.doc, pendingStyle.uid).items.map(item => item.block) : [block];
    return docToPreview(previewDoc, { blocksById: { ...blocksById, [style.id]: style },
      globalAccent: effectiveConfig.accent, body: effectiveConfig.body });
  }, [pendingStyle, doc, blocksById, effectiveConfig]);

  // 每种类型插入新块时的默认内容
  const DEFAULT_CONTENT = React.useMemo(() => ({
    h2: '在这里输入标题', h3: '在这里输入小标题', body: '在这里输入正文段落', quote: '在这里输入引用内容', signoff: '— 完 —',
  }), []);

  // 把一个样式块渲染成可嵌入容器的 HTML（文字块带默认文案,divider 无内容）。
  // 用 sanitizeRawHtml 清洗（与 raw 块统一口径,RAW_FORBID_TAGS 最全）——插入后本就会再过一次
  // sanitizeRawHtml,源头即用同一函数可消除清洗口径不一致的窗口。
  const renderStyleBlockHtmlForNest = React.useCallback((type, block) => {
    if (!block) return '';
    const raw = type === 'divider'
      ? applyBlock(block, { accent: effectiveConfig.accent })
      : applyBlock(block, { content: DEFAULT_CONTENT[type] || '', accent: effectiveConfig.accent });
    return sanitizeRawHtml(raw);
  }, [effectiveConfig.accent, DEFAULT_CONTENT]);

  // 点样式块：换样式模式=替换目标块的样式保内容；否则优先插入到选中 raw 容器的光标处（嵌套），
  // 无有效容器光标时回退为向画布插入新的顶层块。
  const applyBlockPick = React.useCallback((type, id) => {
    if (type === 'imageGroup') {
      const target = replaceTarget || selectedUid;
      if (!target) { Toast.info('请先选中要应用样式的组图'); return; }
      requestStyleReplacement(target, id); return;
    }
    if (replaceTarget) {
      requestStyleReplacement(replaceTarget, id);
      return;
    }
    const style = pickStyle(id);
    keepStyleSnapshot(style);
    const blockId = style?.id ?? id;
    const nextConfig = effectiveConfig[type] === blockId ? null : { ...effectiveConfig, [type]: blockId };
    if (type === 'imageCard') {
      // 选图确认后才插入并更新样式，取消选择不修改稿件。
      openPhotoPicker({ insertStyle: blockId });
      return;
    }
    // 容器内嵌套：光标在某个 raw 容器内时，样式元素插到光标处而非新建顶层块
    const nestHtml = renderStyleBlockHtmlForNest(type, style);
    if (nestHtml && canvasApiRef.current?.insertIntoRawCaret(nestHtml, next =>
      applyLayoutChange({ doc: next, ...(nextConfig ? { blockConfig: nextConfig } : {}) }))) {
      Toast.success('已插入到容器内');
      return;
    }
    insertDocBlock({
      kind: 'styled', type, blockId,
      content: DEFAULT_CONTENT[type] || '', accent: null,
    }, undefined, nextConfig);
  }, [replaceTarget, selectedUid, requestStyleReplacement, effectiveConfig, insertDocBlock, DEFAULT_CONTENT,
    renderStyleBlockHtmlForNest, pickStyle, keepStyleSnapshot, applyLayoutChange, openPhotoPicker]);

  const applyAccent = React.useCallback((hex) => {
    if (hex !== effectiveConfig.accent) handleGlobalProps({ accent: hex });
  }, [effectiveConfig.accent, handleGlobalProps]);

  // 单块微缩预览：提取块模板来自后端（已服务端清洗），此处再过一遍 DOMPurify 兜底
  // All gallery styles share the selected run. Ordinary text edits leave
  // the library untouched when there is no image selection.
  const previewSources = React.useMemo(() => {
    const uid = replaceTarget || selectedUid;
    if (!uid || !doc.some(block => block.uid === uid && block.type === 'imageCard')) return null;
    return imageRunForUid(doc, uid)?.items.map(item => item.block.src).filter(Boolean);
  }, [doc, replaceTarget, selectedUid]);
  const renderBlockPreview = React.useCallback((block) => {
    try {
      if (block.type === 'imageGroup') {
        const source = previewSources || [];
        const count = block.galleryKind === 'carousel' && source.length >= 2 ? source.length : Math.min(block.slots, MAX_WECHAT_GROUP_PHOTOS);
        const images = Array.from({ length: count }, (_, i) => source[i] || PREVIEW_IMG);
        if (isObservedGallery(block)) return rawBlockPreview(observedGalleryHtml(images.map((src, i) => ({ src: source[i] || block.sourceImages?.[i] || src })), block));
        return DOMPurify.sanitize(galleryStyleHtml(images.map(src => `<img src="${String(src).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}" style="display:block;width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;" />`), block.id), { RETURN_DOM_FRAGMENT: true });
      }
      const typeDef = BLOCK_TYPES.find((t) => t.key === block.type);
      const raw = applyBlock(block, {
        content: (typeDef && typeDef.sample) || '示例文本',
        src: PREVIEW_IMG,
        caption: block.type === 'imageCard' ? '图注示例' : '',
        accent: effectiveConfig.accent,
      });
      return DOMPurify.sanitize(raw, { FORBID_TAGS: ['style', 'script', 'iframe'], ADD_ATTR: ['style'], RETURN_DOM_FRAGMENT: true });
    } catch (e) {
      return rawBlockPreview('<span style="color:#999;font-size:12px">预览失败</span>');
    }
  }, [effectiveConfig.accent, previewSources]);

  // ── 全文复现：把别人的推文完整解析成 raw 块导入画布（文字/图片/排版全保留）──────

  // raw 块（整文导入）以 html 论有无内容，与 para 同轨；styled 块看 content/src
  const applyImportedArticle = React.useCallback((result, mode) => {
    const sampleReference = wechatSampleReference(result);
    const rawBlocks = (result && Array.isArray(result.blocks) ? result.blocks : [])
      .map((html) => ({ uid: makeUid(), kind: 'raw', html: sanitizeRawHtml(html),
        ...(sampleReference ? { sampleReference } : {}) }))
      .filter((b) => b.html && b.html.trim());
    if (!rawBlocks.length) { Toast.warning('没有可导入的内容'); setImportResult(null); return; }
    // 秀米式主题色标注：探测这篇推文的主色，给所有块的彩色元素打 data-mm-theme 角色标注，
    // 让整篇导入的推文变得可一键换主题色（正文黑字/纯白底等中性色不标，保持固定）。
    let themedCount = 0;
    let detectedPrimary = null;
    try {
      detectedPrimary = detectThemePrimary(rawBlocks.map((b) => b.html).join(''));
      if (detectedPrimary) {
        rawBlocks.forEach((b) => {
          const r = autoTagThemeColors(b.html, { primary: detectedPrimary });
          b.html = r.html; themedCount += r.count;
        });
      }
    } catch (e) { /* 标注失败不阻断导入，退化为不可换色 */ }
    cancelFill();
    const replace = mode !== 'append';
    const current = layoutRef.current;
    // 追加模板不会改标题摘要，因此原样占位文可能来自更早的模板。部分手填的字段保留给交稿检查。
    const clearDefaults = replace && current.appliedTemplateKey;
    const useImportedTitle = !title.trim() || (clearDefaults && ARTICLE_TEMPLATES.some(t => t.titleTemplate === title));
    const clearDigest = clearDefaults && ARTICLE_TEMPLATES.some(t => t.digestTemplate === digest);
    applyTemplateEdit({
      doc: replace ? rawBlocks : [...current.doc, ...rawBlocks],
      appliedTemplateKey: replace ? null : current.appliedTemplateKey,
      ...(detectedPrimary && (replace || !docHasContent)
        ? { blockConfig: { ...effectiveConfig, accent: detectedPrimary } } : {}),
    }, {
      title: useImportedTitle ? Array.from(String(result.title || '')).slice(0, TITLE_LIMIT).join('') : title,
      digest: clearDigest ? '' : digest,
    });
    setSelectedUid(null);
    setImportResult(null);
    const imgN = rawBlocks.reduce((n, b) => n + ((b.html.match(/<img\b/gi) || []).length), 0);
    Toast.success(`已导入 ${rawBlocks.length} 个内容块${imgN ? `、${imgN} 张图` : ''}${themedCount ? '，已识别主题色，可一键换色' : ''}`);
  }, [cancelFill, applyTemplateEdit, title, digest, docHasContent, effectiveConfig]);

  const handleImportArticle = React.useCallback(async () => {
    if (importRequest.current || importResult) return;
    const url = reproduceUrl.trim();
    if (!url) { Toast.warning('先粘贴一篇公众号推文链接'); return; }
    // 前置链接检测：非推文链接不发请求，直接给出格式提示（后端还有同规则的二次校验）
    if (!/^https?:\/\/mp\.weixin\.qq\.com\/s([/?#]|$)/.test(url)) {
      Toast.warning('这不是公众号推文链接（应形如 mp.weixin.qq.com/s/…）');
      return;
    }
    const controller = new AbortController();
    importRequest.current = controller;
    setImporting(true);
    try {
      const resp = await request('/api/wechat-style/import-article', {
        headers: scopeHeaders, method: 'POST', data: { url }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const blocks = Array.isArray(resp && resp.blocks) ? resp.blocks : [];
      if (!blocks.length) { Toast.info('这篇推文没有解析到正文内容'); return; }
      setImportResult(resp); // 一律进完整预览层：块级勾选/框选后再导入
    } catch (e) {
      if (controller.signal.aborted) return;
      console.error('[WechatComposer] import article failed', e);
      Toast.error(e && e.message ? `复现失败：${String(e.message).slice(0, 100)}` : '复现失败，请稍后重试');
    } finally {
      if (importRequest.current === controller) {
        importRequest.current = null;
        setImporting(false);
      }
    }
  }, [scopeHeaders, reproduceUrl, importResult]);

  const handleDeleteMyBlock = React.useCallback(async (block) => {
    try {
      await request(`/api/wechat-style/blocks/${block.dbId}`, { headers: scopeHeaders, method: 'DELETE' });
      setStyleLibrary(previous => previous?.headers === scopeHeaders && previous.userId === currentUser?.id
        ? { ...previous, blocks: previous.blocks.filter(style => style.id !== block.id) } : previous);
      // 正在使用被删块的槽位回退到当前主题预设对应块
      const current = layoutRef.current.blockConfig;
      if (current && Object.values(current).includes(block.id)) {
        const preset = THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY];
        const blockConfig = Object.fromEntries(Object.entries(current).map(([slot, value]) =>
          [slot, value === block.id ? preset[slot] : value]));
        applyLayoutChange({ blockConfig });
      }
      Toast.success('已从我的样式库删除');
    } catch (e) {
      Toast.error('删除失败');
    }
  }, [scopeHeaders, currentUser?.id, themeKey, applyLayoutChange]);

  const { change: changeFavorite } = favorites;
  const toggleStyleFav = block => {
    const existing = styleFavs.find(row => row.refKey === block.id);
    if (existing) return changeFavorite(existing);
    return changeFavorite({ kind: 'styleBlock', refKey: block.id, payload: {
      type: block.type, name: block.name, htmlTemplate: block.htmlTemplate,
      accentEditable: Boolean(block.accentEditable), source: block.source || 'builtin',
    } }, '已收藏');
  };
  const togglePhotoFav = (photo, next) => {
    const refKey = String(photo.id);
    const existing = photoFavs.find(row => String(row.refKey) === refKey);
    if (existing && !next) return changeFavorite(existing);
    if (!existing && next) return changeFavorite({ kind: 'photo', refKey, payload: photo }, '已收藏照片');
  };

  // 框选后"收藏选中"：把选中的 DocBlock 数组存为 snippet 收藏（去掉 uid,插入时重新生成）
  const favoriteSelection = React.useCallback(async (blocks) => {
    if (!Array.isArray(blocks) || !blocks.length) return;
    const cleanBlocks = blocks.map(({ uid, ...rest }) => rest); // 剥 uid,再插入时 makeUid
    // 名称取第一个块的文字预览
    const first = blocks[0];
    const nameText = (first.content || first.html || first.caption || '')
      .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 16) || `收藏内容 ${blocks.length} 块`;
    const refKey = `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await changeFavorite({ kind: 'snippet', refKey, payload: { name: nameText, blocks: cleanBlocks } }, `已收藏 ${blocks.length} 个元素`);
  }, [changeFavorite]);

  // 片段收藏点插：把片段里的所有块（重新生成 uid）追加到画布。
  // raw/para 块的 html 必须再过一遍客户端 sanitize——RawView/ParaView 无条件 innerHTML 写入,
  // 全靠"进 doc 前已清洗"这个不变量兜底；服务端正则清洗不完备(不拦 base/meta/link),
  // 唯有这里补上客户端 DOMPurify 才能与导入/编辑提交路径保持同一防线,防 base/meta refresh 注入。
  const insertSnippet = React.useCallback((snippetFav) => {
    const blocks = snippetFav && snippetFav.payload && Array.isArray(snippetFav.payload.blocks) ? snippetFav.payload.blocks : [];
    if (!blocks.length) { Toast.warning('该收藏内容为空'); return; }
    const withUids = blocks.map((b) => {
      const clean = { ...b, uid: makeUid() };
      if (b && typeof b.html === 'string') {
        clean.html = b.kind === 'para' ? sanitizeParaHtml(b.html) : sanitizeRawHtml(b.html);
      }
      return clean;
    });
    const next = [...doc, ...withUids];
    applyDocChange(next);
    setSelectedUid(withUids[0].uid);
    Toast.success(`已插入收藏内容（${withUids.length} 块）`);
  }, [doc, applyDocChange]);

  // 打开图片编辑器：解析目标图片当前 src（imageCard 取 block.src；raw 取第 N 个 img 的 src）
  const handleRequestImageEdit = React.useCallback((uid, imgIndex) => {
    const block = doc.find((b) => b.uid === uid);
    if (!block) return;
    let src = '';
    if (imgIndex === undefined) {
      src = block.src || '';
    } else {
      // raw 块内第 N 张照片（img/svg image/背景图统一编号）的图源
      const photos = listRawPhotos(block.html || '');
      src = (photos[imgIndex] && photos[imgIndex].url) || '';
    }
    if (!src) { Toast.warning('未找到可编辑的图片'); return; }
    setImgEditTarget({ uid, imgIndex, src });
  }, [doc]);

  // 封面编辑：打开图片编辑器裁剪当前大/小封面
  const handleRequestCoverEdit = React.useCallback((which) => {
    const field = which === 'small' ? 'coverSmall' : 'coverBig';
    const src = previewMeta[field];
    if (!src) { Toast.warning('先设置封面图再裁剪'); return; }
    const storedId = previewMeta[`${field}PhotoId`];
    if (coverIdentity(src, storedId).conflict) { Toast.warning('封面图库编号不一致，请重新选图'); return; }
    setImgEditTarget({ cover: which, src, storedId });
  }, [previewMeta]);

  // 图片编辑完成：把编辑后的 data URL 写回目标图片（封面 / imageCard 换 src / raw 换第 N img 的 src）
  const applyImageEdit = React.useCallback((dataUrl) => {
    if (!imgEditTarget || !dataUrl) { setImgEditTarget(null); return; }
    const { uid, imgIndex, cover } = imgEditTarget;
    if (cover) {
      const field = cover === 'small' ? 'coverSmall' : 'coverBig';
      const { src, storedId } = imgEditTarget;
      setImgEditTarget(null);
      const current = currentContent.current.meta;
      if (current[field] !== src || current[`${field}PhotoId`] !== storedId) {
        Toast.warning('封面已变化，请重新打开裁剪');
        return;
      }
      setMetaField(field, dataUrl, coverIdentity(src, storedId).id);
      Toast.success('已应用封面编辑');
      return;
    }
    const next = doc.map((b) => {
      if (b.uid !== uid) return b;
      if (imgIndex === undefined) return { ...b, src: dataUrl,
        originalImageSrc: b.originalImageSrc || (!isPlaceholderImage(b.src) && !b.src.startsWith('data:') ? b.src : undefined) };
      return { ...b, html: replaceRawPhotoSrc(b.html || '', imgIndex, dataUrl) };
    });
    applyDocChange(next);
    setImgEditTarget(null);
    Toast.success('已应用图片编辑');
  }, [imgEditTarget, doc, applyDocChange, setMetaField]);

  // 收藏样式点插：走 applyBlockPick（换样式模式/imageCard 先选图等语义天然复用）
  const handleFavInsertBlock = React.useCallback((blockLike) => {
    if (!blockLike || !blockLike.type) return;
    applyBlockPick(blockLike.type, blockLike.id);
  }, [applyBlockPick]);

  // 外部拖入画布：样式块 {kind:'style-block', data:{type,blockId}} / 照片 {kind:'photo-item', data:photo}
  const handleExternalDrop = React.useCallback((payload, insertIndex, targetUid) => {
    if (!payload || !payload.kind || !payload.data) return;
    if (payload.kind === 'style-block' && targetUid) {
      requestStyleReplacement(targetUid, payload.data.blockId);
      return;
    }
    const idx = Math.max(0, Math.min(Number(insertIndex) || 0, doc.length));
    if (payload.kind === 'photo-item') {
      choosePanelPhoto(payload.data, idx);
      return;
    }

    const data = payload.data;
    if (data.type === 'imageGroup') { Toast.info('请把组图样式拖到一组图片上'); return; }
    if (!data.type || !data.blockId) return;
    const style = pickStyle(data.blockId);
    keepStyleSnapshot(style);
    const base = {
      kind: 'styled', type: data.type, blockId: style?.id ?? data.blockId, accent: null,
    };
    const block = data.type === 'imageCard'
      ? { ...base, src: PREVIEW_IMG, caption: '点击图片从中转站选图' }
      : data.type === 'divider'
        ? base
        : { ...base, content: DEFAULT_CONTENT[data.type] || '' };
    insertDocBlock(block, idx);
  }, [doc.length, insertDocBlock, choosePanelPhoto, DEFAULT_CONTENT, requestStyleReplacement, pickStyle, keepStyleSnapshot]);

  function closeDeliveryCheck() {
    deliveryCoverRequest.current?.abort();
    deliveryCoverRequest.current = null;
    setDeliveryReview(null);
  }

  async function runDeliveryCheck() {
    closeDeliveryCheck();
    const request = new AbortController();
    deliveryCoverRequest.current = request;
    try {
      const issues = checkDelivery({ doc, title, digest, titleLimit: TITLE_LIMIT, digestLimit: DIGEST_LIMIT, renderOptions });
      const checking = Boolean(previewMeta.coverBig || previewMeta.coverSmall);
      setDeliveryReview({ issues, checking });
      if (!checking) return;
      const coverIssues = await checkDeliveryCovers(previewMeta, scopeHeaders, request.signal);
      if (!request.signal.aborted) setDeliveryReview({ issues: [...issues, ...coverIssues], checking: false });
    } catch {
      if (!request.signal.aborted) {
        closeDeliveryCheck();
        Toast.error('交稿检查暂未完成，请重试');
      }
    } finally {
      if (deliveryCoverRequest.current === request) deliveryCoverRequest.current = null;
    }
  }

  function locateDeliveryIssue(issue) {
    closeDeliveryCheck();
    if (issue.target === 'coverBig' || issue.target === 'coverSmall') {
      openPhotoPicker({ cover: issue.target === 'coverSmall' ? 'small' : 'big' });
      return;
    }
    if (issue.target === 'block') setSelectedUid(issue.uid);
    if (compact && issue.target === 'digest') setDigestOpen(true);
    // Let the modal return focus first, then move to the selected edit target.
    requestAnimationFrame(() => {
      const canvas = canvasRegionRef.current;
      let target = canvas;
      if (issue.target === 'title') target = titleInputRef.current;
      if (issue.target === 'digest') target = digestInputRef.current;
      if (issue.target === 'block' && canvas && issue.uid != null) {
        target = canvas.querySelector(`[data-cve-uid="${CSS.escape(String(issue.uid))}"]`) || canvas;
        const gallery = target.closest('details.cve-observed-images');
        if (gallery) gallery.open = true;
        if (target !== canvas) target.tabIndex = -1;
      }
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'center' });
    });
  }

  function clearDeliveryCover(issue) {
    const matches = meta => meta[issue.target]?.trim() === issue.coverSource &&
      meta[`${issue.target}PhotoId`] === issue.coverPhotoId;
    if (!matches(previewMeta)) {
      runDeliveryCheck();
      return;
    }
    setPreviewMeta(meta => matches(meta) ? setCoverSlot(meta, issue.target, '') : meta);
    setDeliveryReview(review => review && { ...review, issues: review.issues.filter(item => item !== issue) });
  }

  const showFailedPhotos = React.useCallback(error => {
    if (error?.code !== 'WECHAT_CLIPBOARD_PHOTO_UNAVAILABLE' || !error.photoIds?.length) return false;
    const issues = failedPhotoIssues(currentContent.current.doc, error.photoIds);
    if (!issues.length) return false;
    deliveryCoverRequest.current?.abort();
    setDeliveryReview({ issues, failed: true });
    return true;
  }, []);

  const runWechatCopy = React.useCallback(async (scope, copy, onCopied) => {
    const isCurrent = () => scope !== null && clipboardScope.current === scope;
    if (!isCurrent()) { Toast.warning('稿件已变化，请重新复制。'); return; }
    if (clipboardPending.current === scope) return;
    clipboardPending.current = scope;
    try {
      const result = await copy({
        isCurrent,
        onNeedsGesture: write => setClipboardConfirmation({ scope, write, onCopied }),
      });
      if (result.ok) onCopied();
    } catch (error) {
      if (isCurrent() && !showFailedPhotos(error)) Toast.error(error.message || '复制失败');
    } finally {
      if (clipboardPending.current === scope) clipboardPending.current = null;
    }
  }, [showFailedPhotos]);

  const handleCopyRich = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    const bodyText = docToPlainText(doc);
    const missing = missingRequiredFields(bodyText);
    if (missing.length) { Toast.warning(`请先处理待补项：${missing.join('、')}`); return; }
    try {
      // Copy uses the canvas document with compatibility fallbacks for SVG and templates.
      const output = renderClipboardArticle(doc, renderOptions);
      const { html: wechatHtml } = output;
      const { missingImages, hasPlaceholder, imageProblems } = inspectClipboardOutput(output);
      const blockingProblems = [];
      if (missingImages) blockingProblems.push(`${missingImages} 张图片未进入复制内容`);
      if (hasPlaceholder || [title, digest].some(text => /\{\{[^}]+\}\}/.test(text))) {
        blockingProblems.push('仍有未替换的模板占位符');
      }
      const scope = clipboardScope.current;
      const plainText = [title, digest, bodyText].filter(Boolean).join('\n\n');
      const format = output.diagnostics.some(item => item.simplifiedStyle || item.flattenedSvg) ? '；部分内容已改用兼容排版' : '';
      const copyPrepared = () => runWechatCopy(scope, options => copyWechatRichText({ html: wechatHtml, plainText }, options),
        () => Toast.success(`已复制正文，去公众号后台粘贴（标题单独填）${format}`));
      if (blockingProblems.length) {
        Modal.confirm({
          title: '导出前检查发现问题', okText: '仍然复制', cancelText: '先修改',
          content: `${blockingProblems.join('；')}。建议先处理后复制，否则公众号里会缺图或出现占位符。`,
          onOk: copyPrepared,
        });
        return;
      }
      // 图片地址类问题先提示但不阻断复制（本地上传图/外链图可能仍能由公众号转存）。
      if (imageProblems.length) Toast.warning(`导出检查：${imageProblems.join('；')}。若公众号里缺图，请先在画布中替换图片。`);
      await copyPrepared();
    } catch (e) {
      console.error('[WechatComposer] copy rich text failed', e);
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [docHasContent, doc, renderOptions, title, digest, runWechatCopy]);

  // 手机预览：把当前排版渲染成 HTML 存到后端，拿到公开 token，拼成绝对 URL + 二维码，手机扫码即看
  React.useEffect(() => {
    return () => { mobilePreviewRequest.current?.abort(); };
  }, [scopeHeaders, active, view, DRAFT_KEY, archiveContent]);

  const handleMobilePreview = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    if (mobilePreviewRequest.current) return;
    const controller = new AbortController();
    mobilePreviewRequest.current = controller;
    const session = getToken();
    setPreviewGen(true);
    try {
      const html = await buildWechatMobilePreview(doc, renderOptions, controller.signal, workspaceId);
      if (controller.signal.aborted) return;
      assertCurrentSession(session);
      const { wxName, author, publishTime } = previewMeta;
      const resp = await request('/api/wechat-preview', { headers: scopeHeaders, signal: controller.signal, method: 'POST', data: { title, digest, html, wxName, author, publishTime } });
      const path = resp && resp.path;
      if (!path) throw new Error('生成预览失败');
      // 绝对 URL 用当前站点 origin 拼（生产 = mamage.wenyuli.site，手机可直达；本地 dev 手机不可达但流程可测）
      const url = `${window.location.origin}${path}`;
      const { makeQrSvg } = await import(/* webpackChunkName: "wechat-preview-qr" */ './wechat/qr');
      if (!controller.signal.aborted) setPreviewInfo({ url, qrCode: DOMPurify.sanitize(
        makeQrSvg(url, { cellSize: 6, margin: 12 }), { USE_PROFILES: { svg: true }, RETURN_DOM_FRAGMENT: true },
      ) });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e.message === PREVIEW_SIZE_MESSAGE || e?.status === 413) Toast.warning(PREVIEW_SIZE_MESSAGE);
      else if (e.code === 'WECHAT_CLIPBOARD_PHOTO_UNAVAILABLE') {
        if (!showFailedPhotos(e)) Toast.warning(e.message);
      } else {
        console.error('[WechatComposer] mobile preview failed', e);
        Toast.error('手机预览生成失败，请稍后重试；若持续失败请联系管理员');
      }
    } finally {
      if (mobilePreviewRequest.current === controller) { mobilePreviewRequest.current = null; setPreviewGen(false); }
    }
  }, [scopeHeaders, workspaceId, docHasContent, doc, renderOptions, title, digest, previewMeta, showFailedPhotos]);

  const handleCopyPreviewUrl = React.useCallback(async () => {
    if (!previewInfo) return;
    try {
      await copyText(previewInfo.url);
      Toast.success('已复制预览链接');
    } catch (e) {
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [previewInfo]);

  const [downloadingImages, downloadImages] = useNewsImageDownload(workspaceId);
  const handleDownloadPack = () => downloadImages(listLayoutPhotos(doc), title || 'wechat');

  const handleCopyMarkdown = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    try {
      const { markdown, omissions } = semanticLayoutExport(doc);
      const copy = async () => {
        await copyText(markdown);
        Toast.success('已复制 Markdown');
      };
      if (omissions.length) setExportReview({ title: '核对 Markdown 转出内容', omissions,
        snapshot: currentContent.current, confirm: markdown ? copy : null, label: '复制可转出的内容' });
      else if (markdown) await copy();
      else Toast.warning('这份排版稿没有可转出的内容。');
    } catch (e) {
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [docHasContent, doc]);

  // Source export keeps interactive SVG, links and approved image variants.
  const handleCopySvgSource = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    const missing = missingRequiredFields(docToPlainText(doc));
    if (missing.length) { Toast.warning(`请先处理待补项：${missing.join('、')}`); return; }
    await runWechatCopy(clipboardScope.current, options => copyWechatSvgSource(doc, renderOptions, options),
      () => Toast.success('已复制 SVG 源码，请粘贴到支持 HTML 源码的编辑器。'));
  }, [docHasContent, doc, renderOptions, runWechatCopy]);

  // ── 推文文件管理器：列表 ──────────────────────────────────────
  const loadArchiveList = React.useCallback(async () => {
    setArchiveListLoading(true);
    setArchiveListError(false);
    try {
      const resp = await listCompositions(scopeHeaders);
      // 文件列表只放普通推文文件：内容稿备份与“· 排版稿 ·”命名的排版备份都归稿件备份弹窗。
      setArchiveList(Array.isArray(resp && resp.items) ? resp.items.filter(item => !compositionBackupKind(item)) : []);
    } catch (e) {
      console.error('[WechatComposer] load compositions failed', e);
      setArchiveListError(true);
    } finally {
      setArchiveListLoading(false);
    }
  }, [scopeHeaders]);

  // 进入文件管理器（含挂载时 initial.view==='manager'）即拉最新文件列表
  React.useEffect(() => { if (view === 'manager') loadArchiveList(); }, [view, loadArchiveList]);

  // 把一份文件详情或空白稿恢复到编辑器。
  // loadingRef 置 true 让 dirty 副作用跳过这一整批程序化变更（否则载入立刻被标脏）。
  // 撤销栈单独处理：直接把 historyRef 换成以载入内容为起点的新历史栈（不走 applyDocChange，
  // 否则会把"载入前的旧文档"押进历史栈，⌘Z 残影回载入前），载入瞬间撤销/重做即禁用态。
  const applyEditorState = React.useCallback((next) => {
    cancelDraft();
    cancelFill();
    setAiBrief('');
    setPendingCreation(next?.pendingCreation || null);
    loadingRef.current = true;
    try { manualEditor?.clear(); } catch { /* Keep any existing recovery copy. */ }
    setParkedManual(false);
    const nextDoc = Array.isArray(next && next.doc) ? next.doc : [];
    const nextBlockConfig = (next && next.blockConfig && typeof next.blockConfig === 'object') ? next.blockConfig : null;
    const nextThemeKey = (next && next.themeKey) || DEFAULT_THEME_KEY;
    setTitle((next && next.title) || '');
    setPreviewMeta(restorePreviewMeta(next?.meta));
    setDigest((next && next.digest) || '');
    setThemeKey(nextThemeKey);
    setSourceDocument(next?.sourceDocument || null);
    setLayoutClips(next?.layoutClips || []);
    const nextLayout = { doc: nextDoc, blockConfig: nextBlockConfig, appliedTemplateKey: next?.appliedTemplateKey ?? null };
    historyRef.current = createComposerHistory(nextLayout, next?.historyRevision, [next?.historyKey]);
    layoutRef.current = nextLayout;
    setLayout(nextLayout);
    setHistoryTick((t) => t + 1);
    setSelectedUid(null);
    setReplaceTarget(null);
    closePhotoPicker();
    closeAiImagePicker();
  }, [manualEditor, cancelFill, cancelDraft, closePhotoPicker, closeAiImagePicker]);

  // 有未保存改动时拦截"离开当前文件"的动作（返回管理器/打开别的文件/新建），弹三选一确认。
  const guardLeave = React.useCallback((proceed) => {
    if (saveLock.current) { Toast.info('推文正在保存，请稍候'); return; }
    cancelPendingOpen();
    if (!dirty && !parkedManual) { proceed(); return; }
    setLeavePrompt({ proceed });
  }, [cancelPendingOpen, dirty, parkedManual]);

  // 返回文件管理器 = 关闭当前文件：清空编辑器并复位 openId，草稿随之清空 → reload 仍落管理器；
  // 需要那份内容时从列表重新打开（拉服务端干净版本）。
  const reallyGoManager = React.useCallback(() => {
    if (!manualEditor && DRAFT_KEY) { try { localStorage.removeItem(DRAFT_KEY); } catch { /* leave the existing recovery copy */ } }
    setParkedManual(false);
    applyEditorState(null);
    setFile(null);
    setDirty(false);
    setView('manager');
  }, [applyEditorState, DRAFT_KEY, manualEditor]);

  const goToManager = React.useCallback(() => { guardLeave(reallyGoManager); }, [guardLeave, reallyGoManager]);

  const startCustomFile = React.useCallback(() => {
    applyEditorState(null);
    setFile(null);
    setDirty(false);
    setView('editor');
  }, [applyEditorState]);

  const newFile = React.useCallback(() => {
    guardLeave(() => { if (onStartAiWorkflow) setCreationOpen(true); else startCustomFile(); });
  }, [guardLeave, onStartAiWorkflow, startCustomFile]);

  function startManuscript(draft, mode) {
    const sourceMaterial = mode === 'material' ? materialText(draft) : '';
    if (sourceMaterial.length > 20000) {
      Toast.warning('材料超过 20000 字，请先精简或直接编辑');
      return false;
    }
    const photos = draft.photos || [];
    if (photos.length > NEWS_PHOTO_LIMIT) {
      Toast.warning(`最多使用 ${NEWS_PHOTO_LIMIT} 张照片，请减少选图`);
      return false;
    }
    return startContentDraft({
      selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article', selectedPhotos: photos,
      formValues: sourceMaterial ? { sourceMaterial } : {},
      channelContent: mode === 'edit' ? { wechat_article: {
        manual: true, title: draft.title || '', markdownText: draft.markdown, photos,
      } } : {},
    });
  }

  function startContentDraft(draft) {
    // Omit the article ID so the workspace allocates a separate content draft.
    if (onOpenContentDraft(draft) === false) return false;
    setCreationOpen(false);
  }

  async function currentPublication() {
    const { publishedDraft } = await import('./utils/publishedText');
    const { markdown } = semanticLayoutExport(layoutRef.current.doc, () => '');
    const withoutSlots = value => value.replace(/\{\{[^{}]{2,40}\}\}/g, '');
    // The title lives outside the canvas. Keep an opening heading in the body.
    return publishedDraft('wechat_article', {
      title: withoutSlots(title), markdownText: withoutSlots(markdown).replace(/^# /gm, '## '),
    });
  }

  function appendPublication(source) {
    if (!active || saving || aiBusy) return false;
    const paragraphs = splitPastedToParagraphs('', source.body);
    if (!paragraphs.length) return '请选择有文字的段落';
    const blocks = paragraphs.map(html => ({ uid: makeUid(), kind: 'para', html }));
    const clip = { ...publicationClip(source, 'layout'), uids: blocks.map(block => block.uid) };
    setLayoutClips(previous => [...previous, clip]);
    const current = layoutRef.current;
    applyLayoutChange({ doc: [...current.doc, ...blocks], appliedTemplateKey: current.appliedTemplateKey });
    setSelectedUid(blocks[0].uid);
    Toast.success('已追加到正文末尾');
  }

  const importLegacyDraft = () => Modal.confirm({ title: '导入本机旧草稿？',
    content: '旧草稿未区分账号，请确认是你的内容。原缓存会保留，并作为一篇未保存的新推文打开。', okText: '确认导入', onOk: () => {
      const previous = readDraftSnapshot('wechat-composer-draft').draft;
      if (!hasWechatDraft(previous)) { Toast.info('没有可导入的旧草稿'); return; }
      guardLeave(() => { applyEditorState(buildInitialState(null, previous)); setFile(null);
        setDirty(true); setView('editor'); setLegacyAvailable(false); });
    } });

  const openManualDraft = item => guardLeave(() => {
    const saved = readDraftSnapshot(item.key);
    if (!saved.draft) { Toast.info('这份本机草稿已移除'); manualLibrary.refresh(); return; }
    const restored = buildInitialState(saved.draft, null);
    applyEditorState({ ...restored, historyKey: saved.key + ':history' });
    manualEditor.select(saved);
    setFile(restored.file);
    setDirty(true);
    setView('editor');
  });

  const discardManualDraft = item => Modal.confirm({ title: '删除本机排版草稿？', content: item.name, okText: '删除',
    onOk: () => {
      try {
        if (!manualEditor.remove(item.manual)) Toast.info('本机草稿已有变化，请重新核对');
      } catch { Toast.error('暂时无法删除本机草稿'); }
      manualLibrary.refresh();
    },
  });

  const resumeManualDraft = React.useCallback(() => {
    cancelPendingOpen();
    setParkedManual(false);
    setDirty(true);
    setView('editor');
  }, [cancelPendingOpen]);

  const openFileById = React.useCallback((item) => {
    if (parkedManual && openId === parseRecordId(item.id)) {
      resumeManualDraft();
      return;
    }
    guardLeave(async () => {
      const operation = { key: `${item.id}:open`, token: getToken() };
      archiveOpenRef.current = operation;
      setArchiveBusyKey(operation.key);
      const isCurrent = () => archiveOpenRef.current === operation && getToken() === operation.token;
      try {
        const full = await getComposition(item.id, scopeHeaders);
        // Replacing the editor also clears its recovery file, so only the current open may apply a response.
        if (!isCurrent()) return;
        applyEditorState(full);
        setFile({ id: parseRecordId(item.id), name: full.name || item.name, revision: parseRecordId(full.revision) });
        setDirty(false);
        setView('editor');
      } catch (e) {
        if (!isCurrent()) return;
        console.error('[WechatComposer] open composition failed', e);
        Toast.error(e && e.status === 404 ? '该文件不存在或已被删除' : '打开失败，请稍后重试');
        loadArchiveList();
      } finally {
        if (archiveOpenRef.current === operation) cancelArchiveOpen();
      }
    });
  }, [scopeHeaders, parkedManual, openId, resumeManualDraft, guardLeave, applyEditorState, loadArchiveList, cancelArchiveOpen]);

  const promptForName = React.useCallback((mode, name, after = null) => {
    pendingAfterSaveRef.current = after;
    setRenameTargetId(null);
    setSaveMode(mode);
    setArchiveSaveName(name || defaultFileName());
    setArchiveSaveOpen(true);
  }, []);

  // Normal save and save-before-leaving must acknowledge the same immutable snapshot.
  const persistFile = React.useCallback(async (target, name, after) => {
    if (saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    const snapshot = currentContent.current;
    try {
      let saved;
      if (!target) {
        const attempt = pendingCreation || { id: createClientRequestId(), name };
        setPendingCreation(attempt);
        cancelDraft();
        writeLocalDraft(attempt, true);
        try {
          saved = await saveComposition({ ...snapshot, name, isBackup: false, clientRequestId: attempt.id }, scopeHeaders);
        } catch (error) {
          const previous = changedCreationReceipt(error);
          if (!previous || !parseRecordId(previous.revision)) throw error;
          if (!mounted.current) return;
          target = { id: parseRecordId(previous.id), name: previous.name, revision: previous.revision };
          setFile(target);
          setPendingCreation(null);
        }
      }
      if (target) saved = await updateComposition(target.id, { ...snapshot, ...(name ? { name } : {}),
        ...(target.revision ? { expectedRevision: target.revision } : {}) }, scopeHeaders);
      if (!mounted.current) return;
      const id = parseRecordId(saved?.id);
      if (!id || (target && id !== target.id)) throw new Error('保存回执无效');
      setPendingCreation(null);
      setFile({ id, name: saved.name || name || target?.name || '', revision: parseRecordId(saved.revision) });
      setArchiveSaveOpen(false);
      pendingAfterSaveRef.current = null;
      if (snapshot !== currentContent.current) {
        setDirty(true);
        Toast.info('提交的版本已保存，随后编辑的内容仍待保存');
        return;
      }
      cancelDraft();
      try { manualEditor?.clear(); } catch { /* A redundant recovery copy can be removed later. */ }
      setDirty(false);
      Toast.success('已保存');
      after?.();
    } catch (error) {
      if (!mounted.current) return;
      if (!target && error.status === 410) {
        setPendingCreation(null); setFile(null);
        promptForName('missing', compositionName(name, ' 副本'), after);
      } else if (target && (isArchiveChangedError(error) || error?.status === 404)) {
        promptForName(error.status === 404 ? 'missing' : 'changed', compositionName(target.name || snapshot.title || '推文', ' 副本'));
      } else if (isArchiveLimitError(error)) {
        setPendingCreation(null);
        const limit = getArchiveLimitFromError(error);
        Toast.error(limit ? `推文文件已达 ${limit} 篇上限` : '推文文件已达上限');
      } else if (!target && (!error.status || error.status >= 500 || error.status === 408)) {
        setArchiveSaveOpen(false);
        setDirty(true);
        Toast.warning('尚未收到保存回执，可继续编辑并重试');
      } else if (error?.status === 400) {
        if (!target) setPendingCreation(null);
        const message = readErrorBody(error)?.message;
        Toast.error(`${message || '稿件内容格式不正确或超出大小限制。'}当前修改已保留，可调整后重试。`);
      } else Toast.error('保存失败，当前编辑内容已保留');
    } finally {
      saveLock.current = false;
      if (mounted.current) setSaving(false);
    }
  }, [manualEditor, pendingCreation, promptForName, scopeHeaders, writeLocalDraft, cancelDraft]);

  const requestSave = React.useCallback((after = null) => {
    if (saveLock.current) return;
    if (pendingCreation) return persistFile(null, pendingCreation.name, after);
    if (!file) promptForName('new', currentContent.current.title.trim(), after);
    else return persistFile(file, '', after);
  }, [file, pendingCreation, promptForName, persistFile]);
  React.useEffect(() => { saveOpenRef.current = () => requestSave(); }, [requestSave]);

  const handleSaveNameConfirm = async () => {
    if (saveLock.current) return;
    const name = compositionName(archiveSaveName) || defaultFileName();
    if (saveMode !== 'rename') return persistFile(null, name, pendingAfterSaveRef.current);
    saveLock.current = true;
    setSaving(true);
    try {
      const saved = await updateComposition(renameTargetId, { name }, scopeHeaders);
      if (!mounted.current) return;
      setFile(previous => previous?.id === renameTargetId
        ? { ...previous, name, revision: saved?.revision === previous.revision + 1 ? saved.revision : previous.revision } : previous);
      setArchiveSaveOpen(false);
      Toast.success('已重命名');
      loadArchiveList();
    } catch (error) {
      if (mounted.current) Toast.error(error?.status === 404 ? '该文件不存在或已被删除' : '重命名失败，请稍后重试');
    } finally {
      saveLock.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const handleLeaveSaveAndGo = () => {
    const proceed = leavePrompt?.proceed;
    setLeavePrompt(null);
    return requestSave(proceed);
  };

  const handleLeaveDiscardAndGo = React.useCallback(() => {
    const proceed = leavePrompt && leavePrompt.proceed;
    cancelDraft();
    setLeavePrompt(null);
    setDirty(false);
    if (proceed) proceed();
  }, [leavePrompt, cancelDraft]);

  // 文件行：重命名 / 复制 / 删除
  const fileAction = (item, action) => () => {
    cancelPendingOpen();
    action(item);
  };

  const handleRenameFile = React.useCallback((item) => {
    setSaveMode('rename');
    setRenameTargetId(item.id);
    setArchiveSaveName(item.name || '');
    setArchiveSaveOpen(true);
  }, []);

  const handleDuplicateFile = React.useCallback(async (item) => {
    setArchiveBusyKey(`${item.id}:dup`);
    try {
      const full = await getComposition(item.id, scopeHeaders);
      const dupName = compositionName(full?.name || item.name, ' 副本');
      await saveComposition({
        name: dupName,
        isBackup: false,
        title: (full && full.title) || '',
        digest: (full && full.digest) || '',
        doc: (full && full.doc) || [],
        blockConfig: (full && full.blockConfig) || null,
        themeKey: (full && full.themeKey) || DEFAULT_THEME_KEY,
        sourceDocument: full?.sourceDocument || null,
        meta: full?.meta || null,
        draftKind: 'layout',
      }, scopeHeaders);
      Toast.success('已复制');
      loadArchiveList();
    } catch (e) {
      console.error('[WechatComposer] duplicate composition failed', e);
      if (isArchiveLimitError(e)) Toast.error('推文文件已达上限，请删除一些再复制');
      else Toast.error('复制失败，请稍后重试');
    } finally {
      setArchiveBusyKey(null);
    }
  }, [scopeHeaders, loadArchiveList]);

  const handleDeleteArchiveItem = React.useCallback((item) => {
    Modal.confirm({
      title: '删除推文文件',
      content: `确定删除「${item.name}」？删除后不可恢复。`,
      okText: '删除',
      cancelText: '取消',
      onOk: async () => {
        const key = `${item.id}:delete`;
        setArchiveBusyKey(key);
        try {
          await deleteComposition(item.id, scopeHeaders);
          setArchiveList((prev) => prev.filter((row) => row.id !== item.id));
          if (openId === item.id) { setFile(null); setDirty(true); } // 删的是正在编辑的文件：转为未保存新推文态
          Toast.success('已删除');
        } catch (e) {
          console.error('[WechatComposer] delete composition failed', e);
          Toast.error('删除失败，请稍后重试');
        } finally {
          setArchiveBusyKey(null);
        }
      },
    });
  }, [scopeHeaders, openId]);

  function sendLayout(destination, article) {
    if (flushDraft() === false) {
      Toast.error('排版稿尚未保存，请先备份或释放本机空间。');
      return false;
    }
    if (destination.editor === 'video') return onTransfer(destination, article);
    const state = (guidedDraftState || localDraftState).current;
    const saved = manualEditor ? (manualEditor.initial || (dirty && state))
      : state.blocked ? state.conflict : { key: DRAFT_KEY, raw: state.raw };
    const payload = { ...article, text: article.plain ? article.markdown : newsPlainText(article.markdown),
      ...(saved?.key && { checkSource: manuscriptSourceCheck(saved, currentUser?.id, workspaceId) }) };
    return onTransfer(destination, payload);
  }

  function transferLayout(destination, article) {
    const { message, omissions, photoReview, repeatedPhotos } = transferSource.read();
    const social = isSocialChannel(destination.key);
    if (message || (social && repeatedPhotos)) {
      if (message && omissions?.length) setExportReview({ title: '这份稿件没有可转出的内容', omissions });
      else Toast.warning(message || photoReview?.message || '请核对重复配图后再转稿。');
      return false;
    }
    if (omissions?.length) {
      setExportReview({ title: '核对转稿内容', omissions, snapshot: archiveContent, label: '转出可用内容',
        confirm: () => transferReviewedLayout(destination, article) });
      return true;
    }
    return transferReviewedLayout(destination, article);
  }

  function transferReviewedLayout(destination, article) {
    const social = isSocialChannel(destination.key);
    const choices = layoutCoverChoices(archiveContent);
    if (social && choices.length) {
      const token = getToken();
      setCoverTransfer({
        destination, article, choices, layout: archiveContent, token, binding: tabWorkspaceHeaders(token),
      });
      setCoverTransferError('');
      return true;
    }
    if (!sendLayout(destination, article)) return false;
    if (social && article.photos.length) Toast.info('配图将按排版顺序带入目标图集。');
    if (choices.length && destination.editor !== 'video') Toast.info('此平台转入正文配图，公众号独立封面未带入。');
    return true;
  }

  function coverWithinLimit(choice) {
    return coverTransfer.article.photos.length < NEWS_PHOTO_LIMIT ||
      coverTransfer.article.photos.some(photo => getPhotoId(photo) === choice.id);
  }

  async function confirmCoverTransfer(choice) {
    if (!coverTransfer || coverRequest.current) return;
    const { article, destination, layout, token, binding } = coverTransfer;
    const isCurrent = () => currentContent.current === layout && token === getToken() &&
      binding === tabWorkspaceHeaders(token) &&
      (!binding || binding['x-mamage-unit-id'] === scopeHeaders['x-mamage-unit-id']);
    if (!isCurrent()) {
      setCoverTransferError('稿件或工作空间已变化，请关闭后重新转稿。');
      return;
    }
    if (!choice) {
      if (sendLayout(destination, article)) setCoverTransfer(null);
      return;
    }
    if (!choice.id || !coverWithinLimit(choice) || workspaceId === undefined || !token) return;
    const controller = new AbortController();
    coverRequest.current = controller;
    setCheckingCover(true);
    setCoverTransferError('');
    try {
      const galleryPhoto = Array.isArray(layout.sourceDocument?.photos)
        ? layout.sourceDocument.photos.find(photo => getPhotoId(photo) === choice.id) : null;
      const projectId = parseRecordId(galleryPhoto?.projectId);
      const { photos: [photo] } = await recheckDraftPhotos([
        { id: choice.id, ...(projectId && { projectId }) },
      ], controller.signal, scopeHeaders);
      if (!isCurrent()) {
        setCoverTransferError('稿件或工作空间已变化，请关闭后重新转稿。');
        return;
      }
      const [originalUrl] = photo ? await requestOriginalBatch([choice.id], sessionHeaders(token, scopeHeaders), controller.signal) : [];
      if (controller.signal.aborted) return;
      if (!isCurrent()) {
        setCoverTransferError('稿件或工作空间已变化，请关闭后重新转稿。');
        return;
      }
      if (!originalUrl || !matchesLayoutCover(choice, photo, window.location.origin, originalUrl)) {
        setCoverTransferError('当前小组无法读取或核对这张封面。可仅转正文，或重新选择图库封面。');
        return;
      }
      const covered = includeLayoutCover(article, photo, { originalUrl, origin: window.location.origin });
      if (covered.ok === false) {
        setCoverTransferError(covered.message);
        return;
      }
      const payload = {
        ...covered,
        markdown: newsPlainText(covered.markdown), plain: true,
        layoutCover: { photoId: choice.id, label: choice.label },
        async refreshLayoutCover(signal) {
          const { photos: [current] } = await recheckDraftPhotos([
            { id: choice.id, projectId: photo.projectId },
          ], signal, scopeHeaders);
          if (!current || !isCurrent()) throw Error('封面原片已不可用，请返回来源稿重新选择。');
          const [fresh] = await requestOriginalBatch([choice.id], sessionHeaders(token, scopeHeaders), signal);
          if (!isCurrent() || !sameCoverRendition(originalUrl, fresh)) {
            throw Error('封面原片已变化，请返回来源稿重新选择。');
          }
          const url = layoutCoverUrl(fresh, choice.id);
          return [{ ...current, caption: covered.photos[0].caption, altText: covered.photos[0].altText,
            url, src: url, fullUrl: url, thumbUrl: url }, ...covered.photos.slice(1)];
        },
      };
      if (sendLayout(destination, payload)) setCoverTransfer(null);
    } catch {
      if (!controller.signal.aborted) setCoverTransferError('暂时无法核对封面，请重试或仅转正文。');
    } finally {
      if (coverRequest.current === controller) {
        coverRequest.current = null;
        setCheckingCover(false);
      }
    }
  }

  const canvasToolbar = (
    <div className="wxc-canvas-toolbar">
      <div className="wxc-canvas-toolbar-left">
        {/* 窄屏打开左侧样式面板的入口 */}
        <Button ref={styleToggleRef} size="small" className="wxc-lib-toggle-mobile" aria-expanded={libraryOpen} aria-controls={styleDrawerId}
          onClick={libraryOpen ? closeStyleDrawer : () => setLibraryOpen(true)}>{compact ? '样式' : libraryOpen ? '收起样式面板' : '样式面板'}</Button>
        {!guided ? <Text type="secondary" className="wxc-canvas-tip">点左侧样式插入，点画布块直接编辑</Text> : null}
      </div>
      <div className="wxc-canvas-toolbar-right">
        <div className="wxc-undo-group" role="group" aria-label="撤销重做">
          <button
            type="button" className="wxc-undo-btn"
            disabled={!historyRef.current.canUndo()} onClick={handleUndo} title="撤销 ⌘Z" aria-label="撤销"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M9 13.5 4.5 9 9 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M4.5 9h9a5.5 5.5 0 0 1 0 11H11" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button
            type="button" className="wxc-undo-btn"
            disabled={!historyRef.current.canRedo()} onClick={handleRedo} title="重做 ⌘⇧Z" aria-label="重做"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M15 13.5 19.5 9 15 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M19.5 9h-9a5.5 5.5 0 0 0 0 11H13" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
  const toolRail = (
    <ComposerToolRail
      compact={compact}
      editingTools={compact ? canvasToolbar : null}
      doc={doc}
      layoutMode={layoutMode}
      onToggleLayout={setLayoutMode}
      editAids={editAids}
      onEditAids={setEditAids}
      body={effectiveConfig.body}
      accent={effectiveConfig.accent}
      page={effectiveConfig.page}
      onGlobalProps={handleGlobalProps}
      publish={{
        check: runDeliveryCheck, copy: handleCopyRich, articlePreview: () => setArticlePreviewOpen(true),
        mobilePreview: handleMobilePreview, mobilePending: previewGen,
        download: handleDownloadPack, downloadPending: downloadingImages, markdown: handleCopyMarkdown, svg: handleCopySvgSource,
        samples: sampleReferences.length ? () => setSampleReferencesOpen(true) : null,
      }}
    />
  );

  return (
    <Layout ref={composerRoot} className={`wxc-composer${guided ? ' wxc-guided' : ''}`} style={{ padding: isMobile ? 10 : 16 }}>
      <Modal title="新建推文" visible={creationOpen} onCancel={() => setCreationOpen(false)} footer={null} width={420}>
        <div className="wxc-create-options">
          {onOpenContentDraft && <section>
            <strong>有来稿，或想直接写正文</strong>
            <ImportManuscript userId={currentUser?.id} workspaceId={workspaceId} selectedPhotos={[]} material=""
              onUse={startManuscript} onWrite={() => startManuscript({ markdown: '' }, 'edit')} />
            <PublishedReference userId={currentUser?.id} workspaceId={workspaceId} disabled={saving}
              onMaterial={source => startContentDraft(makePublishedWechatDraft(source))} />
          </section>}
          <section>
            <strong>有活动照片或采访材料</strong>
            <Button icon={<IconSparkleAI />} aria-label="AI 工作流" aria-description="先选图、整理材料，再写稿"
              onClick={() => { if (onStartAiWorkflow?.() !== false) setCreationOpen(false); }}>选图写稿 · AI 工作流</Button>
          </section>
          <section>
            <strong>直接排版或复用推文样式</strong>
            <Button icon={<IconEditStroked />} aria-label="自定义编辑台" aria-description="直接打开排版画布"
              onClick={() => { setCreationOpen(false); startCustomFile(); }}>打开画布 · 自定义编辑台</Button>
          </section>
        </div>
      </Modal>
      {view === 'manager' ? (
        <Content>
          <div className="wxc-manager">
            <div className="wxc-manager-head">
              <h2 style={{ margin: 0 }}>公众号推文</h2>
              {parkedManual ? <Button size="small" onClick={resumeManualDraft}>继续手动草稿</Button> : null}
              {legacyAvailable ? <Button size="small" theme="borderless" onClick={importLegacyDraft}>导入本机旧草稿</Button> : null}
            </div>
            <div className="wxc-manager-grid">
              <button type="button" className="wxc-manager-new" onClick={newFile}>
                <span className="wxc-manager-new-plus" aria-hidden="true">＋</span>
                <span>新建推文</span>
              </button>
              {files.map((item) => {
                const isDraft = item.recovery === true;
                const busyAction = isDraft ? (recovery.busy?.key === item.key ? recovery.busy.action : null)
                  : archiveBusyKey?.startsWith(item.id + ':') ? archiveBusyKey.slice(String(item.id).length + 1) : null;
                const rowBusy = isDraft ? Boolean(recovery.busy) : Boolean(busyAction);
                return (
                  <div key={item.key} className={`wxc-manager-card${isDraft ? ' is-draft' : ''}`}>
                    <button
                      type="button"
                      className="wxc-manager-card-open"
                      onClick={() => {
                        if (item.manual) openManualDraft(item);
                        else if (isDraft) {
                          cancelArchiveOpen();
                          recovery.open(item);
                        } else openFileById(item);
                      }}
                      disabled={rowBusy}
                      title={`打开「${item.name}」`}
                    >
                      <div className="wxc-manager-card-name">{item.name}</div>
                      <div className="wxc-manager-card-meta">{isDraft ? item.status : `${item.blockCount ?? 0} 块 · ${item.imageCount ?? 0} 图`}</div>
                      <div className="wxc-manager-card-time">{formatArchiveTime(item.updatedAt)}</div>
                      {busyAction === 'open' ? <div className="wxc-manager-card-loading">打开中…</div> : null}
                    </button>
                    {isDraft ?
                      <Button size="small" theme="borderless" className="wxc-manager-draft-delete" icon={<IconTrash />}
                        title="删除草稿" aria-label="删除草稿" loading={busyAction === 'delete'} disabled={rowBusy}
                        onClick={fileAction(item, item.manual ? discardManualDraft : recovery.discard)} /> :
                      <div className="wxc-manager-card-actions">
                        <Button size="small" disabled={rowBusy} onClick={fileAction(item, handleRenameFile)}>重命名</Button>
                        <Button size="small" loading={busyAction === 'dup'} disabled={rowBusy} onClick={fileAction(item, handleDuplicateFile)}>复制</Button>
                        <Button size="small" type="danger" loading={busyAction === 'delete'} disabled={rowBusy} onClick={fileAction(item, handleDeleteArchiveItem)}>删除</Button>
                      </div>}
                  </div>
                );
              })}
              {archiveListError || recovery.failed ? (
                <div className="wxc-manager-state" role="status">
                  <Text type="secondary">部分推文暂时无法加载</Text>
                  <Button size="small" theme="borderless" onClick={() => {
                    if (archiveListError) loadArchiveList();
                    if (recovery.failed) recovery.reload();
                  }}>重试</Button>
                </div>
              ) : !files.length && (archiveListLoading || recovery.loading) ? (
                <div className="wxc-manager-state"><Text type="secondary">加载中…</Text></div>
              ) : !files.length ? (
                <div className="wxc-manager-state"><Empty description="还没有推文，点「新建推文」开始排版" /></div>
              ) : null}
            </div>
          </div>
        </Content>
      ) : !CanvasEditor ? (
        <Content>
          {canvasFailed ? <div role="alert">
            排版画布加载失败。<Button size="small" onClick={retryCanvas}>重试</Button>
            {!guided && <Button size="small" onClick={goToManager}>返回文件管理</Button>}
          </div> : <p role="status">正在加载排版画布…</p>}
        </Content>
      ) : (
      <>
      {!guided && localSaveFailed && <p role="alert">本机暂时无法保存草稿，请将修改保存到推文文件后再离开。</p>}
      <Header className="wxc-page-header" style={{ background: 'transparent', padding: 0, marginBottom: 12 }}>
        {!guided ? <div className="wxc-editor-bar">
          <Button size="small" onClick={goToManager}>← 文件管理</Button>
          <span className="wxc-editor-filename" title={openName || '未保存的新推文'}>
            {openName || '未保存的新推文'}
            {dirty ? <em className="wxc-dirty-dot" title="有未保存的更改">●</em> : null}
          </span>
          <span className="wxc-editor-bar-spacer" />
          <Button size="small" type="primary" loading={saving} onClick={() => requestSave()}>{openId == null ? '保存到文件' : '保存'}</Button>
        </div> : null}

        <div className="wxc-meta-row">
          <div className="wxc-field wxc-title-field">
            <div className="wxc-title-label-row">
              <label className="wxc-field-label" htmlFor="wxc-title-input">标题</label>
              {compact ? <span className={`wxc-field-count${titleOver ? ' is-over' : ''}`}>{titleLen}/{TITLE_LIMIT}</span> : null}
            </div>
            {compact ? (
              <div className="wxc-title-grow" data-value={title}>
                <textarea id="wxc-title-input" ref={titleInputRef} rows={1} value={title}
                  placeholder="文章标题" onChange={event => setTitle(event.target.value.replace(/[\r\n]+/g, ' '))}
                  onKeyDown={event => { if (event.key === 'Enter' && !isComposingKey(event)) event.preventDefault(); }} />
              </div>
            ) : (
              <Input id="wxc-title-input" ref={titleInputRef} value={title}
                onChange={setTitle} placeholder="文章标题，公众号列表页展示" />
            )}
            {compact ? (
              <button type="button" className="wxc-digest-toggle" aria-expanded={digestOpen} aria-controls="wxc-digest-field"
                onClick={() => setDigestOpen(open => !open)}>{digestOpen ? '收起摘要' : digest ? '编辑摘要' : '添加摘要'}</button>
            ) : <span className={`wxc-field-count${titleOver ? ' is-over' : ''}`}>{titleLen}/{TITLE_LIMIT}</span>}
          </div>
          <div className="wxc-field" id="wxc-digest-field" hidden={compact && !digestOpen}>
            <label className="wxc-field-label" htmlFor="wxc-digest-input">摘要（可选）</label>
            <Input
              id="wxc-digest-input"
              ref={digestInputRef}
              value={digest}
              onChange={(v) => setDigest(v)}
              placeholder="摘要，显示在分享卡片和消息列表"
            />
            <span className={`wxc-field-count${digestOver ? ' is-over' : ''}`}>{digestLen}/{DIGEST_LIMIT}</span>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <PublishedReference userId={currentUser?.id} workspaceId={workspaceId} disabled={!active || saving || aiBusy}
            current={currentPublication} onAppend={appendPublication} appendLabel="追加到正文末尾" />
          {layoutClips.length > 0 && <PublicationSources clips={layoutClips} doc={historyRef.current.current().doc} />}
          {onTransfer ? <TransferManuscript source="wechat_article" content={transferSource} disabled={saving}
            onTransfer={transferLayout} /> : null}
        </div>
      </Header>

      <Content>
        <div className="wxc-workspace">
          {!compact ? canvasToolbar : null}
          {/* 桌面随画布吸顶，窄屏由样式面板按钮打开抽屉。 */}
          {styleDrawerOpen ? <div className="wxc-side-backdrop" aria-hidden="true" onClick={closeStyleDrawer} /> : null}
          <aside {...styleDrawer} id={styleDrawerId} className={`wxc-side-lib${styleDrawerOpen ? ' is-open' : ''}`}
            role={styleDrawerOpen ? 'dialog' : undefined} aria-modal={styleDrawerOpen || undefined}
            aria-label={styleDrawerOpen ? '样式面板' : undefined}>
            <div className="wxc-side-head">
              <button ref={styleCloseRef} type="button" className="wxc-side-close" aria-label="关闭样式面板" onClick={closeStyleDrawer}>×</button>
              <div className="wxc-side-toptabs" role="tablist" aria-label="面板切换">
                {[['style', '样式'], ['album', '相册'], ['tpl', '模板'], ['fav', '收藏']].map(([key, name]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={sideTab === key}
                    className={`wxc-side-toptab${sideTab === key ? ' is-active' : ''}`}
                    onClick={() => switchSideTab(key)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            </div>
            {visitedTabs.album && (
              <div className="wxc-tabpane" style={sideTab === 'album' ? undefined : { display: 'none' }}>
                <AlbumPanel headers={scopeHeaders}
                  onInsertPhoto={choosePanelPhoto}
                  onToggleFavorite={togglePhotoFav}
                  starDisabled={id => favorites.library.busy || Boolean(favorites.library.error) || favorites.isPending('photo', id)}
                  favoritePhotoKeys={favoritePhotoKeys}
                />
              </div>
            )}
            {visitedTabs.tpl && (
              <div className="wxc-tabpane" style={sideTab === 'tpl' ? undefined : { display: 'none' }}>
                <TemplatePanel
                  onAutoImageFill={() => { cancelPick(); setAiImageOpen(true); }}
                  placeholderImageCount={placeholderImageSlots.length}
                  onApplyTemplate={handleApplyTemplate}
                  onAppendTemplate={handleAppendTemplate}
                  appliedTemplateKey={appliedTemplateKey}
                  slots={slots} emptyCanvas={emptyCanvas}
                  aiBusy={aiBusy}
                  onAiFill={handleAiFill}
                  aiBrief={aiBrief} needsReview={fillReview}
                  onAiBriefChange={setAiBrief}
                />
              </div>
            )}
            {visitedTabs.fav && (
              <div className="wxc-tabpane" style={sideTab === 'fav' ? undefined : { display: 'none' }}>
                {favorites.library.error ? (
                  <div className="wxc-fav-loaderr">
                    <p>收藏加载失败，可能是网络问题。</p>
                    <Button size="small" onClick={favorites.library.refresh}>重试</Button>
                  </div>
                ) : favorites.library.busy ? <p role="status">正在读取收藏…</p> : (
                  <FavoritesPanel
                    styleFavs={styleFavs}
                    photoFavs={photoFavs}
                    snippets={favorites.snippets}
                    isPending={favorites.isPending}
                    renderBlock={renderBlockPreview}
                    renderSnippet={renderSnippetPreview}
                    onInsertBlock={handleFavInsertBlock}
                    onInsertPhoto={choosePanelPhoto}
                    onInsertSnippet={insertSnippet}
                    onRemoveFav={changeFavorite}
                  />
                )}
              </div>
            )}
            {/* 样式 tab 用 display 显隐而非卸载：保住复现链接与块列表滚动位置 */}
            <div className="wxc-style-pane" style={sideTab === 'style' ? undefined : { display: 'none' }}>
            {styleLibraryFailed && <Button size="small" onClick={() => {
              styleRequest.current = null;
              loadMyBlocks();
            }}>重试读取样式库</Button>}
            <div className="wxc-lib-extract">
              <input
                className="wxc-lib-extract-input"
                value={reproduceUrl}
                onChange={(e) => setReproduceUrl(e.target.value)}
                placeholder="粘贴公众号推文链接…"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !importing && !isComposingKey(e)) {
                    e.preventDefault();
                    handleImportArticle();
                  }
                }}
              />
              <div className="wxc-lib-extract-actions">
                <Button size="small" type="primary" loading={importing} disabled={importing} onClick={handleImportArticle} title="全文复现到画布：文字、图片、排版全保留">
                  {importing ? '复现中…' : '全文复现'}
                </Button>
              </div>
            </div>
            <div className="wxc-lib-tabs">
              {BLOCK_TYPES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`wxc-lib-tab${libType === t.key ? ' is-active' : ''}`}
                  onClick={() => setLibType(t.key)}
                >
                  {t.name}
                </button>
              ))}
            </div>
            <div className="wxc-lib-accents" title="主题色：作用于可换色的样式块，以及全文复现导入后识别出的推文配色（一键换色）">
              <span className="wxc-lib-accents-label">主题色</span>
              {ACCENT_CHOICES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`wxc-lib-accent-dot${(effectiveConfig.accent || '').toLowerCase() === hex ? ' is-active' : ''}`}
                  style={{ background: hex }}
                  onClick={() => applyAccent(hex)}
                  aria-label={`主题色 ${hex}`}
                />
              ))}
              {/* 任意取色：native color input，超出 8 个预设时用；派生浅底/深字/辅助色联动整篇 */}
              <label className="wxc-lib-accent-custom" title="自定义主题色">
                <input
                  type="color"
                  value={/^#[0-9a-fA-F]{6}$/.test(effectiveConfig.accent || '') ? effectiveConfig.accent : '#1a1a1a'}
                  onChange={(e) => applyAccent(e.target.value)}
                  aria-label="自定义主题色"
                />
              </label>
            </div>
            {replaceTarget ? (
              <div className="wxc-lib-replace-bar">
                正在为选中块换样式
                <button type="button" onClick={() => setReplaceTarget(null)}>取消</button>
              </div>
            ) : null}
            {[...Object.values(styleCatalog)].filter((b) => b.type === libType && !b.legacy && !b.originStyleId).length === 0 ? <div className="wxc-lib-empty" role="status">
              当前分类暂无可用样式。可切换上方分类，或用「AI 排版」生成；组图样式为空时可先从推文观察库采集。
            </div> : null}
            <div className="wxc-lib-list">
              {[...Object.values(styleCatalog)].filter((b) => b.type === libType && !b.legacy && !b.originStyleId)
                .sort((a, b) => Number(b.source === 'observed') - Number(a.source === 'observed')).map((b) => (
                <div
                  key={b.id}
                  data-style-id={b.id}
                  className={`wxc-lib-block${b.type === 'imageGroup' ? ' wxc-lib-block--gallery' : ''}${(b.type === 'imageGroup' ? imageRunForUid(doc, replaceTarget || selectedUid)?.styleId : effectiveConfig[libType]) === b.id ? ' is-active' : ''}`}
                >
                  <ComposerCardAction label={b.name}
                    title={`${b.name}（${b.type === 'imageGroup' ? '应用到组图' : replaceTarget ? '替换样式' : '点击插入 / 拖到内容块替换'}）`}
                    onClick={() => applyBlockPick(libType, b.id)}
                    drag={{ kind: 'style-block', data: { type: b.type, blockId: b.id }, ghostLabel: b.name }} />
                  <div className="wxc-lib-block-stage" inert aria-hidden="true">
                    <PreviewBody className="wxc-lib-block-scale" render={renderBlockPreview} value={b} />
                  </div>
                  <div className="wxc-lib-block-meta">
                    <span className="wxc-lib-block-name">{b.name}</span>
                    {b.type !== 'imageGroup' ? <button
                      type="button"
                      className={`wxc-lib-block-star${favoriteBlockKeys.has(b.id) ? ' is-on' : ''}`}
                      title={favoriteBlockKeys.has(b.id) ? '取消收藏' : '收藏'}
                      aria-label={favoriteBlockKeys.has(b.id) ? '取消收藏' : '收藏'}
                      disabled={favorites.library.busy || Boolean(favorites.library.error) || favorites.isPending('styleBlock', b.id)}
                      onClick={() => toggleStyleFav(b)}
                    >
                      {favoriteBlockKeys.has(b.id) ? '★' : '☆'}
                    </button> : null}
                    {b.source === 'observed' ? <span className="wxc-lib-badge">观察库</span> : null}
                    {b.source === 'extracted' ? (
                      <>
                        <span className="wxc-lib-badge">我的库</span>
                        <button
                          type="button"
                          className="wxc-lib-block-del"
                          title="从我的样式库删除"
                          onClick={() => handleDeleteMyBlock(b)}
                        >
                          ×
                        </button>
                      </>
                    ) : null}
                  </div>
                  {b.type === 'imageGroup' && b.sourceUrl ? <a className="wxc-gallery-source" href={b.sourceUrl} target="_blank" rel="noreferrer"
                    onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
                    {b.sourceAccount} · {b.galleryKind === 'carousel' ? `2 至 ${MAX_WECHAT_GROUP_PHOTOS} 图` : `${b.slots} 图组`} · 查看原文
                  </a> : null}
                </div>
              ))}
              {libType === 'signoff' ? (
                <button type="button"
                  className={`wxc-lib-block wxc-lib-block--none${effectiveConfig.signoff === null ? ' is-active' : ''}`}
                  onClick={() => applyBlockPick('signoff', null)}
                >
                  <span className="wxc-lib-block-stage"><span className="wxc-lib-none-text">不要落款</span></span>
                </button>
              ) : null}
            </div>
            </div>
          </aside>

          {compact ? toolRail : null}

          <div className="wxc-workarea">
            <div className="wxc-canvas-region" ref={canvasRegionRef} tabIndex={-1} aria-label="正文画布">
              <CanvasEditor
                ref={canvasApiRef}
                doc={doc}
                onChange={applyDocChange}
                selectedUid={selectedUid}
                onSelect={setSelectedUid}
                blocksById={blocksById}
                globalAccent={effectiveConfig.accent}
                bodyConfig={effectiveConfig.body}
                layoutMode={layoutMode}
                editAids={editAids}
                pageStyle={pageStyle}
                onRequestStylePicker={(type, uid) => { setSideTab('style'); setLibType(type || 'body'); setReplaceTarget(uid); setLibraryOpen(true); }}
                onRequestImagePick={(uid, imgIndex) => openPhotoPicker(imgIndex !== undefined ? { uid, imgIndex } : uid)}
                onRequestImageEdit={handleRequestImageEdit}
                onManageImages={(uid) => setRawImagesUid(uid)}
                onExternalDrop={handleExternalDrop}
                onNotify={(type, msg) => { (Toast[type] || Toast.info)(msg); }}
                onFavoriteSelection={favoriteSelection}
              />
            </div>

          </div>
          {!compact ? toolRail : null}
        </div>
      </Content>
      </>
      )}

      <Modal visible={active && view === 'editor' && deliveryReview !== null}
        title={deliveryReview?.failed ? '配图核验未通过' : '交稿前检查'} width={520}
        lockBackground onCancel={closeDeliveryCheck}
        footer={deliveryReview?.failed ? null : <Button onClick={runDeliveryCheck}>重新检查</Button>}>
        {deliveryReview?.checking ? <p role="status">正在检查封面…</p> : null}
        {deliveryReview?.issues.length ? <ul className="ctr-delivery-issues" aria-label="交稿检查结果">
          {deliveryReview.issues.map(issue => <li key={issue.target + (issue.uid ?? '')}>
            <div>
              <strong>{issue.label}</strong>
              <p>{issue.problems.join('；')}</p>
            </div>
            <div className="ctr-delivery-actions">
              <Button size="small" aria-label={`定位到${issue.label}`} onClick={() => locateDeliveryIssue(issue)}>去处理</Button>
              {issue.replacements?.map(position => <Button key={position} size="small"
                aria-label={`更换${issue.label}第 ${position + 1} 张图`} onClick={() => {
                  const block = doc.find(item => item.uid === issue.uid);
                  if (block?.kind === 'raw') openPhotoPicker({ uid: issue.uid, imgIndex: position });
                  else if (block?.type === 'imageCard') openPhotoPicker(issue.uid);
                }}>换第 {position + 1} 张图</Button>)}
              {issue.coverSource && <Button size="small" theme="borderless" aria-label={`清除${issue.label}`}
                onClick={() => clearDeliveryCover(issue)}>清除封面</Button>}
            </div>
          </li>)}
        </ul> : deliveryReview && !deliveryReview.checking ? <p role="status">本次检查未发现待处理项。</p> : null}
      </Modal>

      {aiImageOpen && <AIImageFillModal
        visible
        onClose={closeAiImagePicker}
        slots={placeholderImageSlots}
        doc={doc}
        headers={scopeHeaders}
        onApply={handleApplyImagePicks}
      />}

      <PhotoPickerModal headers={scopeHeaders}
        visible={pickerOpen}
        onClose={closePhotoPicker}
        onSourceChange={cancelPick}
        stationItems={stationItems}
        onPick={choosePickerPhoto}
        replacing={!!pickerTarget && !pickerTarget.insertStyle}
      />

      {/* 全文复现：完整推文预览层，单击选块/双击改字/框选多选，选完再决定替换或追加 */}
      {importResult && <ImportPreviewModal
        visible
        result={importResult}
        canvasHasContent={docHasContent}
        onClose={() => setImportResult(null)}
        onImport={(selectedBlocks, mode) => applyImportedArticle({ ...importResult, blocks: selectedBlocks }, mode)}
      />}

      <Modal title="样稿来源" visible={sampleReferencesOpen} footer={null}
        width={isMobile ? 'calc(100vw - 24px)' : 440} onCancel={() => setSampleReferencesOpen(false)}>
        <ul>{sampleReferences.map(sample => <li key={sample.sourceUrl}>
          <a href={sample.sourceUrl} target="_blank" rel="noreferrer">{sample.title || '查看公众号原文'}</a>
          {sample.author ? <span> · {sample.author}</span> : null}
        </li>)}</ul>
      </Modal>

      {/* 图片编辑器：裁切/旋转/翻转/比例/滤镜，输出 data URL 写回图片 */}
      {imgEditTarget && <ImageEditorModal
        key={imgEditTarget.cover || `${imgEditTarget.uid}-${imgEditTarget.imgIndex}`}
        src={imgEditTarget.src}
        coverRatio={imgEditTarget.cover ? imgEditTarget.cover === 'small' ? '1:1' : '2.35:1' : undefined}
        coverHeaders={scopeHeaders}
        coverPhotoId={imgEditTarget.storedId}
        onClose={() => setImgEditTarget(null)}
        onApply={applyImageEdit}
      />}

      {/* 推文预览：公众号文章页样式(标题/公众号名·作者·时间/正文) + 大小图封面编辑 + 两张卡片预览 */}
      <ArticlePreviewModal
        visible={articlePreviewOpen}
        onClose={() => { if (!pickerOpen && !imgEditTarget) setArticlePreviewOpen(false); }}
        isMobile={isMobile}
        title={title}
        wxName={previewMeta.wxName}
        author={previewMeta.author}
        publishTime={previewMeta.publishTime}
        body={previewBody}
        output={previewOutput}
        onOutputChange={setPreviewOutput}
        coverBig={previewMeta.coverBig}
        coverSmall={previewMeta.coverSmall}
        coverBigPhotoId={previewMeta.coverBigPhotoId}
        coverSmallPhotoId={previewMeta.coverSmallPhotoId}
        coverHeaders={scopeHeaders}
        onUseCoverCandidate={coverCandidateId ? useCoverCandidate : undefined}
        onChangeMeta={setMetaField}
        onPickCover={which => openPhotoPicker({ cover: which })}
        onEditCover={handleRequestCoverEdit}
      />

      {clipboardConfirmation && <Modal visible title="配图已核验" okText="继续复制"
        onCancel={() => setClipboardConfirmation(null)} lockWhilePending onOk={async () => {
          if (clipboardConfirmation.scope !== clipboardScope.current) return;
          try {
            await clipboardConfirmation.write();
            clipboardConfirmation.onCopied();
          } catch (error) { Toast.error(error.message || '复制失败'); }
          finally { setClipboardConfirmation(null); }
        }}>
        <p>点击「继续复制」即可写入剪贴板。</p>
      </Modal>}

      {exportReview && <Modal visible title={exportReview.title} onCancel={() => setExportReview(null)}
        okText={exportReview.label} footer={exportReview.confirm ? undefined : null} onOk={async () => {
          if (exportReview.snapshot !== currentContent.current) {
            Toast.warning('排版稿已变化，请关闭后重新转出。');
            setExportReview(null);
            return;
          }
          try {
            if (await exportReview.confirm() !== false) setExportReview(null);
          } catch (error) { Toast.error(error.message || '转出失败，请重试'); }
        }}>
        <p>{exportReview.confirm ? '继续后，下列内容不会随稿带出，原稿会保留。' : '下列内容无法从当前稿件转出。'}</p>
        <ul>{describeLayoutOmissions(exportReview.omissions).map(reason => <li key={reason}>{reason}</li>)}</ul>
      </Modal>}
      {coverTransfer && <Modal visible title="是否带入公众号独立封面？" onCancel={() => {
        if (!checkingCover) setCoverTransfer(null);
      }} footer={null}>
        <p>确认后，图库原片将成为目标稿首图及图文包封面，公众号裁剪效果留在原稿。仅转正文会保留正文图序。</p>
        {coverTransfer.choices.map(choice => {
          const withinLimit = coverWithinLimit(choice);
          const enabled = choice.id && withinLimit && workspaceId !== undefined && coverTransfer.token;
          return <div key={choice.key}>
            <Button disabled={!enabled || checkingCover} onClick={() => { void confirmCoverTransfer(choice); }}>
              用{choice.label}原片作首图
            </Button>
            {!choice.id ? <small>{choice.conflict ? '封面图库编号不一致，请重新选图。' : '无法核对图库编号，请重新选择未裁剪的图库封面。'}</small>
              : !withinLimit ? <small>正文已有 {NEWS_PHOTO_LIMIT} 张图，无法再加入封面。</small> : null}
          </div>;
        })}
        <Button disabled={checkingCover} onClick={() => { void confirmCoverTransfer(); }}>仅转正文</Button>
        {checkingCover && <p role="status">正在核对封面读取权限…</p>}
        {coverTransferError && <p role="alert">{coverTransferError}</p>}
      </Modal>}

      {/* 本块图片列表：按 svg 分组逐张替换/编辑（叠层图点不准时用） */}
      <RawImagesModal
        visible={!!rawImagesUid}
        isMobile={isMobile}
        groups={rawImagesGroups}
        onReplace={index => openPhotoPicker({ uid: rawImagesUid, imgIndex: index })}
        onEdit={(index) => handleRequestImageEdit(rawImagesUid, index)}
        onClose={() => setRawImagesUid(null)}
      />

      <Modal
        visible={!!pendingStyle}
        title="应用此样式？"
        width={isMobile ? 'calc(100vw - 24px)' : 440}
        className="wxc-style-confirm"
        okText="应用样式"
        onOk={confirmStyleReplacement}
        onCancel={() => setPendingStyle(null)}
        okButtonProps={{ disabled: !replacementPreview }}
      >
        <div className="wxc-style-confirm-name">{pendingStyle?.style.name}</div>
        <PreviewBody className="wxc-style-confirm-preview" value={replacementPreview} />
      </Modal>

      {/* 手机预览：扫码或复制链接，手机上直接打开看排版效果 */}
      <Modal
        title="手机预览"
        visible={!!previewInfo}
        onCancel={() => setPreviewInfo(null)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 380}
      >
        {previewInfo ? (
          <div className="wxc-qr-body">
            <p className="wxc-qr-hint">用手机扫码，或复制链接在手机浏览器打开，即可看到排版效果（链接 20 分钟内有效）。</p>
            <PreviewBody className="wxc-qr-code" value={previewInfo.qrCode} />
            <div className="wxc-qr-url" title={previewInfo.url}>{previewInfo.url}</div>
            <div className="wxc-qr-actions">
              <Button type="primary" onClick={handleCopyPreviewUrl}>复制链接</Button>
              <Button type="tertiary" onClick={() => window.open(previewInfo.url, '_blank', 'noopener')}>本机打开</Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* 命名弹窗：首次把新推文保存为服务端文件（saveMode=new），或给已有文件重命名（saveMode=rename） */}
      <Modal
        title={saveMode === 'rename' ? '重命名推文' : saveCopy ? '另存推文副本' : '保存推文文件'}
        visible={archiveSaveOpen}
        lockWhilePending
        onCancel={() => { if (!saveLock.current) { setArchiveSaveOpen(false); pendingAfterSaveRef.current = null; } }}
        onOk={handleSaveNameConfirm}
        okText={saveMode === 'rename' ? '重命名' : '保存'}
        cancelText="取消"
        okButtonProps={{ loading: saving }}
      >
        <div className="wxc-archive-save-body">
          {saveCopy && <p role="status">{saveMode === 'missing'
            ? '当前工作区已找不到原文件，可将本页修改另存为一篇推文。'
            : '原稿已有新版本，可将本页修改另存为副本。'}</p>}
          <label className="wxc-field-label" htmlFor="wxc-archive-name-input">推文名称</label>
          <Input
            id="wxc-archive-name-input"
            value={archiveSaveName}
            onChange={(v) => setArchiveSaveName(v)}
            placeholder="未命名推文"
            maxLength={ARCHIVE_NAME_LIMIT}
            onEnterPress={handleSaveNameConfirm}
          />
        </div>
      </Modal>

      {/* 离开当前文件前的未保存提醒：保存并离开 / 不保存离开 / 取消 */}
      <Modal
        title="有未保存的更改"
        visible={!!leavePrompt}
        onCancel={() => setLeavePrompt(null)}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 420}
      >
        <div className="wxc-leave-prompt">
          <p>当前推文有未保存的更改，离开后未保存的修改将丢失。</p>
          <div className="wxc-leave-actions">
            <Button type="primary" loading={saving} onClick={handleLeaveSaveAndGo}>保存并离开</Button>
            <Button type="danger" onClick={handleLeaveDiscardAndGo}>不保存离开</Button>
            <Button type="tertiary" onClick={() => setLeavePrompt(null)}>取消</Button>
          </div>
        </div>
      </Modal>
    </Layout>
  );
}

export default WechatComposer;
