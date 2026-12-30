import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { getPhotoId } from './utils/photoMedia';
import useNewsStationDrop from './useNewsStationDrop';
import useNewsContent from './useNewsContent';
import useNewsEditHistory from './useNewsEditHistory';
import { extractFaceNames, toNameList } from './utils/photoPeople';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import { getNavigation, navigate } from './utils/navigation';
import { Layout, Input, TextArea, Modal, SegmentedControl, DatePicker, Button, Tag, Toast } from './ui';
import NewsChannelSettings, { NewsOutputChannels } from './NewsChannelSettings';
import NewsGenerationActions from './NewsGenerationActions';
import NewsSocialEditor from './NewsSocialEditor';
import NewsRelatedDrafts from './NewsRelatedDrafts';
import PublishedReference from './PublishedReference';
import PublicationClips from './PublicationClips';
import { addPublicationClip, dropPublicationClip, formatPublicationExcerpts, publicationManuscript } from './utils/publicationClips';
import NewsAlbumSuggestions from './NewsAlbumSuggestions';
import ActivitySourceReview, { ActivityReferences, isActivitySourceUnavailable } from './ActivitySourceReview';
import { appendActivityMaterial, detachActivitySource, editSourceMaterial } from './utils/newsSourceLinks';
import useNewsDispatch, { canRetryNewsJob } from './useNewsDispatch';
import { CHANNELS, checkNewsFacts,
  getNewsJobReferences } from './services/newsMatrixService';
import useNewsBatchProgress from './useNewsBatchProgress';
import { recheckDraftPhotos } from './services/wechatRecoveryPhotosService';
import { getToken } from './services/sessionToken';
import { newsDraftKey, importLegacyNewsDraft, formatNewsDate, recordNewsEdit, isNewsBatchDone,
restoreNewsForm, canSubmitNewsMaterial, withoutAlbumDefaults, newsMaterialReviewInput, splitNewsDraft,
keepNewsEdition, newsGenerationBase, newsGenerationConflicts, withoutActivityReviews } from './utils/newsWriterState';
import { articlePhotoSet, indexArticlePhotoReferences, mergeNewsPhotos, NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';
import { getMediaKind } from './services/transferStore';
import { wechatImportKey } from './utils/wechatDraftState';
import { copyText } from './utils/clipboard';
import './newsWriter.css';
import { IconClose, IconPlus, IconSparkleAI, IconDownload, IconTrash, IconChevronRight, IconEditStroked } from './ui/icons';
import { Images, MessageCircle, Newspaper, Table2 } from 'lucide-react';
import { articleTitle, articleBodyMarkdown, articleImageSources, resolveNewsPhotos, newsPhotoSupplyLine, withoutImageCaptions, withoutImageGroupMarkers } from './utils/newsArticle';
import PreviewBody from './ui/PreviewBody';
import { cloneArticlePreview, countVisibleChars, normalizeDraftMarkdown, renderNewsPreviewHtml, renderNewsPreviewBody } from './utils/newsArticlePreview';
import { isSocialChannel } from './utils/mediaPlatforms';
import { NOTE_MODES, assignmentFor, changeNoteMode, channelSettings, resolveAssignment } from './utils/newsAssignment';
import { socialNote, editSocialNote, restoreSocialDeliveryText, socialDeliveryText, weiboTextWithTitle } from './utils/socialNote';
import { newsPlainText } from './utils/newsPlainText';
import { manuscriptSourceCheck, manuscriptTopics, normalizeManuscriptHandoff, plainTextToManuscriptMarkdown, retainArticlePhotos, retainSiblingPhotos } from './utils/manuscriptHandoff';
import { ImportManuscript, materialText } from './NewsIntake';
import NewsDocumentToolbar from './NewsDocumentToolbar';
import useNewsCapabilities from './useNewsCapabilities';
import useNewsDraftStorage from './useNewsDraftStorage';
import { downloadBlob } from './utils/downloadBlob';
import { NewsPhotoMaterials, NewsPhotoPicker, NewsResultComparison } from './newsDialogs';
import { ActivityLookup } from './activityDialogs';
import NewsFactReview from './NewsFactReview';
import NewsPreviewDownload from './NewsPreviewDownload';
import NewsMaterialReview from './NewsMaterialReview';
import useDeferredComponent from './ui/useDeferredComponent';
import './NewsDesk.css';
import WechatContentTemplatePicker from './WechatContentTemplatePicker';
import WechatReferencePicker from './WechatReferencePicker';
import { referenceFindings } from './utils/wechatReferences';
import { NewsInsights, NewsReferencePanel } from './NewsInsights';
import { CancelArchive } from './useMediaArchive';
import { useNewsImageDownload } from './wechat/useNewsImageDownload';


const loadDraftChat = () => import(/* webpackChunkName: "news-draft-chat" */ './NewsDraftChat');

function NewsDraftChat(props) {
  // A restored suggestion needs to resume even if the user hasn't selected
  // any text yet. Otherwise there is no UI or polling until a selection.
  const [resume] = React.useState(() => {
    try { return Boolean(props.storageKey && localStorage.getItem(props.storageKey)); }
    catch { return true; }
  });
  const { Component, failed, retry } = useDeferredComponent(loadDraftChat, resume || Boolean(props.selection));
  if (Component) return <Component {...props} />;
  return failed ? <Button size="small" onClick={retry}>重试加载改稿助手</Button> : null;
}

const loadArticleEditor = () => import(/* webpackChunkName: "news-article-editor" */ './NewsArticleEditor');
// A restored document can transfer to either social platform immediately.
// Only a new standalone news article or brief needs the opening form.
const loadOpening = () => import(/* webpackChunkName: "news-opening" */ './NewsOpening');

function NewsOpening(props) {
  const { Component, loading, failed, retry } = useDeferredComponent(loadOpening);
  if (Component) return <Component {...props} />;
  if (failed) return <div role="alert">起稿区加载失败。<Button size="small" onClick={retry}>重试</Button></div>;
  return loading ? <p role="status">正在打开编辑器…</p> : null;
}

function NewsArticleEditor({ materialPhotos, ...props }) {
  const { Component, loading, failed, retry } = useDeferredComponent(loadArticleEditor);
  if (Component) return <NewsPhotoMaterials.Provider value={materialPhotos}>
    <Component {...props} />
  </NewsPhotoMaterials.Provider>;
  if (failed) return <div role="alert">编辑器加载失败，可先在下方编辑源码。
    <Button size="small" onClick={retry}>重试加载编辑器</Button>
  </div>;
  return loading ? <p role="status">正在打开编辑器…</p> : null;
}

function NewsSourceEditor({ children }) {
  const [open, setOpen] = React.useState(false);
  return <details className="news-source-editor" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>源码与导出</summary>
    {open && children}
  </details>;
}

// 渠道状态中文标签（ai_jobs.status 取值集：pending/running/succeeded/failed/cancelled）
const CHANNEL_STATUS_LABEL = {
  pending: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消'
};

const MATERIAL_LIMIT = 20000;
const INITIAL_FORM_VALUES = {
    sourceMaterial: '',
    writingMode: 'draft',
    contentTemplate: 'auto',
    contentOutline: '',
    monitorReferences: [],
    reviewCredits: true,
    eventName: '',
    eventDate: null,
    location: '',
    organizer: '',
    participants: '',
    highlights: '',
    ...assignmentFor('press_release')
  };

function newFormValues(key) {
  return { ...INITIAL_FORM_VALUES, ...assignmentFor(key) };
}

function emptyChannelContent() {
  return { title: '', subtitle: '', markdownText: '', generatedHtml: '', extra: {}, photos: [], factCheck: null, references: null };
}
const EMPTY_CHANNEL_CONTENT = emptyChannelContent();
// The first handwritten edit can undo to a blank post. Keep its publication
// order explicit so a restored version never picks up reference photos.
const EMPTY_SOCIAL_POST = { ...EMPTY_CHANNEL_CONTENT, manual: true, extra: { plainBody: true, deliveryPhotoIds: [] } };

function resultContent({ result, cleaned, jobId, title }) {
  return {
    ...emptyChannelContent(), title, subtitle: result.subtitle || '', markdownText: cleaned || '',
    extra: result.extra || {}, photos: result.photos || [], factCheck: result.factCheck || null,
    references: Array.isArray(result.references) ? result.references : null,
    referenceStatus: result.referenceStatus || null, sourceJobId: jobId,
  };
}

// 该渠道结果是否存在需要人工核对的事实/禁用词命中
function hasFactIssues(content) {
  const fc = content && content.factCheck;
  if (!fc) return false;
  const issues = Array.isArray(fc.issues) ? fc.issues : [];
  const hits = Array.isArray(fc.forbiddenHits) ? fc.forbiddenHits : Array.isArray(fc.hits) ? fc.hits : [];
  return issues.length > 0 || hits.length > 0;
}

const { Header, Content } = Layout;

function NewsGenerationStatus({ startedAt, jobs, submitting, receiving, error, onReconnect }) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (receiving) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [receiving]);
  const list = Object.values(jobs);
  const complete = list.filter((job) => isNewsBatchDone(job.status)).length;
  const running = list.some((job) => job.status === 'running');
  const elapsed = Math.max(0, Math.floor((now - (startedAt || now)) / 1000));
  return <div className="news-generation-status" role="status" aria-live="polite">
    <div><span className="news-status-dot" aria-hidden="true" />
      <strong>{submitting ? '正在提交' : error ? '正在重新连接' : receiving ? '正在接收稿件' : running ? '正在生成初稿' : '等待生成'}</strong>
      {!receiving && <span>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>}
    </div>
    <span>{error ? '暂时无法读取任务状态，原任务已保留' : list.length ? `${complete} / ${list.length} 个渠道完成` : '正在创建任务'}</span>
    {error && !submitting ? <Button size="small" theme="borderless" onClick={onReconnect}>立即重连</Button> : null}
  </div>;
}

function AiNewsWriter(props) {
  const { initialChannelKey, currentUser, workspaceId, draftStorageKey } = props;
  const legacyKey = newsDraftKey(currentUser?.id, workspaceId);
  const standalone = !draftStorageKey && initialChannelKey !== 'wechat_article'
    && CHANNELS.some(channel => channel.key === initialChannelKey);
  const storageKey = draftStorageKey || (standalone ? newsDraftKey(currentUser?.id, workspaceId, initialChannelKey) : legacyKey);
  return <NewsWriter key={storageKey || (standalone ? initialChannelKey : undefined)} {...props}
    draftStorageKey={storageKey} legacyStorageKey={standalone ? legacyKey : null} />;
}

const NewsWriter = ({ requestedDraft, activityIntent, incoming, onDismiss, onTransfer, initialChannelKey = null, currentUser, workspaceId, headerActions, onOpenComposer, onArticleChange, restoredArticle, onRestoreConflict, initialDraft, onBusyChange, draftStorageKey: DRAFT_STORAGE_KEY, legacyStorageKey, onDraftSaved, snapshotHandle }) => {
  const scopeHeaders = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const preferredChannelKey = CHANNELS.some((item) => item.key === initialChannelKey) ? initialChannelKey : null;
  const preferredChannel = CHANNELS.find((item) => item.key === preferredChannelKey) || null;
  const isWechat = preferredChannelKey === 'wechat_article';
  const standalone = preferredChannel?.editor === 'writer';
  const skipNextAutoSaveRef = React.useRef(false);
  const { snapshot: draftSnapshotRef, readDraft, publish, storeDraft, savedRecord, failure: saveError, flush, canRestoreDraft, persisted } =
    useNewsDraftStorage(DRAFT_STORAGE_KEY, onDraftSaved, snapshotHandle);
  const [hasLegacyDraft, setHasLegacyDraft] = React.useState(false);
  const [draftReady, setDraftReady] = React.useState(false);

  // state
  // 不要默认预填已选照片，用户从中转站或手动选择后再加入
  const { selectedPhotos, setSelectedPhotos, channelContent, pendingResults, processedJobIds, setResults,
    updateChannelContent } = useNewsContent(EMPTY_CHANNEL_CONTENT);
  const [overrides, setOverrides] = React.useState({});
  const [sourceFailure, setSourceFailure] = React.useState(null);
  const [photoRecovery, setPhotoRecovery] = React.useState(null);
  const [checkingRecoveryPhotos, setCheckingRecoveryPhotos] = React.useState(false);
  const recoveryPhotoRequest = React.useRef(null);
  const recoveryPhotoToken = React.useRef(getToken());
  const recoveryPhotoPicker = React.useRef(false);
  React.useLayoutEffect(() => () => {
    recoveryPhotoRequest.current?.abort();
    recoveryPhotoRequest.current = null;
  }, [scopeHeaders, currentUser?.id, DRAFT_STORAGE_KEY]);
  const [photoPickerOpen, setPhotoPickerOpen] = React.useState(false);
  const [activityLookup, setActivityLookup] = React.useState(() => activityIntent ? { intent: activityIntent } : null);
  const [retainedActivityMaterial, setRetainedActivityMaterial] = React.useState(false);
  // Opening controls write into the normal draft. After reload the full
  // document resumes, without reviving a separate copy of the input fields.
  const [editingOpening, setEditingOpening] = React.useState(false);
  const [draftEpoch, setDraftEpoch] = React.useState(0);
  const focusBody = React.useRef(false);
  const [sourceOpen, setSourceOpen] = React.useState(null);
  const [inputError, setInputError] = React.useState('');
  const [formValues, setFormValues] = React.useState(() => newFormValues(preferredChannelKey));
  const [referenceArticle, setReferenceArticle] = React.useState('');
  const [publicationClips, setPublicationClips] = React.useState([]);
  const [interviewText, setInterviewText] = React.useState('');

  // 矩阵生成：渠道多选 + 批次状态 + 逐渠道内容（原单份 title/subtitle/markdownText/generatedHtml
  // 拆成 keyed map，key 为 channel_key；下方所有引用点同步改为读写 channelContent[activeChannelKey]）
  const [selectedChannels, setSelectedChannels] = React.useState(() => [preferredChannelKey || 'press_release']);
  const [activeChannelKey, setActiveChannelKey] = React.useState(preferredChannelKey);
  // Unconfirmed input belongs to this draft, not the undo stack or the delivery copy.
  const [topicDrafts, setTopicDrafts] = React.useState({});
  const topicField = React.useRef(null);
  const pendingTopic = topicDrafts[activeChannelKey] || '';
  const isBrief = activeChannelKey === 'report_brief';

  const activeContent = channelContent[activeChannelKey] || EMPTY_CHANNEL_CONTENT;
  const capabilities = useNewsCapabilities(scopeHeaders, selectedChannels);
  const isSocial = isSocialChannel(activeChannelKey);
  // A blank post has no publication photos. Reference photos only enter a
  // handwritten post via the photo picker or an explicit transfer.
  const note = React.useMemo(() => isSocial ? socialNote(activeContent, activeChannelKey,
    standalone && activeContent === EMPTY_CHANNEL_CONTENT ? [] : selectedPhotos) : null,
    [isSocial, standalone, activeContent, activeChannelKey, selectedPhotos]);
  const [locateRequest, setLocateRequest] = React.useState(null);
  // An unconfirmed topic can be the only edit when another channel finishes first.
  const resultChannels = CHANNELS.filter(({ key }) => channelContent[key] || pendingResults[key] || topicDrafts[key]?.trim());
  const currentChannel = CHANNELS.find(channel => channel.key === activeChannelKey);
  const waitingChannel = resultChannels.find(channel => pendingResults[channel.key]);
  const pendingBar = React.useRef(null);
  const hasOtherResult = resultChannels.some(({ key }) => key !== activeChannelKey);
  const manuscriptHeading = React.useMemo(() => articleTitle(activeContent.markdownText), [activeContent.markdownText]);
  const hasManuscript = Boolean(activeContent.manual || activeContent.title || activeContent.markdownText || activeContent.generatedHtml ||
    activeContent.history?.length || activeContent.redoHistory?.length || activeContent.extra?.xhsPages?.length);
  const inlineDocImages = React.useMemo(() => articleImageSources(activeContent.markdownText).length,
    [activeContent.markdownText]);
  const setActiveMarkdownText = React.useCallback((v, options) => {
    if (activeChannelKey) updateChannelContent(activeChannelKey, (base) => ({ ...base,
      markdownText: v, generatedHtml: '', factCheck: null,
      title: articleTitle(v) ?? base.title }), options);
  }, [activeChannelKey, updateChannelContent]);
  // 智能预填：出席人物 chips（来自已选照片 faceNames 汇总去重 + 手输追加），提交时并入 form.participants
  const [participantChips, setParticipantChips] = React.useState([]);
  const [participantDraft, setParticipantDraft] = React.useState('');
  const snapshotFor = React.useCallback(content => ({ title: content.title || '', markdown: content.markdownText || '',
    photos: articlePhotoSet(selectedPhotos, content.photos), formValues: { ...formValues, eventDate: formatNewsDate(formValues.eventDate) || null },
    interviewText, participantChips, extra: content.extra || {},
    references: Array.isArray(content.references) ? content.references : null,
    referenceStatus: content.referenceStatus || null, sourceJobId: content.sourceJobId || null }),
  [selectedPhotos, formValues, interviewText, participantChips]);
  const articleSnapshot = React.useMemo(() => snapshotFor(activeContent), [snapshotFor, activeContent]);
  const wechatContent = channelContent.wechat_article || EMPTY_CHANNEL_CONTENT;
  const articleReadyRef = React.useRef(false);
  React.useEffect(() => {
    if (!articleReadyRef.current) {articleReadyRef.current = true;return;}
    onArticleChange?.(snapshotFor(wechatContent));
  }, [wechatContent, snapshotFor, onArticleChange]);
  // 校验标红：某渠道被用户点「忽略」后折叠警示条，channelKey -> true
  const [collapsedWarnings, setCollapsedWarnings] = React.useState({});

  const applyResults = (jobs, generationBase) => {
    setEditingOpening(false);
    const completed = jobs.map(({ channelKey, result, jobId }) => {
      const photos = (result.photos || []).map(photo => {
        const source = selectedPhotos.find(item => String(item.id) === String(photo.id)) || {};
        return { ...source, ...photo, url: photo.url || source.url || source.thumbUrl || source.thumbSrc || source.thumb };
      });
      const social = isSocialChannel(channelKey);
      let cleaned = result.markdown ? resolveNewsPhotos(result.markdown, [...selectedPhotos, ...photos]) : '';
      if (!social) cleaned = normalizeDraftMarkdown(cleaned);
      if (!social && result.markdown && result.title && !articleTitle(cleaned)) cleaned = `# ${result.title}\n\n${cleaned}`;
      return { channelKey, result: { ...result, photos }, jobId, cleaned, title: result.title || formValues.eventName || '' };
    });
    setResults(previous => {
      const channelContent = { ...previous.channelContent };
      const pendingResults = { ...previous.pendingResults };
      const processed = new Set(previous.processedJobIds);
      for (const { channelKey, ...pending } of completed) {
        if (processed.has(pending.jobId)) continue;
        const base = channelContent[channelKey] || EMPTY_CHANNEL_CONTENT;
        if (newsGenerationConflicts(base, generationBase[channelKey], pending.jobId)) pendingResults[channelKey] = {
          ...pending, keepOriginal: generationBase[channelKey]?.keepOriginal,
        };
        else channelContent[channelKey] = recordNewsEdit(base, resultContent(pending));
        processed.add(pending.jobId);
      }
      return { channelContent, pendingResults, processedJobIds: [...processed] };
    });
    setActiveChannelKey(previous => previous || completed[0].channelKey);
    setCollapsedWarnings(previous => {
      const next = { ...previous };
      completed.forEach(({ channelKey }) => { delete next[channelKey]; });
      return next;
    });
  };
  const progress = useNewsBatchProgress(scopeHeaders, processedJobIds, applyResults, {
    scopeKey: DRAFT_STORAGE_KEY,
    onSourcesUnavailable: jobs => {
      const revoked = new Set(jobs.map(job => String(job.jobId)));
      setResults(previous => {
        const pending = Object.entries(previous.pendingResults);
        const kept = pending.filter(([, entry]) => !revoked.has(String(entry.jobId)));
        return kept.length === pending.length ? previous : { ...previous, pendingResults: Object.fromEntries(kept) };
      });
      setSourceFailure({ sources: formValues.activitySources, message: jobs[0]?.error, sourceKind: jobs[0]?.sourceKind });
    },
  });
  const { batchId, batchStatus, channelJobs, generationStartedAt, trackingError, generationBaseRef,
    restoreBatchTracking, reconnect, revalidating } = progress;
  const { isGenerating, isSubmitting, generate, retryChannel } = useNewsDispatch({
    draftKey: DRAFT_STORAGE_KEY, headers: scopeHeaders, progress, snapshot: draftSnapshotRef, storeDraft, flush,
    onStart: () => setSourceFailure(null),
    onNewBatch: () => setResults(previous => ({ ...previous, processedJobIds: [] })),
    onError: handleSubmissionError,
  });
  const handleRetryChannel = key => retryChannel(key, formValues.activitySources);
  React.useEffect(() => {onBusyChange?.(isGenerating);}, [isGenerating, onBusyChange]);
  const [showAdvancedEditor, setShowAdvancedEditor] = React.useState(false);
  const [advancedPrompt, setAdvancedPrompt] = React.useState('');
  const [documentView, setDocumentView] = React.useState('editor');
  const [editSelection, setEditSelection] = React.useState(null);
  const [editHighlight, setEditHighlight] = React.useState(null);
  const captionlessMarkdown = React.useMemo(() => documentView === 'editor'
    ? withoutImageCaptions(activeContent.markdownText) : activeContent.markdownText, [documentView, activeContent.markdownText]);
  const clearImageCaptions = () => {
    if (isGenerating || captionlessMarkdown === activeContent.markdownText) return;
    updateChannelContent(activeChannelKey, base => base.markdownText !== activeContent.markdownText ? base
      : { ...base, markdownText: captionlessMarkdown, generatedHtml: '', factCheck: null });
    setEditSelection(null);
    setEditHighlight(null);
  };
  const [selectedReference, setSelectedReference] = React.useState(null);
  React.useEffect(() => {setSelectedReference(null);}, [activeChannelKey, activeContent.sourceJobId]);
  React.useEffect(() => {
    const jobId = Number(activeContent.sourceJobId),channel = activeChannelKey;
    if (!Number.isSafeInteger(jobId) || jobId < 1 || activeContent.references !== null && activeContent.references !== undefined) return undefined;
    const controller = new AbortController();
    getNewsJobReferences(jobId, { signal: controller.signal,
      headers: scopeHeaders }).then((result) => {
      if (controller.signal.aborted || !Array.isArray(result.references)) return;
      updateChannelContent(channel, (base) => Number(base.sourceJobId) === jobId && base.references == null ?
      { ...base, references: result.references } : base, { record: false });
    }).catch(() => {/* Older or inaccessible jobs remain explicitly unrecorded. */});
    return () => controller.abort();
  }, [activeChannelKey, activeContent.sourceJobId, activeContent.references, scopeHeaders, updateChannelContent]);
  React.useEffect(() => {
    setDocumentView('editor'); setEditSelection(null); setEditHighlight(null); setLocateRequest(null);
  }, [activeChannelKey]);
  const restoreIdRef = React.useRef(null);
  React.useEffect(() => {
    if (!draftReady || !restoredArticle?.restoreId || restoreIdRef.current === restoredArticle.restoreId || isGenerating) return;
    restoreIdRef.current = restoredArticle.restoreId;
    if (!canRestoreDraft(restoredArticle)) { onRestoreConflict?.(restoredArticle.restoreId); return; }
    const article = restoredArticle.article;
    if (typeof article?.markdown !== 'string') return;
    updateChannelContent('wechat_article', (base) => ({ ...emptyChannelContent(), title: article.title || '',
      markdownText: article.markdown, photos: article.photos || [], extra: article.extra || {},
      references: Array.isArray(article.references) ? article.references : null,
      referenceStatus: article.referenceStatus || null, sourceJobId: article.sourceJobId || null }),
      { replacingPhotos: selectedPhotos });
    setActiveChannelKey('wechat_article');setSelectedChannels(['wechat_article']);
    setSelectedPhotos(article.photos || []);
    // A layout writeback edits this manuscript. Its live sources and undecided generation still belong to it.
    if (!restoredArticle.writeback) {
      setFormValues({ ...newFormValues('wechat_article'), ...restoreNewsForm(article.formValues || {}) });
      setPublicationClips([]);
      setReferenceArticle('');
      setInterviewText(article.interviewText || '');setParticipantChips(article.participantChips || []);
      restoreBatchTracking({});
      setResults(previous => ({ ...previous, pendingResults: {}, processedJobIds: [] }));
    }
    setDocumentView('editor');
  }, [draftReady, restoredArticle, isGenerating, canRestoreDraft, onRestoreConflict, restoreBatchTracking,
    updateChannelContent, selectedPhotos, setSelectedPhotos, setResults]);
  const isMobile = useMaxWidth(768);
  const previewContentRef = React.useRef(null);

  const clearAllDraft = React.useCallback(() => {
    if (isGenerating) {Toast.info('生成任务仍在后台处理，请完成后再清空');return;}
    try {
      // Keep a cleared channel from importing the old shared draft again.
      if (storeDraft(legacyStorageKey ? null : undefined) === false) {
        Toast.warning('草稿已在其他页面更新，当前内容已保留');
        return;
      }
    } catch {
      Toast.error('无法清空本地草稿，请稍后重试');
      return;
    }
    skipNextAutoSaveRef.current = true;
    draftSnapshotRef.current = null;
    recoveryPhotoRequest.current?.abort();
    recoveryPhotoRequest.current = null;
    setCheckingRecoveryPhotos(false);
    setPhotoRecovery(null);
    setSelectedPhotos([]);
    setOverrides({});
    setSourceFailure(null);
    setFormValues(newFormValues(preferredChannelKey));
    setReferenceArticle('');
    setPublicationClips([]);
    setInterviewText('');
    setSelectedChannels([preferredChannelKey || 'press_release']);
    restoreBatchTracking({});
    setHasLegacyDraft(false);
    setResults({ channelContent: {}, pendingResults: {}, processedJobIds: [] });
    setTopicDrafts({});
    setActiveChannelKey(preferredChannelKey);
    setAdvancedPrompt('');
    setShowAdvancedEditor(false);
    setParticipantChips([]);
    setParticipantDraft('');
    setCollapsedWarnings({});
    setInputError('');
    setSourceOpen(false);
    setEditingOpening(false);
    // Discard local rows, removed items and native input history only after a successful clear.
    setDraftEpoch(previous => previous + 1);
    setDocumentView('editor');
    Toast.success('已清空本页缓存');
  }, [legacyStorageKey, storeDraft, preferredChannelKey, isGenerating, restoreBatchTracking, draftSnapshotRef, setResults, setSelectedPhotos]);

  const removePhoto = React.useCallback((photoId) => {
    setSelectedPhotos((prev) => (prev || []).filter((p) => String(p.id) !== String(photoId)));
  }, [setSelectedPhotos]);

  // Restore draft on mount so page switching won't reset inputs.
  React.useLayoutEffect(() => {
    try {
      if (!DRAFT_STORAGE_KEY) return;
      let { raw, draft } = readDraft(initialDraft);
      if (initialDraft) {
        try { storeDraft(draft); } catch { /* The storage hook preserves the unsaved version. */ }
      } else {
        if (raw === null && legacyStorageKey) {
          const legacy = JSON.parse(localStorage.getItem(legacyStorageKey));
          if (legacy && typeof legacy === 'object') draft = splitNewsDraft(legacy, preferredChannelKey);
          const legacyChat = localStorage.getItem(`${legacyStorageKey}:${preferredChannelKey}:chat`);
          const chatKey = `${DRAFT_STORAGE_KEY}:${preferredChannelKey}:chat`;
          if (legacyChat && localStorage.getItem(chatKey) === null) {
            try { localStorage.setItem(chatKey, legacyChat); } catch { /* The legacy chat is still stored at its old key. */ }
          }
        }
      }
      if (!draft) {
        setHasLegacyDraft(Boolean(localStorage.getItem('mamage.aiNewsWriter.draft.v1')));
        return;
      }
      if (!draft || typeof draft !== 'object') return;
      if (!draft.batchId && !Object.values(draft.channelContent || {}).some((content) => content?.markdownText)) {
        setHasLegacyDraft(Boolean(localStorage.getItem('mamage.aiNewsWriter.draft.v1')));
      }

      const channels = Array.isArray(draft.selectedChannels)
        ? draft.selectedChannels.filter(key => CHANNELS.some(channel => channel.key === key)) : [];
      const main = preferredChannelKey || channels[0] || 'press_release';
      setSelectedChannels([...new Set([main, ...channels])]);
      const settings = draft.channelSettings || {};
      setOverrides(Object.fromEntries(CHANNELS.filter(({ key }) => key !== main && settings[key]).map(({ key }) => [key, settings[key]])));
      if (draft.formValues && typeof draft.formValues === 'object') {
        // Old drafts filled in the album date as fact. Keep it as a suggestion until confirmed.
        const form = restoreNewsForm(withoutAlbumDefaults(draft.formValues, draft.sourceAlbumDefaults || {}));
        const values = settings[main] || (channels.length && channels[0] !== main ? {} : form);
        setFormValues(previous => ({ ...previous, ...form, ...resolveAssignment(main, values) }));
      }

      if (typeof draft.referenceArticle === 'string') setReferenceArticle(draft.referenceArticle);
      if (Array.isArray(draft.publicationClips)) setPublicationClips(draft.publicationClips.filter(clip =>
        ['material', 'style'].includes(clip?.kind) && typeof clip.text === 'string' && clip.text.trim() &&
        typeof clip.title === 'string' && typeof clip.platformName === 'string'));
      if (typeof draft.interviewText === 'string') setInterviewText(draft.interviewText);
      const topics = Object.fromEntries(Object.entries(draft.topicDrafts || {})
        .filter(([key, value]) => isSocialChannel(key) && typeof value === 'string' && value.trim()));
      setTopicDrafts(topics);
      if (typeof draft.advancedPrompt === 'string') setAdvancedPrompt(draft.advancedPrompt);

      const content = draft.channelContent && typeof draft.channelContent === 'object' ? draft.channelContent : {};
      setResults({ channelContent: content, pendingResults: draft.pendingResults || {},
        processedJobIds: Array.isArray(draft.processedJobIds) ? draft.processedJobIds : [] });
      const keys = Object.keys({ ...content, ...topics });
      if ((incoming || activityIntent) && preferredChannelKey) setActiveChannelKey(preferredChannelKey);
      else {
        const requested = requestedDraft?.key === DRAFT_STORAGE_KEY && requestedDraft.channel;
        const valid = requested && keys.includes(requested) && CHANNELS.some(ch => ch.key === requested);
        if (valid) setActiveChannelKey(requested);
        else {
          if (requested) Toast.info('这份同批稿件已变动，已打开本机保存的版本');
          if (keys.length) setActiveChannelKey(keys.includes(draft.activeChannelKey) ? draft.activeChannelKey : keys.includes(preferredChannelKey) ? preferredChannelKey : keys[0]);
        }
      }

      if (Array.isArray(draft.selectedPhotos)) {
        setSelectedPhotos(draft.selectedPhotos);
      }
      if (Array.isArray(draft.participantChips)) {
        setParticipantChips(draft.participantChips);
      }
      const revalidate = Boolean(draft.batchId && (draft.revalidateNewsSources || draft.formValues?.activitySources?.length ||
        draft.processedJobIds?.length || Object.keys(draft.pendingResults || {}).length ||
        Object.values(draft.channelJobs || {}).some(job => ['failed', 'succeeded'].includes(job?.status))));
      if (draft.sourceStatus === 'unavailable') {
        setSourceFailure({ message: draft.sourceMessage, sources: draft.formValues?.activitySources, sourceKind: draft.sourceKind });
      }
      setPhotoRecovery(draft.photoRecovery || null);
      const suspend = Boolean(draft.batchId && String(draft.photoRecovery?.blockedBatchId) === String(draft.batchId));
      const trackingDraft = suspend ? { ...draft, channelJobs: Object.fromEntries(Object.entries(draft.channelJobs || {})
        .map(([channel, job]) => [channel, { ...job, retryable: false }])) } : draft;
      restoreBatchTracking(trackingDraft, { revalidate, suspend });
    } catch {
      Toast.warning('本机草稿无法读取，原始记录已保留');
    } finally {
      setDraftReady(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Two visits can edit different tabs of the same stored batch. Remember the
  // original visit too, without writing the draft or tracking individual edits.
  const multipleTabs = resultChannels.length > 1;
  React.useLayoutEffect(() => {
    if (!standalone || !draftReady || !DRAFT_STORAGE_KEY || (!multipleTabs && !requestedDraft) ||
        requestedDraft?.channel === activeChannelKey) return;
    const nav = getNavigation();
    const current = nav.getSnapshot().entry.views?.studioDraft;
    if (current !== requestedDraft || (current && current.key !== DRAFT_STORAGE_KEY)) return;
    nav.setView('studioDraft', activeChannelKey ? { key: DRAFT_STORAGE_KEY, channel: activeChannelKey } : null);
  }, [standalone, draftReady, DRAFT_STORAGE_KEY, multipleTabs, requestedDraft, activeChannelKey]);

  // Publish the latest committed edit before another editor can mount.
  React.useLayoutEffect(() => {
    if (!draftReady) return undefined;
    if (skipNextAutoSaveRef.current) {
      skipNextAutoSaveRef.current = false;
      return undefined;
    }
    const payload = {
      formValues: {
        ...formValues,
        eventDate: formatNewsDate(formValues?.eventDate) || null
      },
      referenceArticle,
      ...(publicationClips.length && { publicationClips }),
      interviewText,
      selectedPhotos,
      ...(photoRecovery && { photoRecovery }),
      channelSettings: overrides,
      selectedChannels,
      channelContent,
      ...(Object.values(topicDrafts).some(Boolean) && { topicDrafts }),
      activeChannelKey,
      advancedPrompt,
      participantChips,
      batchId, batchStatus, channelJobs, generationStartedAt,
      processedJobIds, generationBase: generationBaseRef.current, pendingResults,
      savedAt: Date.now()
    };
    const restoreId = payload.channelContent?.wechat_article?.extra?.workspaceRestoreId;
    return publish(withoutActivityReviews(payload), Boolean(restoreId && restoreId === restoreIdRef.current));
  }, [
  formValues,
  referenceArticle,
  publicationClips,
  interviewText,
  selectedPhotos,
  photoRecovery,
  overrides,
  selectedChannels,
  channelContent,
  topicDrafts,
  activeChannelKey,
  advancedPrompt,
  participantChips,
  batchId, batchStatus, channelJobs, generationStartedAt, pendingResults, processedJobIds, draftReady, publish, generationBaseRef]
  );
  const retryRecoveryPhotos = async () => {
    if (!photoRecovery?.retry?.length || recoveryPhotoRequest.current || recoveryPhotoToken.current !== getToken()) return;
    const controller = new AbortController();
    recoveryPhotoRequest.current = controller;
    setCheckingRecoveryPhotos(true);
    try {
      const checked = await recheckDraftPhotos(photoRecovery.retry, controller.signal, scopeHeaders);
      if (controller.signal.aborted || recoveryPhotoRequest.current !== controller) return;
      setSelectedPhotos(previous => mergeNewsPhotos(previous, checked.photos));
      const moved = [...(photoRecovery.moved || []), ...checked.moved];
      const unavailable = [...(photoRecovery.unavailable || []), ...checked.unavailable];
      const recoveredBatch = photoRecovery.blockedBatchId;
      const held = moved.length || unavailable.length || photoRecovery.batchNeedsNewSelection;
      setPhotoRecovery(held ? { ...photoRecovery, moved, unavailable, retry: [] } : null);
      if (!held && recoveredBatch && String(recoveredBatch) === String(batchId)) reconnect();
    } catch (error) {
      if (!controller.signal.aborted && error.code !== 'AUTH_SESSION_CHANGED') Toast.warning('暂时无法核对配图，请重试');
    } finally {
      if (recoveryPhotoRequest.current === controller) {
        recoveryPhotoRequest.current = null;
        setCheckingRecoveryPhotos(false);
      }
    }
  };
  const participantCandidates = React.useMemo(() => {
    const names = [];
    (selectedPhotos || []).forEach((p) => {
      extractFaceNames(p).forEach((n) => {if (!names.includes(n)) names.push(n);});
    });
    return names.filter((name) => !participantChips.includes(name));
  }, [selectedPhotos, participantChips]);

  // 智能预填 3/3：活动亮点为空时给出的建议文案 —— 取标签命中频次最高的 3 张照片的
  // description 拼接（纯前端字符串拼装，不调用任何模型），供用户点「采纳」一键填入
  const highlightSuggestion = React.useMemo(() => {
    const photos = selectedPhotos || [];
    if (!photos.length) return '';
    const tagFreq = new Map();
    photos.forEach((p) => {
      (Array.isArray(p.tags) ? p.tags : []).forEach((t) => {
        const k = String(t || '').trim();
        if (k) tagFreq.set(k, (tagFreq.get(k) || 0) + 1);
      });
    });
    if (!tagFreq.size) return '';
    const scored = photos.
    map((p) => {
      const score = (Array.isArray(p.tags) ? p.tags : []).
      reduce((sum, t) => sum + (tagFreq.get(String(t || '').trim()) || 0), 0);
      return { p, score };
    }).
    filter((x) => x.score > 0).
    sort((a, b) => b.score - a.score);
    const descs = scored.slice(0, 3).map((x) => String(x.p.description || '').trim()).filter(Boolean);
    if (!descs.length) return '';
    return `现场亮点：${descs.join('；')}。`;

  }, [selectedPhotos]);


  const availableResult = !revalidating && !trackingError ? pendingResults[activeChannelKey] : null;
  const [comparison, setComparison] = React.useState(null);
  const comparisonOpen = Boolean(availableResult && comparison?.result === availableResult &&
    comparison.channel === activeChannelKey && comparison.headers === scopeHeaders && comparison.userId === currentUser?.id);
  const comparisonDraft = React.useMemo(() => comparisonOpen ? resultContent(availableResult) : null, [comparisonOpen, availableResult]);
  React.useEffect(() => {
    if (!comparisonOpen && comparison) setComparison(null);
  }, [comparison, comparisonOpen]);

  const decidePendingResult = React.useCallback((channelKey, adopt) => {
    setResults(previous => {
      const pending = previous.pendingResults[channelKey];
      if (!pending) return previous;
      const remaining = { ...previous.pendingResults };
      delete remaining[channelKey];
      const base = previous.channelContent[channelKey] || EMPTY_CHANNEL_CONTENT;
      return { ...previous, pendingResults: remaining, channelContent: adopt
        ? { ...previous.channelContent, [channelKey]: recordNewsEdit(base, resultContent(pending)) }
        : previous.channelContent };
    });
    if (adopt) {
      setSourceOpen(false);
      Toast.success('已采用生成结果');
    } else Toast.info('已保留你的修改，生成结果已丢弃');
  }, [setResults]);

  const previousProcessedJobs = React.useRef(processedJobIds);
  React.useEffect(() => {
    const previous = previousProcessedJobs.current;
    previousProcessedJobs.current = processedJobIds;
    if (processedJobIds.includes(activeContent.sourceJobId) && !previous.includes(activeContent.sourceJobId)) setSourceOpen(false);
  }, [activeContent.sourceJobId, processedJobIds]);
  const reportedParticipants = [...new Set([...toNameList(formValues.participants), ...participantChips])].join('、');
  const materialLength = String(formValues.sourceMaterial || '').length;
  const materialInput = newsMaterialReviewInput({ ...formValues, participants: reportedParticipants }, selectedPhotos, interviewText);
  const materialReady = canSubmitNewsMaterial(formValues.writingMode, materialInput);
  const activityPhotoIds = [...new Set([...(note?.photos || []), ...selectedPhotos].filter(photo => photo && !photo.uploadPlaceholder && getMediaKind(photo) === 'image')
    .map(getPhotoId).filter(Boolean))].slice(0, NEWS_PHOTO_LIMIT);
  const activityPhotoKey = activityPhotoIds.join(',');
  React.useLayoutEffect(() => {
    setResults(withoutActivityReviews);
  }, [formValues.sourceMaterial, activityPhotoKey, setResults]);

  function handleSubmissionError({ error, retry, sources }) {
    if (isActivitySourceUnavailable(error)) {
      setInputError('');
      setSourceOpen(true);
      setSourceFailure({ error, sources, sourceKind: error.details?.sourceKind });
      requestAnimationFrame(() => document.getElementById('news-sources-warning')?.focus());
      return;
    }
    const reason = String(error.message || error.details?.message || '').slice(0, 140);
    if (!retry && error.status === 409 && error.details?.code === 'PHOTO_CONTEXT_CHANGED') {
      setInputError(reason || '所选照片的相册归属已变化，请重新确认选图后再提交。');
      setSourceOpen(true);
      return;
    }
    if (!retry && error.status === 422) {
      setInputError(reason || '请补充活动要点，或选择有现场内容的照片');
      setSourceOpen(true);
      requestAnimationFrame(() => document.getElementById('news-source-material')?.focus());
      return;
    }
    const label = retry ? '重试失败' : '生成请求失败';
    const message = reason ? `${label}：${reason}` : label;
    if (!retry) setInputError(message);
    Toast.error(message);
  }

  const handleGenerate = (channels = selectedChannels) => {
    if (isGenerating || (revalidating && batchStatus !== 'unavailable')) return;
    // Source validation is scoped to one batch. Keep that batch until the
    // editor has reviewed each of its candidate versions.
    if (waitingChannel) {
      setActiveChannelKey(waitingChannel.key);
      requestAnimationFrame(() => pendingBar.current?.focus());
      return;
    }
    if (capabilities.refreshing || capabilities.message) return;
    if (!selectedChannels.length) {
      Toast.warning('请至少选择一个生成渠道');
      return;
    }
    if (!materialReady) {
      setInputError(formValues.writingMode === 'rewrite' ? '请先粘贴需要润色的稿件'
        : isWechat ? '请添加活动照片或补充活动信息' : '再补几句活动情况，或添加活动照片');
      setSourceOpen(true);
      requestAnimationFrame(() => document.getElementById('news-source-material')?.focus());
      return;
    }
    if (preferredChannelKey === 'wechat_article' && formValues.contentTemplate === 'custom' && !String(formValues.contentOutline || '').trim()) {
      setInputError('请填写内容结构，或选择其他结构');
      setSourceOpen(true);
      return;
    }
    const combinedReference = [referenceArticle, referenceFindings(Array.isArray(formValues.monitorReferences) ? formValues.monitorReferences : [])].filter(Boolean).join('\n\n');
    if (selectedPhotos.length > 30 || materialLength > MATERIAL_LIMIT || interviewText.length > MATERIAL_LIMIT || combinedReference.length > MATERIAL_LIMIT || advancedPrompt.length > 4000) {
      Toast.warning(`最多使用 30 张照片、每份 ${MATERIAL_LIMIT} 字材料与 4000 字写作要求，请精简后提交`);
      return;
    }
    setInputError('');
    const { targetWordsEdited: _localChoice, ...facts } = formValues;
    const settings = channelSettings(selectedChannels, formValues, overrides);
    const singleOverride = channels.length === 1 && channels[0] !== selectedChannels[0]
      ? resolveAssignment(channels[0], overrides[channels[0]]) : null;
    const payload = {
      form: { ...facts, eventDate: formatNewsDate(formValues.eventDate), participants: reportedParticipants,
        confirmedParticipantNames: participantChips },
      referenceArticle: combinedReference,
      interviewText: interviewText || '',
      channels,
      channelSettings: Object.fromEntries(channels.map(key => [key, settings[key]])),
      selectedPhotos: materialInput.selectedPhotos,
      writingRequirements: advancedPrompt
    };
    if (singleOverride) {
      const { noteMode, usage, tone, targetWords } = singleOverride;
      Object.assign(payload.form, { noteMode, usage, tone, targetWords });
    }
    const generationBase = Object.fromEntries(channels.map(key =>
      [key, protectEdition(key) ? { keepOriginal: true } : newsGenerationBase(channelContent[key])]));
    generate(payload, generationBase);
  };

  const copyMarkdown = async () => {
    try {
      await copyText(activeContent.markdownText);
      Toast.success('已复制为 Markdown');
    } catch (e) {
      Toast.error('复制失败');
    }
  };

  const { markdownText, generatedHtml, photos: articlePhotos } = activeContent;
  const editorPhotos = React.useMemo(() => articlePhotoSet(selectedPhotos, articlePhotos), [selectedPhotos, articlePhotos]);
  const previewBody = React.useMemo(() => documentView === 'preview' && !isSocial
    ? renderNewsPreviewBody(markdownText, generatedHtml, selectedPhotos, articlePhotos) : null,
  [documentView, isSocial, markdownText, generatedHtml, selectedPhotos, articlePhotos]);
  const finalPreviewHtml = React.useMemo(() => previewBody?.innerHTML || '', [previewBody]);
  const currentArticleHtml = () => finalPreviewHtml ||
    renderNewsPreviewHtml(markdownText, generatedHtml, selectedPhotos, articlePhotos);

  const copyHtml = async () => {
    try {
      await copyText(currentArticleHtml());
      Toast.success('已复制为 HTML');
    } catch {
      Toast.error('复制失败');
    }
  };

  const [isCheckingFacts, setIsCheckingFacts] = React.useState(false);
  const factCheckRequest = React.useRef(null);
  React.useLayoutEffect(() => {
    if (factCheckRequest.current?.signal.aborted) {
      factCheckRequest.current = null;
      setIsCheckingFacts(false);
    }
    return () => factCheckRequest.current?.abort();
  }, [formValues, selectedPhotos, participantChips, interviewText, scopeHeaders, currentUser?.id,
    activeContent.title, activeContent.markdownText, activeContent.extra?.deliveryPhotoIds,
    activeContent.extra?.hashtags, activeChannelKey]);
  const handleCheckFacts = async () => {
    if (factCheckRequest.current) return;
    const controller = new AbortController();
    factCheckRequest.current = controller;
    const channel = activeChannelKey;
    const delivery = note && socialDeliveryText(note);
    const title = delivery?.title ?? activeContent.title;
    const markdown = delivery?.body ?? activeContent.markdownText;
    setIsCheckingFacts(true);
    try {
      const factCheck = await checkNewsFacts({
        title, markdown, photoIds: activityPhotoIds,
        form: { ...formValues, eventDate: formatNewsDate(formValues.eventDate), interviewText },
        personNames: participantChips
      }, { headers: scopeHeaders, signal: controller.signal });
      if (controller.signal.aborted) return;
      updateChannelContent(channel, (base) => base.title === activeContent.title &&
        base.markdownText === activeContent.markdownText && base.extra?.hashtags === activeContent.extra?.hashtags
        ? { ...base, factCheck } : base, { record: false });
      setCollapsedWarnings(prev => ({ ...prev, [channel]: false }));
      if (!hasFactIssues({ factCheck }) && !factCheck.activity) Toast.info('本次规则检查未发现需提醒的内容');
    } catch (error) {
      if (!controller.signal.aborted) Toast.error(error.message || '核对失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted) {
        factCheckRequest.current = null;
        setIsCheckingFacts(false);
      }
    }
  };

  const [downloadingImages, downloadImages] = useNewsImageDownload(workspaceId);
  const handleSaveActiveImages = () => {
    const photoIdFor = indexArticlePhotoReferences([...selectedPhotos, ...(articlePhotos || [])]);
    return downloadImages(currentArticleHtml(), activeContent.title || '图片', photoIdFor);
  };

  const handleExportWord = async () => {
    try {
      const { exportNewsDocx } = await import(/* webpackChunkName: "news-word-export" */'./utils/newsWordExport');
      const photos = [...selectedPhotos, ...(activeContent.photos || [])];
      const body = withoutImageGroupMarkers(articleBodyMarkdown(activeContent.markdownText, activeContent.title));
      let missing = 0;
      await exportNewsDocx({
        onImageUnavailable: () => { missing++; },
        title: activeContent.title,
        subtitle: activeContent.subtitle,
        html: renderNewsPreviewHtml(body, activeContent.generatedHtml, selectedPhotos, activeContent.photos),
        photographerLine: newsPhotoSupplyLine(body, photos)
      });
      if (missing) Toast.warning(`已导出 Word，${missing} 张配图待补`);
      return !missing;
    } catch (e) {
      Toast.error(e && e.message ? e.message : '导出 Word 失败');
    }
  };

  const handleCopyXhsTitle = async () => {
    try {
      await copyText(activeContent.title || '');
      Toast.success('已复制标题');
    } catch (e) {
      Toast.error('复制失败');
    }
  };

  const handleCopyBodyWithHashtags = async () => {
    try {
      const body = note ? note.body : newsPlainText(activeContent.markdownText);
      if (!body) { Toast.info('暂无可复制的正文'); return; }
      await copyText(body);
      Toast.success(activeChannelKey === 'xiaohongshu' ? '已复制正文与话题' : '已复制正文');
    } catch (e) {
      Toast.error('复制失败');
    }
  };

  const visibleChars = React.useMemo(() => note ? [...note.body].length : countVisibleChars(markdownText), [note, markdownText]);
  const reviewNotes = Array.isArray(activeContent.extra?.reviewNotes) ?
  activeContent.extra.reviewNotes.filter((note) => typeof note === 'string' && note.trim()) : [];

  const showInsights = hasManuscript && (!activeContent.manual || reviewNotes.length > 0 || activeContent.references?.length > 0);

  const acceptPhotos = photos => {
    setSelectedPhotos(photos);
    if (sourceFailure?.sourceKind === 'gallery') setSourceFailure(null);
    setInputError('');
    setPhotoPickerOpen(false);
  };

  const { step: stepActiveEdit, checking: checkingHistory } = useNewsEditHistory({
    channel: activeChannelKey, content: activeContent, selectedPhotos, workspaceId, disabled: isGenerating,
    updateChannelContent, setEditSelection,
  });

  const station = useNewsStationDrop({
    workspaceId, selectedPhotos, disabled: isGenerating || photoPickerOpen,
    onAccept: photos => { acceptPhotos(photos); setSourceOpen(true); },
  });

  const acceptManuscript = (draft, mode, { fromIncoming = draft === incoming, keepTopicDraft = false } = {}) => {
    if (isGenerating || !draftReady) return false;
    const incomingPhotos = mergeNewsPhotos([], draft.photos || []);
    const replacing = mode === 'edit' && fromIncoming;
    const localTextOnly = !fromIncoming && draft.localText && !incomingPhotos.length;
    // “直接编辑” fills an empty draft. Only “替换本稿” replaces its reference photos too.
    const merged = replacing && hasManuscript ? incomingPhotos
      : incomingPhotos.length ? mergeNewsPhotos(selectedPhotos, incomingPhotos) : selectedPhotos;
    if (incomingPhotos.some(p => !merged.some(item => item.id === p.id))) {
      Toast.warning(`超过 ${NEWS_PHOTO_LIMIT} 张，请先减少当前选图`);
      return false;
    }
    // Persist the accepted revision before dismissing the import dialog. A late
    // storage failure must leave both the old editor and the import preview intact.
    const saveImport = patch => {
      if (!DRAFT_STORAGE_KEY || (!incoming && !draft.name)) return true;
      const snapshot = draftSnapshotRef.current || { selectedChannels, activeChannelKey, channelContent };
      const next = withoutActivityReviews({ ...snapshot, ...patch, selectedPhotos: merged, savedAt: Date.now() });
      try {
        if (storeDraft(next) === false) return false;
      } catch {
        return false;
      }
      draftSnapshotRef.current = next;
      skipNextAutoSaveRef.current = true;
      return true;
    };
    if (mode === 'material') {
      const source = materialText(draft);
      if (!source.trim()) { Toast.info('没有可以追加的文字'); return false; }
      const sourceMaterial = [formValues.sourceMaterial, source].filter(Boolean).join('\n\n');
      if (sourceMaterial.length > MATERIAL_LIMIT) {
        Toast.warning(`追加后超过 ${MATERIAL_LIMIT} 字，请先精简材料`);
        return false;
      }
      if (!saveImport({ formValues: { ...formValues, eventDate: formatNewsDate(formValues.eventDate) || null, sourceMaterial } })) return false;
      setFormValues(previous => ({ ...previous, sourceMaterial }));
      setSourceOpen(true);
      requestAnimationFrame(() => document.getElementById('news-source-material')?.focus());
    } else {
      const key = (replacing && preferredChannelKey) || activeChannelKey || preferredChannelKey || selectedChannels[0] || 'press_release';
      const social = isSocialChannel(key);
      const current = social && localTextOnly ? note : null;
      const restored = current && restoreSocialDeliveryText(current, key, draft.deliveryBody);
      const title = restored?.title ?? (draft.title || (!draft.plain ? articleTitle(draft.markdown) : '') || '');
      const pictures = replacing || incomingPhotos.length ? incomingPhotos : (social ? note?.photos || [] : selectedPhotos);
      const deliveryPhotoIds = current?.deliveryPhotoIds ?? (social && replacing ? pictures.map(getPhotoId) : undefined);
      const replaceOptions = replacing || incomingPhotos.length ? { replacingPhotos: selectedPhotos } : undefined;
      const hashtags = restored?.hashtags ?? manuscriptTopics(draft);
      // Editing imported text alone must not flatten a carousel into its source photos.
      const xhsPages = key === 'xiaohongshu' && !replaceOptions && activeContent.extra?.xhsPages;
      const initial = { ...emptyChannelContent(), manual: true, title, markdownText: draft.markdown,
        photos: pictures, extra: { ...(hashtags && { hashtags }), ...(deliveryPhotoIds && { deliveryPhotoIds }),
          ...(xhsPages && { xhsPages }) } };
      let imported = initial;
      if (restored) {
        // A re-import of our own delivery isn't a new manuscript. History
        // entries can share the original, even across a reload and undo.
        imported = current.hashtags === restored.hashtags ? activeContent
          : editSocialNote(activeContent, current, { hashtags: restored.hashtags });
      } else if (social) {
        const note = socialNote(initial, key, pictures);
        if (draft.plain) note.text = key === 'weibo' ? weiboTextWithTitle(draft.markdown, title) : draft.markdown;
        // Keep the text actually brought into this editor. Future changes to the
        // source article must not silently change a selection in an existing note.
        if (note.text?.trim() && (replacing || draft.name)) {
          initial.original = { label: draft.name, title, body: note.text };
        }
        imported = editSocialNote(initial, note, {});
      }
      const edited = recordNewsEdit(channelContent[key] || EMPTY_CHANNEL_CONTENT, imported, replaceOptions);
      const nextChannels = replacing ? retainSiblingPhotos(channelContent, key, selectedPhotos) : { ...channelContent };
      nextChannels[key] = edited;
      const remainingTopics = { ...topicDrafts };
      // “直接编辑” fills an empty post. Only “替换本稿” discards its pending topic.
      if (hasManuscript && !keepTopicDraft) delete remainingTopics[key];
      if (!saveImport({ activeChannelKey: key, channelContent: nextChannels, topicDrafts: remainingTopics })) return false;
      setTopicDrafts(remainingTopics);
      setEditingOpening(false);
      setResults(previous => ({ ...previous, channelContent: nextChannels }));
      setActiveChannelKey(key);
      setDocumentView('editor'); setEditHighlight(null); setEditSelection(null); setLocateRequest(null);
      setSourceOpen(false);
      requestAnimationFrame(() => {
        const editor = document.querySelector('.news-document-main [role="tabpanel"]');
        if (editor?.contains(document.activeElement)) return;
        editor?.scrollIntoView({ block: 'nearest' });
        if (!draft.markdown) editor?.querySelector('input,textarea,[contenteditable="true"]')?.focus({ preventScroll: true });
      });
    }
    if (replacing || incomingPhotos.length) acceptPhotos(merged);
    setInputError('');
    return true;
  };

  const sendToPlatform = onTransfer && ((destination, article) => {
    if (isGenerating || !draftReady || !draftSnapshotRef.current) return false;
    try {
      if (storeDraft(draftSnapshotRef.current) === false) {
        Toast.warning('其他页面更新了这份稿件，请先保留本页修改');
        return false;
      }
    } catch {
      Toast.error('未能保存源稿，请先备份或释放本机空间');
      return false;
    }
    if (destination.editor === 'video' || !DRAFT_STORAGE_KEY) return onTransfer(destination, article);
    return onTransfer(destination, { ...article, checkSource: manuscriptSourceCheck(savedRecord(), currentUser?.id, workspaceId) });
  });

  const openComposer = () => {
    const article = articleSnapshot;
    if (onOpenComposer) {onOpenComposer(article);return;}
    if (sendToPlatform) {
      const converted = normalizeManuscriptHandoff({ markdown: article.markdown, photos: activeContent.photos,
        selectedPhotos: article.photos, deliveryPhotoIds: [] });
      if (!converted.ok) { Toast.warning(converted.message); return; }
      sendToPlatform(CHANNELS.find(item => item.key === 'wechat_article'), {
        ...(publicationClips.length && { publicationClips, referenceArticle }),
        ...article, markdown: converted.markdown, photos: converted.photos, name: '公众号', asDocument: true });
      return;
    }
    try {
      const key = wechatImportKey(currentUser?.id, workspaceId);
      if (!key) throw new Error('请先登录');
      localStorage.setItem(key, JSON.stringify(article));
      navigate('/function/wechat-composer');
    } catch (error) {Toast.error('暂时无法打开排版，请稍后重试');}
  };

  const draftPhotos = note?.photos.filter(photo => !selectedPhotos.some(source => String(source.id) === String(photo.id))) || [];
  const photoAttachments = <div className="news-photo-attachment">
    <div className="news-attachment-heading">
      <span>{isBrief ? '工作配图' : isSocial ? '参考图片' : '活动照片'} <span className="news-attachment-count">{selectedPhotos.length} 张</span></span>
      {selectedPhotos.length ? <Button size="small" theme="borderless" icon={<IconPlus />} onClick={() => setPhotoPickerOpen(true)}>调整照片</Button> : null}
    </div>
    {draftPhotos.length > 0 && selectedPhotos.length + draftPhotos.length <= NEWS_PHOTO_LIMIT &&
      <Button size="small" disabled={isGenerating || station.checking} onClick={() => acceptPhotos(mergeNewsPhotos(selectedPhotos, draftPhotos))}>
        取用本稿 {draftPhotos.length} 张配图
      </Button>}
    {selectedPhotos.length ? <div className="news-photo-strip">
      {selectedPhotos.map((photo, index) => <figure key={photo.id} title={photo.description || `配图 ${index + 1}`}>
        <img src={photo.thumbUrl || photo.url} alt={photo.description || `配图 ${index + 1}`} loading="lazy" decoding="async" />
        <button type="button" onClick={() => removePhoto(photo.id)} aria-label={`移除配图 ${index + 1}`} title="移除配图"><IconClose /></button>
      </figure>)}
    </div> : <button type="button" className="news-photo-empty" onClick={() => setPhotoPickerOpen(true)}>
      <IconPlus /><span>{isBrief ? '添加工作配图' : isSocial ? '添加参考图片' : '添加活动照片'}</span>
    </button>}
    {!isWechat && highlightSuggestion ? <details className="news-photo-clues">
      <summary>查看照片分析 <span>待确认</span></summary>
      <p>{highlightSuggestion}</p>
      <Button size="small" onClick={() => setFormValues((previous) => ({ ...previous,
        sourceMaterial: [previous.sourceMaterial, `已确认的画面描述：${highlightSuggestion}`].filter(Boolean).join('\n\n') }))}>确认采用画面描述</Button>
    </details> : null}
  </div>;
  // Body edits should not rewrite the template select's hidden form field.
  const templatePicker = React.useMemo(() => isWechat && (
    <WechatContentTemplatePicker key={`${currentUser?.id || 'none'}:${workspaceId || 'legacy'}`}
      form={formValues} workspaceId={workspaceId}
      onChange={patch => {
        setFormValues(previous => ({ ...previous, ...patch }));
        setInputError('');
      }} />
  ), [isWechat, currentUser?.id, workspaceId, formValues]);
  const materialCount = <div className="news-field-count" data-over-limit={materialLength > MATERIAL_LIMIT}>
    {materialLength} 字{materialLength > 18000 ? ` / ${MATERIAL_LIMIT}` : ''}
  </div>;
  const canUseActivities = workspaceId !== undefined && Array.isArray(currentUser?.permissions)
    && currentUser.permissions.includes('ai.generate');
  // An existing edition, including one previously generated, remains available
  // for comparison when adapting a published source to a second platform.
  const protectEdition = key => keepNewsEdition(channelContent[key], { standalone, published: publicationClips.length > 0 });
  const changeClip = (source, kind) => {
    if (!draftReady || isGenerating || revalidating || !canUseActivities) return '当前稿件暂时无法修改，请稍后再试';
    const draft = { publicationClips, referenceArticle, sourceMaterial: formValues.sourceMaterial,
      activitySources: formValues.activitySources };
    const next = kind ? addPublicationClip(draft, source, kind) : dropPublicationClip(draft, source);
    if (kind === 'style') {
      const collected = referenceFindings(Array.isArray(formValues.monitorReferences) ? formValues.monitorReferences : []);
      if ([next.referenceArticle, collected].filter(Boolean).join('\n\n').length > MATERIAL_LIMIT) {
        return '所选范文和已有写法参考超过 20000 字，请减少选段';
      }
    }
    const form = next.sourceMaterial === draft.sourceMaterial ? formValues : editSourceMaterial(formValues, next.sourceMaterial);
    // Clearing the draft deliberately leaves no saved snapshot until the next edit.
    const snapshot = draftSnapshotRef.current || { selectedChannels, activeChannelKey, channelContent, selectedPhotos };
    const updated = withoutActivityReviews({ ...snapshot, formValues: { ...snapshot.formValues, ...form,
      eventDate: formatNewsDate(form.eventDate) || null }, referenceArticle: next.referenceArticle,
      publicationClips: next.publicationClips, savedAt: Date.now() });
    try {
      if (storeDraft(updated) === false) return '稿件已在其他页面更新，请核对后重试';
    } catch { return '本机未能保存，当前稿件未改动，请检查存储空间'; }
    draftSnapshotRef.current = updated;
    skipNextAutoSaveRef.current = true;
    setPublicationClips(next.publicationClips);
    setFormValues(form);
    setReferenceArticle(next.referenceArticle);
    setInputError('');
    if (kind) {
      setSourceOpen(true);
      if (isMobile) requestAnimationFrame(() => {
        document.querySelector('.news-writer .news-published-clips details:last-child')?.scrollIntoView({ block: 'nearest' });
      });
      Toast.success(kind === 'style' ? '已加入文风范文，请用本次活动的材料写稿' : '已加入写作材料');
    } else if (next.kept) Toast.info('已移除出处，手工改过或重复的文字已保留');
  };
  const appendActivity = (suffix, sources, photos = []) => {
    if (!draftReady || isGenerating || !canUseActivities) return false;
    const next = appendActivityMaterial(formValues, suffix, sources, publicationClips);
    if (!next) return '材料中已有这篇报道的其他版本，请先移除旧引用及摘录';
    if (next.sourceMaterial.length > MATERIAL_LIMIT) return false;
    const attached = new Set(selectedPhotos.map(getPhotoId).filter(Boolean));
    const additions = mergeNewsPhotos([], photos).filter(photo => !attached.has(getPhotoId(photo)));
    if (additions.length && selectedPhotos.length + additions.length > NEWS_PHOTO_LIMIT) return false;
    if (additions.length) setSelectedPhotos([...selectedPhotos, ...additions]);
    setFormValues(next);
    setRetainedActivityMaterial(false);
    setInputError('');
    setSourceOpen(true);
    requestAnimationFrame(() => {
      const field = document.getElementById('news-source-material');
      if (!field) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      field.scrollTop = field.scrollHeight;
    });
    Toast.success(additions.length ? `已追加材料和 ${additions.length} 张照片` : next.sourceMaterial === formValues.sourceMaterial ? '这段摘录已在写作材料中' : '已追加到写作材料');
  };
  const opening = standalone && draftReady && preferredChannelKey === activeChannelKey &&
    !hasOtherResult && !availableResult && (!hasManuscript || (editingOpening && activeContent.manual));
  const openDocument = opening ? isSocial : hasManuscript || (isSocial && hasOtherResult);
  const compactSources = opening && isSocial;
  const hasMaterials = Boolean(selectedPhotos.length || formValues.sourceMaterial || formValues.eventName || interviewText);
  const materialsShown = compactSources
    ? (sourceOpen ?? (hasMaterials || (!isMobile && !capabilities.generationDisabled)))
    : !hasManuscript || opening || !!sourceOpen;
  const preserveDraft = selectedChannels.some(protectEdition);
  const cannotGenerate = isGenerating || (revalidating && batchStatus !== 'unavailable') ||
    station.checking || capabilities.refreshing || !!capabilities.message || !selectedChannels.length;
  const preferWriting = opening && (!materialReady || preserveDraft || cannotGenerate);
  const hasPublishedMaterial = publicationClips.some(clip => clip.kind === 'material');
  const showPublicationStart = opening && !isSocial && !hasManuscript && hasPublishedMaterial &&
    Boolean(formValues.sourceMaterial?.trim());
  const TitleIcon = ({ press_release: Newspaper, report_brief: Table2, weibo: MessageCircle, xiaohongshu: Images })[activeChannelKey] || IconSparkleAI;
  const changeOpening = (patch, group) => {
    setEditingOpening(true);
    updateChannelContent(activeChannelKey, { ...patch, manual: true }, { group: group && 'start:' + group });
  };
  const finishOpening = () => {
    focusBody.current = !isBrief;
    if (!hasManuscript) changeOpening({});
    setEditingOpening(false);
    setSourceOpen(publicationClips.length > 0 && !isMobile);
    setDocumentView('editor');
  };
  const writeFromMaterial = () => {
    const text = formValues.sourceMaterial || '';
    const copy = activeChannelKey !== 'weibo' && publicationManuscript(text, publicationClips);
    const body = copy ? copy.body : text;
    const markdown = isSocial ? body : copy ? plainTextToManuscriptMarkdown(body)
      : formatPublicationExcerpts(body, publicationClips, plainTextToManuscriptMarkdown);
    return acceptManuscript({ markdown, plain: isSocial, title: copy?.title }, 'edit',
      { keepTopicDraft: Boolean(text.trim()) });
  };
  const intake = <ImportManuscript userId={currentUser?.id} workspaceId={workspaceId} selectedPhotos={selectedPhotos}
      busy={isGenerating || !draftReady} hasDraft={hasManuscript} material={formValues.sourceMaterial || ''}
      hasPublishedMaterial={hasPublishedMaterial}
      localTarget={canUseActivities && onTransfer && activeChannelKey && !revalidating && {
        userId: currentUser.id, channel: activeChannelKey, limit: MATERIAL_LIMIT,
        body: note?.text ?? activeContent.markdownText ?? '',
        onApply: (text, destination) => {
          const snapshot = draftSnapshotRef.current || { selectedChannels, activeChannelKey, channelContent,
            selectedPhotos, pendingResults, formValues };
          const base = hasManuscript ? activeContent : { ...activeContent, manual: true };
          const needsPhotoOrder = note && (!base.extra?.plainBody || !Array.isArray(base.extra.deliveryPhotoIds));
          const edited = destination === 'body' && recordNewsEdit(base,
            needsPhotoOrder ? editSocialNote(base, note, { text })
              : { ...base, markdownText: text, generatedHtml: '', factCheck: null });
          const next = withoutActivityReviews({ ...snapshot, savedAt: Date.now(), ...(edited
            ? { channelContent: { ...channelContent, [activeChannelKey]: edited } }
            : { formValues: { ...snapshot.formValues, sourceMaterial: text } }) });
          try { if (storeDraft(next) === false) return false; } catch { return false; }
          draftSnapshotRef.current = next;
          skipNextAutoSaveRef.current = true;
          setInputError('');
          if (!edited) {
            setFormValues(previous => ({ ...previous, sourceMaterial: text }));
            setSourceOpen(true);
            requestAnimationFrame(() => document.getElementById('news-source-material')?.focus());
            return;
          }
          setEditingOpening(false);
          updateChannelContent(activeChannelKey, () => edited, { restore: true });
          setDocumentView('editor'); setEditHighlight(null); setEditSelection(null); setLocateRequest(null);
          setSourceOpen(false);
        },
      }}
      saveError={saveError} onUse={acceptManuscript}
      onWrite={showPublicationStart || (opening && !formValues.sourceMaterial?.trim()) ? null : writeFromMaterial}
      incoming={incoming} onDismiss={onDismiss} />;
  const shortSupplement = isWechat && formValues.writingMode !== 'rewrite';

  const documentPane = <div key={draftEpoch} className="news-result-pane" onKeyDown={(event) => {
    // Events from a React portal still bubble here. Let dialogs own their undo.
    if (!event.currentTarget.contains(event.target)) return;
    if ((opening && !isSocial) || event.defaultPrevented || !(event.ctrlKey || event.metaKey)) return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    if (event.target.closest('.news-context-chat')) return;
    // Only manuscript fields share article history. Keep native undo for pending topics, searches and other UI text.
    if (event.target.matches('input, textarea') &&
        !event.target.matches('.news-note-title, .news-note-body textarea, .news-edit-title-field textarea, .news-source-editor textarea')) return;
    event.preventDefault();
    if (!isGenerating) stepActiveEdit(key === 'y' || event.shiftKey ? 'redo' : 'undo');
  }}>
    <section className="news-result-surface" aria-label="稿件">
      {hasOtherResult && <div className="news-draft-tabs" role="group" aria-label="稿件渠道">
        <span>同批稿件{preferredChannel ? ' · 保存在「' + preferredChannel.label + '」' : ''}</span>
        {resultChannels.map(ch => <Button key={ch.key} size="small" type={ch.key === activeChannelKey ? 'primary' : 'tertiary'}
          aria-pressed={ch.key === activeChannelKey} onClick={() => setActiveChannelKey(ch.key)}>
          {ch.name}
          {pendingResults[ch.key] && <small>待采用</small>}
          {hasFactIssues(channelContent[ch.key]) && <span className="has-issue" title="存在待核对信息" />}
        </Button>)}
      </div>}
      {availableResult ? <div className="news-pending-result" role="status" ref={pendingBar} tabIndex={-1}>
        <span>{availableResult.keepOriginal ? '已保留手稿。可对照生成稿后再决定是否替换。' : 'AI 生成结果待采用：你在生成期间修改过草稿，结果未自动覆盖。'}</span>
        <Button size="small" onClick={() => setComparison({
          result: availableResult, channel: activeChannelKey, headers: scopeHeaders, userId: currentUser?.id,
        })}>查看生成稿</Button>
        <Button size="small" type="primary" onClick={() => decidePendingResult(activeChannelKey, true)}>采用生成结果</Button>
        <Button size="small" theme="borderless" onClick={() => decidePendingResult(activeChannelKey, false)}>保留我的修改</Button>
      </div> : null}
      {opening && !isSocial && <NewsOpening brief={preferredChannelKey === 'report_brief'} primary={preferWriting}
        content={activeContent} onEdit={changeOpening} onContinue={finishOpening} hasSource={!!formValues.sourceMaterial?.trim()}
        onUsePublication={showPublicationStart ? writeFromMaterial : undefined} materialLength={materialLength}
        disabled={isGenerating || !draftReady} />}
      {openDocument && <NewsDocumentToolbar content={activeContent} note={note} photos={editorPhotos} userId={currentUser?.id}
        onPendingTopic={isSocial && pendingTopic.trim() ? () => {
          setDocumentView('editor');
          requestAnimationFrame(() => topicField.current?.focus());
        } : null}
        channel={activeChannelKey} home={preferredChannelKey} workspaceId={workspaceId} view={documentView}
        onView={setDocumentView} chars={visibleChars} busy={isGenerating || checkingHistory} onStep={stepActiveEdit}
        showCaptionControl={!!(inlineDocImages || selectedPhotos.length || activeContent.photos?.length)}
        onClearCaptions={captionlessMarkdown !== activeContent.markdownText ? clearImageCaptions : null}
        onCopyTitle={handleCopyXhsTitle} onCopyBody={handleCopyBodyWithHashtags}
        imageArchive={downloadingImages} onTransfer={sendToPlatform} onWord={handleExportWord} onCompose={openComposer}
        checking={isCheckingFacts} onCheck={showInsights ? null : handleCheckFacts} />}

      <div className={`news-document-layout${showInsights ? ' has-insights' : ''}${selectedReference ? ' has-reference' : ''}`}>
      <div className="news-document-main">
      {openDocument || hasOtherResult ?
          <>
          {activeContent.markdownText && !capabilities.refreshing && !capabilities.generationDisabled && !isSocial ? <NewsDraftChat
              key={`${DRAFT_STORAGE_KEY}:${activeChannelKey}:chat`} article={articleSnapshot} disabled={isGenerating} selection={editSelection}
              onHighlightChange={setEditHighlight}
              storageKey={DRAFT_STORAGE_KEY ? `${DRAFT_STORAGE_KEY}:${activeChannelKey}:chat` : null} headers={scopeHeaders}
              onApply={(proposal) => updateChannelContent(activeChannelKey, (base) => {
                if (base.markdownText !== proposal.base.markdown || (base.title || '') !== proposal.base.title) return base;
                return { ...base, title: proposal.title, markdownText: proposal.markdown, generatedHtml: '', factCheck: null };
              })} /> : null}
          {openDocument ? <>
          <NewsFactReview onLocate={issue => { setDocumentView('editor'); setLocateRequest({ issue }); }}
            check={activeContent.factCheck} collapsed={collapsedWarnings[activeChannelKey]}
            onCollapse={value => setCollapsedWarnings(prev => ({ ...prev, [activeChannelKey]: value }))} />

            {isSocial ? <NewsSocialEditor key={activeChannelKey} materialPhotos={selectedPhotos} userId={currentUser?.id}
              topicField={topicField} topic={pendingTopic}
              setTopic={value => setTopicDrafts(previous => ({ ...previous, [activeChannelKey]: value }))}
              assignment={resolveAssignment(activeChannelKey, activeChannelKey === selectedChannels[0] ? formValues : overrides[activeChannelKey])}
              original={activeContent.original} material={formValues.sourceMaterial} platform={activeChannelKey} view={documentView}
              workspaceId={workspaceId} note={note} locateRequest={locateRequest}
              getDraftSnapshot={() => draftSnapshotRef.current ?? (draftReady && { channelContent, pendingResults })}
              onChange={(changes, group) => {
                if (opening) setEditingOpening(true);
                updateChannelContent(activeChannelKey, base => editSocialNote(base, note, changes), {
                  initialContent: EMPTY_SOCIAL_POST,
                  group: group && `${activeChannelKey}:${group}`,
                });
              }} />
              : documentView === 'editor' ? <div className="news-markdown-editor" role="tabpanel" aria-label="编辑稿件">
                <NewsArticleEditor platform={activeChannelKey} key={activeChannelKey} focusBody={focusBody} materialPhotos={selectedPhotos} locateRequest={locateRequest} markdown={activeContent.markdownText} onChange={setActiveMarkdownText} photos={editorPhotos} workspaceId={workspaceId}
                onUndo={() => {if (!isGenerating) stepActiveEdit('undo');}} onRedo={() => {if (!isGenerating) stepActiveEdit('redo');}}
                onSelectionChange={setEditSelection} highlight={editHighlight}
                onPhotosAdded={photos => {
                  updateChannelContent(activeChannelKey, content => retainArticlePhotos(content, photos), { restore: true });
                  setSelectedPhotos(previous => {
                    const map = new Map(previous.map(photo => [String(photo.id), photo]));
                    photos.forEach(photo => map.set(String(photo.id), photo));
                    return [...map.values()].slice(0, NEWS_PHOTO_LIMIT);
                  });
                }}
                title={activeContent.title} onChangeTitle={(value) => updateChannelContent(activeChannelKey, { title: value, factCheck: null }, { group: `title:${activeChannelKey}` })} />
                <NewsSourceEditor>
                <TextArea aria-label="稿件正文" value={activeContent.markdownText} onChange={(value) => setActiveMarkdownText(value, { group: `source:${activeChannelKey}` })} rows={isMobile ? 8 : 12} />
                <div className="news-editor-footer">
                  <span>Markdown</span>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: isMobile ? 'flex-end' : 'flex-start' }}>
                    <Button size="small" theme="borderless" onClick={copyMarkdown}>复制 Markdown</Button>
                    <Button size="small" theme="borderless" onClick={copyHtml}>复制 HTML</Button>
                  </div>
                </div>
                </NewsSourceEditor>
              </div> : <div className="news-paper-stage" role="tabpanel" aria-label="稿件预览">
                <article className="news-article-preview" ref={previewContentRef}>
                  {activeContent.title && !manuscriptHeading ? <h1>{activeContent.title}</h1> : null}
                  {finalPreviewHtml ?
                  <PreviewBody value={previewBody} render={cloneArticlePreview} /> :

                  <div style={{ color: '#999' }}>暂无内容</div>
                  }
                </article>
                <div className="news-paper-footer"><span>{visibleChars} 字</span>
                  {activeChannelKey === 'wechat_article' && (downloadingImages
                    ? <CancelArchive task={downloadingImages} />
                    : <Button size="small" theme="borderless" icon={<IconDownload />} onClick={handleSaveActiveImages}>图片包</Button>)}
                  <NewsPreviewDownload articleRef={previewContentRef} headers={scopeHeaders} title={activeContent.title}
                    html={finalPreviewHtml} disabled={!finalPreviewHtml} />
                </div>
              </div>}
          </> : null}
        </> : null}
      </div>
      {showInsights ? <NewsInsights notes={reviewNotes} references={Array.isArray(activeContent.references) ? activeContent.references : null}
        supplementLabel={preferredChannelKey === 'wechat_article' ? '补充详细信息' : '补充现场情况'}
        referenceStatus={activeContent.referenceStatus}
        isGenerating={isGenerating} isCheckingFacts={isCheckingFacts} onCheckFacts={handleCheckFacts}
        selectedId={selectedReference?.id} onReference={setSelectedReference} onSupplement={() => {
          setSourceOpen(true);
          requestAnimationFrame(() => {
            const input = document.getElementById('news-source-material');
            input?.scrollIntoView({ block: 'center', behavior: 'smooth' });input?.focus({ preventScroll: true });
          });
        }} /> : null}
      {hasManuscript && selectedReference ? <NewsReferencePanel reference={selectedReference} workspaceId={workspaceId}
        onClose={() => setSelectedReference(null)} /> : null}
      </div>

    </section>
  </div>;

  return (
    <Layout className={`news-writer${selectedReference ? ' has-reference' : ''}`} data-platform={preferredChannelKey || undefined}
      data-stage={opening ? 'opening' : hasManuscript || hasOtherResult ? 'document' : 'materials'}>
      <Header className="news-page-header">
        <div className="news-page-heading">
          <h2><TitleIcon aria-hidden />{isWechat ? '公众号内容稿' : currentChannel?.name || preferredChannel?.name || 'AI 写稿'}</h2>
          {standalone && !saveError && (persisted !== null || !isMobile) && <span className="studio-save-state">
            {persisted === null ? '自动保存到本机' : persisted ? '已存到本机' : '正在保存…'}</span>}
          <div className="news-page-actions">{headerActions}{standalone && intake}
          {canUseActivities && <PublishedReference key={activeChannelKey} userId={currentUser.id} receive={standalone}
            workspaceId={workspaceId} disabled={!draftReady || isGenerating || revalidating}
            current={hasManuscript && (activeContent.markdownText?.trim() || note?.xhsPages?.some(page => page.title || page.body))
              ? { channel: activeChannelKey, content: activeContent, note } : null}
            onMaterial={source => changeClip(source, 'material')} onStyle={source => changeClip(source, 'style')}
            onBrowseReports={initialQuery => setActivityLookup({ initialQuery, startWithReports: true })} />}
          {standalone && onTransfer && <NewsRelatedDrafts userId={currentUser?.id} workspaceId={workspaceId}
            channel={preferredChannelKey} disabled={!draftReady || isSubmitting} iconOnly={isMobile}
            onOpen={(sourceKey, channel) => {
              const destination = CHANNELS.find(ch => ch.key === sourceKey && ch.editor === 'writer');
              if (!destination) return false;
              const key = newsDraftKey(currentUser?.id, workspaceId, sourceKey);
              return navigate(destination.path, { initialViews: { studioDraft: { key, channel } } });
            }} />}
          <Button theme="borderless" size="small" icon={<IconTrash />} title="清空草稿" aria-label="清空草稿" onClick={() => Modal.confirm({
              title: resultChannels.length > 1 ? '清空这组稿件？' : '清空当前草稿？',
              content: `将清空本机保存的写作材料${resultChannels.length ? '及' + resultChannels.map(ch => '「' + ch.name + '」').join('、') + '稿件' : ''}${waitingChannel ? '，包括待采用的生成稿' : ''}。后台任务仍保留。`,
              okText: '清空草稿', onOk: clearAllDraft
            })} disabled={isGenerating} />
          </div>
        </div>
        {isGenerating && <NewsGenerationStatus startedAt={generationStartedAt} jobs={channelJobs}
        submitting={isSubmitting} receiving={progress.receiving} error={trackingError}
        onReconnect={reconnect} />}
        {!isGenerating && trackingError && <div className="news-reconnect" role="alert">
          <span>{trackingError}</span><Button size="small" onClick={reconnect}>重新连接</Button>
          {waitingChannel && batchStatus === 'unavailable' && <Button size="small" theme="borderless"
            onClick={() => Modal.confirm({
              title: '放弃无法读取的待选稿？',
              content: '将放弃' + resultChannels.filter(ch => pendingResults[ch.key]).map(ch => '「' + ch.name + '」').join('、')
                + '的待选版本。你正在编辑的稿件和写作材料都会保留。',
              okText: '确认放弃', cancelText: '取消',
              onOk: () => {
                setResults(previous => ({ ...previous, pendingResults: {}, processedJobIds: [] }));
                restoreBatchTracking({});
              },
            })}>放弃待选稿</Button>}
        </div>}
        {hasManuscript && !materialsShown && sourceFailure && <div className="news-reconnect" role="alert">
          <span>部分材料已不可用，已保留原稿。</span>
          <Button size="small" onClick={() => setSourceOpen(true)}>检查材料</Button>
        </div>}
        {hasManuscript && !materialsShown && !isGenerating ? Object.entries(channelJobs).filter(([, job]) => job.status === 'failed' && !(sourceFailure && job.errorCode === 'ACTIVITY_SOURCE_UNAVAILABLE')).map(([key, job]) =>
        <div className="news-reconnect" role="alert" key={key}>
            <span>{CHANNELS.find((channel) => channel.key === key)?.name}生成失败，原稿已保留{job.error ? `：${String(job.error).slice(0, 140)}` : ''}</span>
            {canRetryNewsJob(job) && <Button size="small" disabled={revalidating} onClick={() => handleRetryChannel(key)}>重试</Button>}
          </div>) : null}
        {photoRecovery && (photoRecovery.moved?.length || photoRecovery.unavailable?.length || photoRecovery.retry?.length ||
          (photoRecovery.batchNeedsNewSelection && String(photoRecovery.blockedBatchId) === String(batchId))) ? (
          <div className="news-reconnect" role="alert" aria-label="恢复配图核对">
            {photoRecovery.moved?.length ? <details>
              <summary>{photoRecovery.moved.length} 张配图已迁册，请核对后重新选择。</summary>
              <ul>{photoRecovery.moved.map(photo => <li key={photo.id}>
                原片 #{photo.id} {photo.projectId ? `现属相册 #${photo.projectId}` : '当前无所属相册'}
              </li>)}</ul>
            </details> : null}
            {photoRecovery.unavailable?.length ? <span>{photoRecovery.unavailable.length} 张配图当前不可用。正文已保留。</span> : null}
            {photoRecovery.batchNeedsNewSelection && String(photoRecovery.blockedBatchId) === String(batchId) ?
              <span>原生成结果暂不恢复，核对配图后可发起新的生成。</span> : null}
            {photoRecovery.retry?.length ? <><span>暂时无法核对原配图。正文已保留。</span>
              <Button size="small" disabled={checkingRecoveryPhotos || isGenerating} onClick={retryRecoveryPhotos}>重试核对配图</Button></> : null}
            <Button size="small" disabled={checkingRecoveryPhotos || isGenerating} onClick={() => {
              recoveryPhotoPicker.current = true;
              setPhotoPickerOpen(true);
            }}>核对并重新选择配图</Button>
          </div>
        ) : null}
        {saveError && !onDraftSaved && <div className="news-reconnect" role="alert">
          <span>{saveError === 'conflict' ? '本机已有其他版本，未覆盖。本页修改还未保存。' : '本机保存失败，请先备份稿件。'}</span>
          <Button size="small" onClick={() => {
            downloadBlob(new Blob([JSON.stringify(draftSnapshotRef.current)], { type: 'application/json' }), '稿件副本.json');
          }}>下载草稿副本</Button>
          {saveError === 'storage' && <Button size="small" onClick={flush}>重试保存</Button>}
        </div>}
        {hasLegacyDraft && !isGenerating ? <div className="news-legacy-draft">
          <span>发现本机旧版草稿</span>
          <Button size="small" onClick={() => Modal.confirm({ title: '导入旧版草稿？',
            content: '旧版缓存未区分账号，请确认这是你的稿件。导入会覆盖本页输入，原始旧版缓存仍会保留。',
            okText: '确认导入', onOk: () => {
              try {
                const legacy = JSON.parse(localStorage.getItem('mamage.aiNewsWriter.draft.v1'));
                if (storeDraft(importLegacyNewsDraft(legacy)) === false) return;
                draftSnapshotRef.current = null;
                window.location.reload();
              } catch (error) {Toast.error(error.message || '导入失败');}
            } })}>导入旧稿</Button>
          <Button size="small" theme="borderless" onClick={() => setHasLegacyDraft(false)}>暂不导入</Button>
        </div> : null}
      </Header>

      <Content>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {photoPickerOpen ? <NewsPhotoPicker workspaceId={workspaceId} photos={selectedPhotos} onConfirm={photos => {
            if (recoveryPhotoPicker.current) {
              recoveryPhotoPicker.current = false;
              setPhotoRecovery(previous => previous?.blockedBatchId ? {
                blockedBatchId: previous.blockedBatchId, batchNeedsNewSelection: true,
              } : null);
            }
            acceptPhotos(photos);
          }} onClose={() => { recoveryPhotoPicker.current = false; setPhotoPickerOpen(false); }} /> : null}
          {canUseActivities && draftReady && activityLookup && !isGenerating &&
            <ActivityLookup intent={activityLookup.intent}
              initialQuery={activityLookup.initialQuery} startWithReports={activityLookup.startWithReports}
              photoIds={activityPhotoIds} headers={scopeHeaders}
              attachedPhotoIds={new Set(selectedPhotos.map(getPhotoId).filter(Boolean))}
              attachedPhotoCount={selectedPhotos.length} draftMaterial={formValues.sourceMaterial || ''}
              materialLength={materialLength} materialLimit={MATERIAL_LIMIT}
              onAppend={appendActivity} onClose={() => setActivityLookup(null)} />}
          <div className="news-workspace" data-source-open={materialsShown}>
            {opening && documentPane}
            <div key="source" className="news-source-pane" {...station.dropProps}
              data-reference-summary={Boolean(!opening && hasManuscript && publicationClips.length &&
                !selectedPhotos.length && !inlineDocImages && !formValues.eventName && !materialsShown && !station.checking) || undefined}>
              {publicationClips.length > 0 && <PublicationClips items={publicationClips} disabled={isGenerating || revalidating}
                material={formValues.sourceMaterial || ''} styleText={referenceArticle}
                onRemove={clip => changeClip(clip)} />}
              {station.checking && <p className="news-ai-status" role="status">正在核对中转站照片…</p>}
              {compactSources ? <div className="news-source-summary news-social-sources">
                <strong>写作素材{selectedPhotos.length ? ` · ${selectedPhotos.length} 张参考图` : ''}</strong>
                {!materialsShown && capabilities.generationDisabled &&
                  <span className="news-source-offline">自动写稿暂不可用</span>}
                <Button theme="borderless" size="small" aria-expanded={materialsShown}
                  onClick={() => setSourceOpen(!materialsShown)}>{materialsShown ? '收起材料' : '展开素材与生成'}</Button>
              </div> : hasManuscript && !opening ? <div className="news-source-summary">
                <div>{!publicationClips.length && <strong>写作材料</strong>}<span>{[
                    (!publicationClips.length || selectedPhotos.length > 0) && `已选素材 ${selectedPhotos.length} 张`,
                    !isSocial && (!publicationClips.length || inlineDocImages > 0) && `正文 ${inlineDocImages} 张图`,
                    formValues.eventName,
                  ].filter(Boolean).join(' · ')}</span></div>
                <Button theme="borderless" size="small" icon={<IconEditStroked />} aria-expanded={!!sourceOpen}
                  aria-label={sourceOpen ? '收起材料' : '补充材料 / 重新生成'} onClick={() => setSourceOpen(value => !value)}>
                  {sourceOpen ? '收起材料' : <span>补充材料<span className="news-generation-label"> / 重新生成</span></span>}
                </Button>
              </div> : null}
              <section className="news-material-surface" aria-label="写作材料" hidden={!materialsShown}>
                <div className="news-intake-heading">
                  <div>
                    <h3>{formValues.writingMode === 'rewrite' ? '润色已有稿件' : standalone ? '写作素材' : '写作材料'}
                      {standalone && <span className="news-material-optional">可选</span>}
                    </h3>
                    <div className="news-material-subtitle">{!standalone ? `${preferredChannel?.name || '新闻稿'} · 建议 ${formValues.targetWords} 字`
                      : isBrief ? '可粘贴会议记录或周报，已填的事项无需重复录入' : isSocial ? '参考图仅供写稿，发布配图在编辑区选择' : '可从报道中摘录，或补充采访记录'}</div>
                  </div>
                  {!standalone && intake}
                </div>
                {preferredChannelKey === 'xiaohongshu' && <div className="news-delivery-mode">
                  <SegmentedControl label="笔记写法" value={formValues.noteMode || ''} options={NOTE_MODES}
                    onChange={mode => setFormValues(form => ({ ...form, ...changeNoteMode(form, mode) }))} />
                </div>}
                {(isWechat || isSocial) && photoAttachments}
                {isSocial && <NewsAlbumSuggestions photos={selectedPhotos} form={formValues} setForm={setFormValues} />}
                {sourceFailure && <ActivitySourceReview {...sourceFailure} onEdit={() => document.getElementById('news-source-material')?.focus()}
                  onChoosePhotos={() => setPhotoPickerOpen(true)}
                  onChooseReplacement={canUseActivities ? () => setActivityLookup({}) : undefined} />}
                <div className="activity-lookup-label">
                  <label className="news-material-label" htmlFor="news-source-material">
                    {formValues.writingMode === 'rewrite' ? '稿件原文' : isWechat ? <>详细信息补充 <span aria-hidden="true" className="news-material-optional">可选</span></> : isBrief ? '补充原始材料' : isSocial ? '内容要点' : standalone ? '采访记录' : '现场情况'}
                  </label>
                  {canUseActivities && <Button size="small" icon={<Newspaper />} aria-haspopup="dialog"
                    disabled={isGenerating || !draftReady} onClick={() => setActivityLookup({})}>取用活动资料</Button>}
                </div>
                {standalone && !formValues.sourceMaterial?.trim() && (activeContent.markdownText?.trim() || activeContent.title?.trim()) &&
                  <Button size="small" disabled={isGenerating} onClick={() => acceptManuscript(
                    note ? { title: note.title, text: note.body, plain: true }
                      : { title: activeContent.title, markdown: activeContent.markdownText }, 'material')}>
                    {opening && isBrief ? '从进展表取材' : '用当前稿件作素材'}
                  </Button>}
                <TextArea id="news-source-material" className={`news-material-input${shortSupplement ? ' news-material-input--supplement' : ''}`}
                value={formValues.sourceMaterial || ''}
                aria-invalid={Boolean(inputError)} aria-describedby={inputError ? 'news-input-error' : undefined}
                onChange={value => {
                  const next = editSourceMaterial(formValues, value);
                  setFormValues(next);
                  if (!value.trim() && publicationClips.length) setPublicationClips(items => items.filter(clip => clip.kind !== 'material'));
                  setRetainedActivityMaterial(false);
                  if (sourceFailure?.sources?.length && !next.activitySources) setSourceFailure(null);
                  setInputError('');
                }}
                rows={shortSupplement ? 3 : 5} placeholder={formValues.writingMode === 'rewrite' ?
                '粘贴需要润色的原文……' :
                activeChannelKey === 'xiaohongshu' ? NOTE_MODES.find(item => item.value === (formValues.noteMode || ''))?.hint :
                activeChannelKey === 'weibo' ? '写下最重要的消息、时间和参与方式，也可以直接粘贴原稿。' :
                isBrief ? '粘贴会议纪要、周报或上一期简报。' :
                isWechat ? '例如：活动时间、地点、参与人员或现场经过' :
                '粘贴采访原话、议程或已核实的事实。已有导语可直接取用。'} />
                <ActivityReferences sources={formValues.activitySources} disabled={isGenerating}
                  onDetach={source => {
                    const { form: next, keptUncertain } = detachActivitySource(formValues, source, publicationClips);
                    setFormValues(next);
                    setInputError('');
                    setSourceFailure(prev => prev && next.activitySources ? { ...prev, sources: next.activitySources } : null);
                    setRetainedActivityMaterial(keptUncertain);
                    requestAnimationFrame(() => document.getElementById('news-source-material')?.focus());
                  }} />
                {retainedActivityMaterial && <p role="status">已移除报道引用。手工改过、重复或无法确认出处的材料已保留，请检查写作材料。</p>}
                {isWechat || selectedPhotos.length > 0 ?
                  <NewsMaterialReview key={`material:${currentUser?.id || 'none'}:${workspaceId || 'legacy'}`} input={materialInput} workspaceId={workspaceId} disabled={isGenerating}>{materialCount}</NewsMaterialReview> : materialCount}
                {isWechat && <div className="news-draft-choices" role="group" aria-label="写作选项">
                    <WechatReferencePicker key={`references:${currentUser?.id || 'none'}:${workspaceId || 'legacy'}`} workspaceId={workspaceId}
                      selected={Array.isArray(formValues.monitorReferences) ? formValues.monitorReferences : []}
                      onChange={(items) => setFormValues((previous) => ({ ...previous, monitorReferences: items }))} />
                    {templatePicker}
                </div>}
                {!isWechat && !isSocial && <>
                  {photoAttachments}
                  <NewsAlbumSuggestions photos={selectedPhotos} form={formValues} setForm={setFormValues} />
                </>}
                {inputError ? <p className="news-input-error" id="news-input-error" role="alert">{inputError}</p> : null}
                {capabilities.message && <div role="status" className="news-ai-status">
                  <span>{capabilities.message} · 可直接写稿或导入文稿</span>
                  <Button size="small" theme="borderless" onClick={capabilities.refresh} disabled={capabilities.refreshing}>重试</Button>
                </div>}
                <NewsOutputChannels channels={selectedChannels} setChannels={setSelectedChannels}
                  overrides={overrides} setOverrides={setOverrides} unavailable={capabilities.unavailable} />
                <NewsGenerationActions selected={selectedChannels} current={currentChannel} matrix={standalone && (hasOtherResult || !!batchId)}
                  waiting={waitingChannel} reviewing={revalidating || !!trackingError}
                  submitting={isSubmitting} generating={isGenerating} disabled={cannotGenerate} preserve={preserveDraft} secondary={preferWriting}
                  hasManuscript={hasManuscript} rewrite={formValues.writingMode === 'rewrite'} onGenerate={handleGenerate}
                  onInclude={standalone && !capabilities.unavailable(activeChannelKey) &&
                    (key => setSelectedChannels(list => list.includes(key) ? list : [...list, key]))} />
                <details className="news-more-options">
                  <summary><IconChevronRight />更多设置<span>{formValues.eventName || '活动信息、文风与篇幅'}</span></summary>
                  {preferredChannelKey === 'wechat_article' ? <label className="news-content-template-credit"><input type="checkbox" checked={formValues.reviewCredits !== false}
                    onChange={(event) => {const checked = event.target.checked;setFormValues((previous) => ({ ...previous, reviewCredits: checked }));}} /><span>预留初审、终审署名</span></label> : null}
                  <div className="news-task-setting"><span>写作任务</span>
                    <SegmentedControl label="写作任务" value={formValues.writingMode || 'draft'}
                    options={[{ value: 'draft', label: '写初稿' }, { value: 'rewrite', label: '润色稿' }]}
                    onChange={(value) => setFormValues((previous) => ({ ...previous, writingMode: value }))} />
                  </div>
                <details className="news-source-fields news-fact-details">
                  <summary><IconChevronRight />活动信息 <span>{[formValues.eventName, formatNewsDate(formValues.eventDate)].filter(Boolean).join(' · ') || '可选'}</span></summary>
                <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div>
                    <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>活动名称</div>
                    <Input value={formValues.eventName} onChange={(v) => setFormValues((s) => ({ ...s, eventName: v }))} placeholder="请输入活动名称" />
                  </div>

                  <div style={{ display: 'flex', gap: 12, flexDirection: isMobile ? 'column' : 'row' }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>活动日期</div>
                      <DatePicker value={formValues.eventDate} onChange={(v) => setFormValues((s) => ({ ...s, eventDate: v }))} style={{ width: '100%' }} placeholder="活动日期（可选）" />
                    </div>
                    <div style={{ flex: 1 }}>
                      <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>活动地点</div>
                      <Input value={formValues.location} onChange={(v) => setFormValues((s) => ({ ...s, location: v }))} placeholder="活动地点（可选）" />
                    </div>
                  </div>

                  <div>
                    <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>主办/承办单位</div>
                    <Input value={formValues.organizer} onChange={(v) => setFormValues((s) => ({ ...s, organizer: v }))} placeholder="主办/承办单位（可选）" />
                  </div>

                  <div>
                    <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>出席嘉宾 / 参与对象</div>
                    <TextArea value={formValues.participants} onChange={(v) => setFormValues((s) => ({ ...s, participants: v }))} rows={3} placeholder="出席嘉宾 / 参与对象（可选）" />
                    {participantCandidates.length ? <div className="news-name-candidates">
                      <span>待确认人物</span>
                      {participantCandidates.map((name) => <Button key={name} size="small"
                          onClick={() => setParticipantChips((previous) => [...previous, name])}>确认 {name}</Button>)}
                    </div> : null}
                    <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      {participantChips.length ?
                          <span style={{ fontSize: 11, color: '#888' }}>已确认：</span> :
                          null}
                      {participantChips.map((name) =>
                          <Tag
                            key={name}
                            size="small"
                            type="light"
                            onClick={() => setParticipantChips((prev) => prev.filter((n) => n !== name))}>

                          {name} ×
                        </Tag>
                          )}
                      <Input
                            placeholder="添加已确认人物"
                            style={{ width: 160 }}
                            value={participantDraft}
                            onChange={setParticipantDraft}
                            onEnterPress={() => {
                              const n = participantDraft.trim();
                              if (!n) return;
                              setParticipantChips((prev) => prev.includes(n) ? prev : [...prev, n]);
                              setParticipantDraft('');
                            }} />

                    </div>
                  </div>

                  <div>
                    <div style={{ marginBottom: 6, fontSize: 12, color: '#444' }}>主要事实与报道重点</div>
                    <TextArea value={formValues.highlights} onChange={(v) => setFormValues((s) => ({ ...s, highlights: v }))} rows={4} placeholder="本次活动实际发生的过程、成果与报道重点" />
                    {/* 智能预填：亮点为空且能从照片标签拼出建议时才展示，纯前端字符串拼接，不调用模型 */}
                    {!isWechat && !formValues.highlights && highlightSuggestion ?
                        <div style={{ marginTop: 6, display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: '#666', background: 'rgba(0,0,0,0.03)', borderRadius: 6, padding: '6px 8px' }}>
                        <span style={{ flex: 1 }}>照片线索：{highlightSuggestion}</span>
                        <Button size="small" onClick={() => setFormValues((s) => ({ ...s, highlights: highlightSuggestion }))}>确认采用</Button>
                      </div> :
                        null}
                  </div>

                </div>
                </details>

                <NewsChannelSettings fixed={preferredChannelKey} channels={selectedChannels} setChannels={setSelectedChannels}
                  form={formValues} setForm={setFormValues} overrides={overrides} setOverrides={setOverrides}>
                  <Button size="small" onClick={() => setShowAdvancedEditor(true)}>写作要求{advancedPrompt ? ' · 已设置' : ''}</Button>
                  <div className="news-settings-field">
                    <label htmlFor="news-interview">已有采访资料</label>
                    <TextArea id="news-interview" value={interviewText} onChange={setInterviewText} rows={4} />
                    <div className="news-field-count" data-over-limit={interviewText.length > MATERIAL_LIMIT}>{interviewText.length} / {MATERIAL_LIMIT}</div>
                  </div>
                  <div className="news-settings-field">
                    <label htmlFor="news-style-reference">文风范文 · 可选</label>
                    <TextArea id="news-style-reference" value={referenceArticle} onChange={value => {
                      setReferenceArticle(value);
                      if (!value.trim() && publicationClips.length) setPublicationClips(items => items.filter(clip => clip.kind !== 'style'));
                    }}
                      rows={3} placeholder="仅参考表达方式，不引用范文里的活动事实" />
                    <div className="news-field-count" data-over-limit={referenceArticle.length > MATERIAL_LIMIT}>{referenceArticle.length} / {MATERIAL_LIMIT}</div>
                  </div>
                </NewsChannelSettings>
                </details>

                <div className="news-submit-area">
                  {(Object.values(channelJobs).some((job) => job.status === 'failed') || Object.keys(channelJobs).length > 1 && isGenerating) &&
                  <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {CHANNELS.filter((ch) => channelJobs[ch.key]).map((ch) => {
                      const job = channelJobs[ch.key];
                      const label = CHANNEL_STATUS_LABEL[job.status] || job.status || '未知';
                      const isFailed = job.status === 'failed';
                      const isDone = job.status === 'succeeded';
                      return (
                        <div
                          key={ch.key}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                            padding: '7px 10px',
                            borderRadius: 8,
                            background: 'rgba(0,0,0,0.03)'
                          }}>

                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <span style={{ fontSize: 13, fontWeight: 600 }}>{ch.name}</span>
                                <span
                                style={{
                                  fontSize: 11.5,
                                  padding: '2px 8px',
                                  borderRadius: 999,
                                  background: isDone ? '#111' : isFailed ? 'rgba(220,38,38,0.12)' : 'rgba(0,0,0,0.08)',
                                  color: isDone ? '#fff' : isFailed ? '#b91c1c' : '#444',
                                  fontWeight: 700
                                }}>

                                  {label}
                                </span>
                              </div>
                              {canRetryNewsJob(job) ?
                            <Button size="small" type="danger" theme="borderless" disabled={isGenerating || revalidating} onClick={() => handleRetryChannel(ch.key)}>重试</Button> :
                            null}
                            </div>
                            {isFailed && job.error ?
                          <div style={{ fontSize: 11, color: '#b91c1c' }}>{String(job.error).slice(0, 140)}</div> :
                          null}
                          </div>);

                    })}
                    </div>
                  }
                </div>
              </section>
            </div>

            <Modal
              title="写作要求"
              visible={showAdvancedEditor}
              onCancel={() => setShowAdvancedEditor(false)}
              onOk={() => {
                setShowAdvancedEditor(false);
              }}
              okText="保存要求">

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <TextArea value={advancedPrompt} onChange={setAdvancedPrompt} rows={isMobile ? 6 : 10}
                placeholder="本篇的报道角度、语气、需要保留或避免的表达" />
                <div className="news-field-count" data-over-limit={advancedPrompt.length > 4000}>{advancedPrompt.length} / 4000</div>
              </div>
            </Modal>

            {comparisonOpen && <NewsResultComparison current={activeContent} generated={comparisonDraft} channel={activeChannelKey}
              selectedPhotos={selectedPhotos} onClose={() => setComparison(null)} />}
            {!opening && documentPane}
          </div>
        </div>
      </Content>
    </Layout>);

};

export default AiNewsWriter;
