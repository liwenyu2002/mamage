import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { flushSync } from 'react-dom';
import { getNavigation, navigate } from './utils/navigation';
import { Button, Modal, Toast } from './ui';
import { IconListView, IconDownload } from './ui/icons';
import { wechatAiDraftKey, wechatDraftKey, wechatImportKey, hasWechatDraft, articleKey, newArticleId, readDraftSnapshot } from './utils/wechatDraftState';
import { hasNewsDraft, isNewsBatchDone, newsDraftKey } from './utils/newsWriterState';
import { workflowKey, workflowDraftForStorage, hasLargeInlineImage, contentSignature, freezeContent, mergeContentIntoLayout, writeLayoutToContent } from './utils/wechatWorkflow';
import { getComposition } from './services/wechatCompositionService';
import { saveWechatBackup } from './services/wechatBackupService';
import './newsWriter.css';
import WechatLayoutPanel from './WechatLayoutPanel';
import { ManuscriptChoice, materialText } from './NewsIntake';
import { manuscriptTopics } from './utils/manuscriptHandoff';
import { articleImages } from './utils/newsArticle';
import { indexArticlePhotoReferences } from './utils/newsPhotoSelection';
import WechatDraftBackups from './WechatDraftBackups';
import Writer from './LazyAiNewsWriter';
import { RestoredLayoutDraft } from './wechat/useComposerDraftQueue';
import { THEME_PRESETS } from './wechat/themes';

const Composer = React.lazy(() => import('./WechatComposer'));
const read = key => readDraftSnapshot(key).draft;
function planArticleRemoval({ id, key, raw }, bases, activeKey) {
  const roots = bases.filter(Boolean).map(base => articleKey(base, id));
  const collect = () => new Map(Object.keys(localStorage)
    .filter(key => roots.some(root => key === root || key.startsWith(root + ':')))
    .map(key => [key, localStorage.getItem(key)]));
  const expected = collect();
  const matches = () => {
    if (expected.get(key) !== raw) return false;
    const latest = collect();
    return latest.size === expected.size && [...expected].every(([key, raw]) => latest.get(key) === raw);
  };
  return {
    matches,
    remove() {
      if (!matches()) return false;
      for (const [key, raw] of expected) {
        if (localStorage.getItem(key) !== raw) return false;
        localStorage.removeItem(key);
      }
      if (read(activeKey) === id) localStorage.removeItem(activeKey);
      return true;
    },
  };
}
const draftName = draft => `「${String(draft?.title || draft?.name || '').trim() || '未命名稿件'}」`;
function layoutBackupFields(layout) {
  const sourceDocument = { ...layout.sourceDocument };
  delete sourceDocument.workspaceLayoutRevision;
  const themeKey = layout.themeKey || 'minimal';
  return {
    title: layout.title || '', digest: layout.digest || '', doc: layout.doc || [],
    blockConfig: layout.blockConfig ?? THEME_PRESETS[themeKey] ?? THEME_PRESETS.minimal, themeKey,
    meta: Object.fromEntries(Object.entries(layout.meta || {}).filter(([, value]) => value)),
    sourceDocument: Object.keys(sourceDocument).length ? sourceDocument : null,
  };
}
function compareBackupFields(layout) {
  return JSON.stringify(layoutBackupFields(layout), (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}
const sameLayout = (previous, next) => previous && ['doc', 'title', 'digest', 'meta', 'blockConfig', 'themeKey', 'sourceDocument']
  .every(key => previous[key] === next[key]);
function plainText(html) {
  const element = typeof document !== 'undefined' ? document.createElement('div') : null;
  if (element) { element.innerHTML = String(html || ''); return (element.textContent || '').trim(); }
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
// 桌面左右对照：只读内容稿预览，方便手动对照排版（直接编辑仍回内容稿视图）。
function ContentReference({ confirmed }) {
  const doc = confirmed?.source?.doc || [];
  return <section className="wechat-split-reference" aria-label="内容稿对照">
    <header><h3>内容稿</h3><span>{confirmed?.source?.title || '未命名图文'} · {doc.length} 个内容块</span></header>
    <div className="wechat-split-reference-body">
      {doc.map((block, index) => {
        if (!block) return null;
        if (block.type === 'imageCard') return <figure key={index}>
          <img src={block.src} alt={block.caption || ''} loading="lazy" />
          {block.caption ? <figcaption>{block.caption}</figcaption> : null}
        </figure>;
        const text = plainText(block.html ?? block.content);
        if (!text) return null;
        if (block.type === 'h2' || block.headingLevel === 2) return <h4 key={index}>{text}</h4>;
        if (block.type === 'h3' || block.headingLevel === 3) return <h5 key={index}>{text}</h5>;
        return <p key={index}>{text}</p>;
      })}
    </div>
  </section>;
}

function ConsumeActivityIntent({ version, onConsume }) {
  React.useEffect(() => { onConsume(version); }, [version, onConsume]);
  return null;
}

export default function WechatWorkspaceWriting({ currentUser, workspaceId, view, initialMode = 'library', incoming, onDismiss, onTransfer, activityIntent }) {
  const showWriting = view === 'writing' && !incoming;
  const [writingOpened, setWritingOpened] = React.useState(false);
  React.useLayoutEffect(() => {
    if (showWriting) setWritingOpened(true);
  }, [showWriting]);
  const base = workflowKey(currentUser?.id, workspaceId);
  const key = base && base + ':active-article';
  const [session, setSession] = React.useState(() => ({ id: read(key) || '', version: 0, mode: null }));
  const openArticle = React.useCallback((draft = null, id = newArticleId(), intent = null) => {
    try { if (key) localStorage.setItem(key, JSON.stringify(id)); }
    catch { Toast.error('无法保存新稿位置，请先释放本机空间'); return false; }
    setSession(previous => ({ id, draft, version: previous.version + 1, mode: 'ai', activityIntent: intent }));
    const url = new URL(location.href);
    if (url.searchParams.get('view') === 'monitor') {
      url.searchParams.delete('view');
      navigate(url, { replace: true });
    }
  }, [key]);
  const openedIntent = React.useRef(null);
  const intentKey = activityIntent && `${activityIntent.eventId}:${activityIntent.assetId}`;
  React.useLayoutEffect(() => {
    if (!activityIntent) { openedIntent.current = null; return; }
    if (openedIntent.current === intentKey) return;
    openedIntent.current = intentKey;
    if (!incoming) openArticle(null, newArticleId(), activityIntent);
  }, [incoming, activityIntent, intentKey, openArticle]);
  const consumeActivityIntent = React.useCallback(version => {
    setSession(previous => previous.version === version && previous.activityIntent
      ? { ...previous, activityIntent: null } : previous);
  }, []);
  // A handoff always starts a separate article. Cancelling leaves both previously open drafts untouched.
  const choice = incoming && <ManuscriptChoice incoming={incoming} draft={incoming} close={onDismiss}
    userId={currentUser?.id} workspaceId={workspaceId}
    onUse={(draft, mode) => {
      const sourceMaterial = mode === 'material' ? materialText(draft) : '';
      if (sourceMaterial.length > 20000) { Toast.warning('材料超过 20000 字，请先精简或直接编辑'); return false; }
      const photos = draft.photos || [];
      const hashtags = manuscriptTopics(draft);
      const wechat = { title: draft.title || '', markdownText: draft.markdown, manual: true, photos,
        extra: { ...draft.extra, ...(hashtags && { hashtags }),
          ...(draft.socialCoverCandidate && { socialCoverCandidate: draft.socialCoverCandidate }) },
        generatedHtml: '', factCheck: null };
      return openArticle({
        channelContent: mode === 'edit' ? { wechat_article: wechat } : {},
        formValues: { ...(draft.asDocument ? draft.formValues : {}), ...(mode === 'material' ? { sourceMaterial } : {}) },
        selectedPhotos: photos, selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
        interviewText: draft.interviewText, participantChips: draft.participantChips,
      });
    }} />;
  return <>
    {(writingOpened || showWriting) && <ArticleWorkspace key={session.version}
      {...{ currentUser, workspaceId, initialMode, session, openArticle, onTransfer, consumeActivityIntent, view }} concealed={Boolean(incoming)} />}
    {choice}
  </>;
}

function ArticleWorkspace({ currentUser, workspaceId, initialMode, session, openArticle, onTransfer, consumeActivityIntent, view, concealed }) {
  const transferContent = React.useCallback((destination, draft) => {
    if (draft.target !== 'social') return onTransfer(destination, draft);
    const photoIdFor = indexArticlePhotoReferences(draft.photos);
    const unlinkedImages = articleImages(draft.markdown).filter(({ href }) => !photoIdFor(href)).length;
    return onTransfer(destination, unlinkedImages > (draft.unlinkedImages || 0) ? { ...draft, unlinkedImages } : draft);
  }, [onTransfer]);
  const scopeHeaders = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const draftKey = articleKey(wechatAiDraftKey(currentUser?.id, workspaceId), session.id);
  const previousLayoutKey = draftKey && `${draftKey}:previous`;
  const libraryKey = newsDraftKey(currentUser?.id, workspaceId);
  const contentKey = articleKey(libraryKey, session.id);
  const importKey = wechatImportKey(currentUser?.id, workspaceId);
  const stateKey = articleKey(workflowKey(currentUser?.id, workspaceId), session.id);
  const [initial] = React.useState(() => {
    const { draft, raw } = readDraftSnapshot(stateKey);
    const workflow = draft || {};
    const { draft: savedDraft, raw: layoutRaw } = readDraftSnapshot(draftKey);
    const storedContent = readDraftSnapshot(contentKey);
    const savedContent = session.draft || storedContent.draft;
    const layoutRevision = workflow.styled?.sourceDocument?.workspaceLayoutRevision;
    const layoutAccepted = layoutRevision && savedDraft?.sourceDocument?.workspaceLayoutRevision === layoutRevision;
    const staged = workflow.pendingLayout && hasWechatDraft(workflow.styled) && !layoutAccepted;
    const savedRevision = savedDraft?.workspaceSavedRevision ?? null;
    const stagedBase = workflow.styled?.workspaceLayoutBaseRevision;
    const contentAccepted = workflow.pendingContent &&
      savedContent?.channelContent?.wechat_article?.extra?.workspaceRestoreId === workflow.pendingContent.restoreId;
    const pendingContent = contentAccepted ? null : workflow.pendingContent;
    const contentRevision = storedContent.raw === null ? null : storedContent.draft?.localDraftRevision;
    const contentRestoreBlocked = Boolean(pendingContent && (!Object.hasOwn(pendingContent, 'baseRevision') ||
      pendingContent.baseRevision !== contentRevision));
    const hasSavedLayout = hasWechatDraft(savedDraft);
    return { ...workflow, raw, layoutRaw, savedRevision, layoutBlocked: staged && stagedBase !== undefined && stagedBase !== savedRevision,
      content: savedContent, contentRaw: storedContent.raw, pendingContent, contentRestoreBlocked,
      styled: staged || !hasSavedLayout ? workflow.styled : savedDraft,
      pendingLayout: staged || (!hasSavedLayout && hasWechatDraft(workflow.styled)) };
  });
  const [mode, setMode] = React.useState(() => {
    if (session.mode) return session.mode;
    if (initial.mode === 'ai' && initial.stage !== 'styled' && initial.stage !== 'styles' &&
        !initial.pendingContent && !hasNewsDraft(initial.content)) return 'library';
    return ['ai', 'library'].includes(initial.mode) ? initial.mode : initialMode;
  });
  const [article, setArticle] = React.useState(() => {
    if (initial.pendingContent?.article && !initial.contentRestoreBlocked) return initial.pendingContent.article;
    const draft = initial.content;
    const content = draft?.channelContent?.wechat_article;
    return content ? { title: content.title || '', markdown: content.markdownText || '', photos: draft.selectedPhotos || [],
      formValues: draft.formValues, interviewText: draft.interviewText || '', participantChips: draft.participantChips || [],
      extra: content.extra || {}, references: Array.isArray(content.references) ? content.references : null,
      referenceStatus: content.referenceStatus || null, sourceJobId: content.sourceJobId || null } : null;
  });
  const [confirmed, setConfirmed] = React.useState(initial.confirmed || null);
  const [styled, setStyled] = React.useState(initial.styled || null);
  const [stage, setStage] = React.useState(() => initial.stage === 'styles' && initial.confirmed ? 'styles'
    : initial.stage === 'styled' && initial.styled ? 'styled' : 'content');
  const [composer, setComposer] = React.useState(initial.styled && (initial.stage === 'styled' || initial.pendingLayout) ? 0 : null);
  const [pendingLayout, setPendingLayout] = React.useState(initial.pendingLayout ? initial.styled : null);
  const [restoredArticle, setRestoredArticle] = React.useState(initial.contentRestoreBlocked ? null : initial.pendingContent || null);
  const [pendingContent, setPendingContent] = React.useState(initial.pendingContent || null);
  const [contentRestoreBlocked, setContentRestoreBlocked] = React.useState(initial.contentRestoreBlocked);
  const contentRestore = React.useRef({ request: initial.contentRestoreBlocked ? null : initial.pendingContent, applied: false });
  const [initialContentDraft, setInitialContentDraft] = React.useState(session.draft || null);
  // A saved layout can be previewed on its own. Hand-offs and unfinished jobs
  // still need the writer to persist their results, even before the first edit.
  const [writerOpened, setWriterOpened] = React.useState(false);
  const needWriter = mode === 'ai' && Boolean(
    (stage === 'content' && view === 'writing' && !concealed) ||
    initialContentDraft || session.activityIntent || restoredArticle ||
    (initial.content?.batchId && !isNewsBatchDone(initial.content.batchStatus))
  );
  React.useLayoutEffect(() => {
    if (needWriter) setWriterOpened(true);
  }, [needWriter]);
  const [backupsOpen, setBackupsOpen] = React.useState(false);
  const [splitView, setSplitView] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [replacementBlocked, setReplacementBlocked] = React.useState(false);
  const savingRef = React.useRef(false), busyRef = React.useRef(false);
  const [storageError, setStorageError] = React.useState('');
  const [hasPreviousLayout, setHasPreviousLayout] = React.useState(() => hasWechatDraft(read(previousLayoutKey)));
  const latest = React.useRef(null);
  React.useLayoutEffect(() => { latest.current = { article, stage, styled, mode, composer, backupsOpen }; },
  [article, stage, styled, mode, composer, backupsOpen]);
  React.useLayoutEffect(() => () => { latest.current = null; }, []);
  const savedLayoutBackup = React.useRef(null);
  const [mergeConflict, setMergeConflict] = React.useState(null);
  const [mergeChoices, setMergeChoices] = React.useState({});
  const [savedAt, setSavedAt] = React.useState(null);
  const [layoutSaveOk, setLayoutSaveOk] = React.useState(true);
  const [layoutConflict, setLayoutConflict] = React.useState('');
  const guidedDraftState = React.useRef({ raw: initial.layoutRaw, revision: initial.savedRevision, blocked: initial.layoutBlocked });
  const [contentSaveOk, setContentSaveOk] = React.useState(true);
  const contentSaveStatus = React.useRef(true);
  const snapshotHandle = React.useRef(null);
  const layoutSaveHandle = React.useRef(null);
  const initialContentStored = React.useRef(false);
  const workspaceElement = React.useRef(null);
  const activeLayoutInput = React.useRef(null);
  const downloadRecovery = () => {
    commitFocusedText();
    const stagedContent = contentRestore.current.applied ? null : pendingContent?.article;
    const data = { content: stagedContent || snapshotHandle.current?.read() || initialContentDraft || initial.content,
      layout: currentLayout(), confirmed };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = (article?.title || '推文草稿').slice(0, 60) + '.json';
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1500);
  };
  const draftSaveOk = layoutSaveOk && contentSaveOk;
  const [layoutDirty, setLayoutDirty] = React.useState(Boolean(initial.layoutDirty));
  const layoutSnapshotRef = React.useRef(null);
  const nextComposer = React.useRef(0);
  const onDraftSaved = React.useCallback((ok, conflict) => {
    if (latest.current?.mode !== 'ai' || latest.current.composer !== composer) return;
    setLayoutSaveOk(ok);
    setLayoutConflict(conflict || '');
    if (ok) setSavedAt(Date.now());
    if (ok || conflict === 'conflict-copy') setPendingLayout(null);
  }, [composer]);
  const blockContentRestore = React.useCallback(restoreId => {
    if (contentRestore.current.request?.restoreId !== restoreId) return;
    contentRestore.current = { request: null, applied: false };
    setRestoredArticle(null);
    setContentRestoreBlocked(true);
  }, []);
  const onContentSaved = React.useCallback((ok, failure, draft) => {
    contentSaveStatus.current = ok;
    setContentSaveOk(ok);
    if (ok) {
      initialContentStored.current = true;
      setSavedAt(Date.now());
      const restoreId = contentRestore.current.request?.restoreId;
      if (restoreId && draft?.channelContent?.wechat_article?.extra?.workspaceRestoreId === restoreId) {
        contentRestore.current = { request: null, applied: false };
        setRestoredArticle(null);
        setPendingContent(null);
      }
    } else if (failure === 'conflict' && contentRestore.current.request) {
      blockContentRestore(contentRestore.current.request.restoreId);
    }
  }, [blockContentRestore]);
  const onArticleChange = React.useCallback(next => {
    const restore = contentRestore.current;
    if (restore.request && !restore.applied) {
      if (next.extra?.workspaceRestoreId === restore.request.restoreId) restore.applied = true;
      else return;
    }
    setArticle(next);
  }, []);
  const onBusyChange = React.useCallback(busy => { busyRef.current = busy; }, []);
  const onSnapshotChange = React.useCallback(next => {
    if (latest.current?.mode !== 'ai' || latest.current.composer !== composer) return;
    const previous = layoutSnapshotRef.current;
    if (sameLayout(previous, next)) return;
    layoutSnapshotRef.current = next;
    if (previous) setLayoutDirty(true);
    setStyled(next);
  }, [composer]);
  const contentCurrent = React.useMemo(() =>
    Boolean(confirmed && article && confirmed.signature === contentSignature(article)), [confirmed, article]);
  const lastWorkflowSave = React.useRef(initial.raw);
  const workflowSnapshot = React.useMemo(() => {
    const saved = workflowDraftForStorage({ mode, stage, confirmed, styled: pendingLayout });
    return { ...saved, layoutDirty, pendingLayout: Boolean(saved.styled),
      pendingContent: hasLargeInlineImage(pendingContent) ? null : pendingContent };
  }, [mode, stage, confirmed, pendingLayout, pendingContent, layoutDirty]);
  const saveWorkflow = React.useCallback((verify = false) => {
    if (!stateKey) return false;
    try {
      const serialized = JSON.stringify(workflowSnapshot);
      if (!verify && serialized === lastWorkflowSave.current) return true;
      const current = localStorage.getItem(stateKey);
      if (current !== lastWorkflowSave.current) {
        setStorageError('此稿件已在另一个页面更新，请先下载当前草稿副本');
        return false;
      }
      if (serialized === current) return true;
      localStorage.setItem(stateKey, serialized); lastWorkflowSave.current = serialized; setStorageError('');
      return true;
    }
    catch { setStorageError('本机存储空间不足，请将稿件备份后再继续'); return false; }
  }, [stateKey, workflowSnapshot]);
  React.useLayoutEffect(() => { saveWorkflow(); }, [saveWorkflow]);
  const commitFocusedText = React.useCallback(() => {
    const focused = document.activeElement;
    if (focused?.isContentEditable && focused.closest('.wxc-composer') &&
        workspaceElement.current?.contains(focused)) {
      const edited = activeLayoutInput.current === focused;
      flushSync(() => {
        focused.blur();
        if (edited) setLayoutDirty(true);
      });
    }
  }, []);
  const hasUnstoredLayout = React.useCallback(() => {
    commitFocusedText();
    const layoutSaved = layoutSaveHandle.current?.flush();
    if (layoutSaved === false) return true;
    if (mode === 'library') return false;
    if (initialContentDraft && !initialContentStored.current && !snapshotHandle.current?.read()) return true;
    // Once handed to Writer, its own leave guard covers that draft.
    const contentInFlight = pendingContent && !contentRestore.current.applied;
    const layoutInFlight = pendingLayout && layoutSaved !== true;
    if (!contentInFlight && !layoutInFlight) return false;
    if ((contentInFlight && !workflowSnapshot.pendingContent) || (layoutInFlight && !workflowSnapshot.pendingLayout)) return true;
    return !saveWorkflow(true);
  }, [commitFocusedText, mode, initialContentDraft, pendingContent, pendingLayout, saveWorkflow, workflowSnapshot]);
  const flushContentForExit = React.useCallback(() => {
    const writer = snapshotHandle.current;
    return writer?.flush ? writer.flush() !== false : !writer || contentSaveStatus.current;
  }, []);
  React.useLayoutEffect(() => {
    const nav = getNavigation();
    const unblock = nav.block(next => {
      const currentPath = new URL(nav.getSnapshot().url, window.location.origin).pathname;
      if (new URL(next, window.location.origin).pathname === currentPath || !hasUnstoredLayout()) return true;
      // Writer confirms its own failure. Don't ask twice when both editors failed.
      if (!flushContentForExit()) return true;
      return window.confirm('排版稿或交接内容尚未保存。确定离开当前页面吗？');
    });
    const warn = event => {
      if (!hasUnstoredLayout()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    // Let blur commit styled text before the composer's pagehide save drains its queue.
    window.addEventListener('pagehide', commitFocusedText, true);
    return () => {
      unblock();
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('pagehide', commitFocusedText, true);
    };
  }, [commitFocusedText, hasUnstoredLayout, flushContentForExit]);

  const openContentStage = React.useCallback(() => setStage('content'), []);
  const restoreContent = next => {
    const restoreId = newArticleId();
    const writer = snapshotHandle.current;
    const base = writer ? writer.prepareRestore() : localStorage.getItem(contentKey) === initial.contentRaw
      ? { baseRaw: initial.contentRaw, baseRevision: initial.contentRaw === null ? null : initial.content?.localDraftRevision } : null;
    const staged = { restoreId, article: { ...next, extra: { ...next.extra, workspaceRestoreId: restoreId } },
      baseRevision: base?.baseRevision };
    setPendingContent(staged);
    setContentRestoreBlocked(!base);
    const request = base && { ...staged, baseRaw: base.baseRaw };
    contentRestore.current = { request, applied: false };
    setRestoredArticle(request);
    if (request) setArticle(request.article);
    return Boolean(request);
  };
  const recoverContentCopy = () => {
    const old = pendingContent?.article;
    if (!old || !flushContentForExit()) {
      Toast.warning('请先保存或下载本页修改，再恢复旧稿副本');
      return;
    }
    const { workspaceRestoreId: _restoreId, ...extra } = old.extra || {};
    openArticle({
      channelContent: { wechat_article: { title: old.title, markdownText: old.markdown, manual: true,
        photos: old.photos || [], extra, references: old.references, referenceStatus: old.referenceStatus, sourceJobId: old.sourceJobId } },
      formValues: old.formValues, interviewText: old.interviewText, participantChips: old.participantChips,
      selectedPhotos: old.photos || [], selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
    });
  };
  const mountLayout = next => {
    const staged = { ...next, workspaceLayoutBaseRevision: guidedDraftState.current.revision ?? null,
      sourceDocument: { ...next.sourceDocument, workspaceLayoutRevision: newArticleId() } };
    layoutSnapshotRef.current = null;
    setPendingLayout(staged); setStyled(staged);
    setComposer(++nextComposer.current);
  };
  const currentLayout = () => layoutSaveHandle.current?.read() || latest.current?.styled || read(draftKey);
  const retainLayout = keepPrevious => {
    commitFocusedText();
    const old = currentLayout();
    if (!hasWechatDraft(old)) return null;
    if (previousLayoutKey && !keepPrevious) {
      try {
        localStorage.setItem(previousLayoutKey, JSON.stringify(old));
        setHasPreviousLayout(true);
        return 'previous';
      } catch { /* A separate draft or an existing server backup can preserve the old version. */ }
    }
    // When restoring the local previous draft, keep that source intact until
    // the replacement has been saved. Archive the outgoing draft separately.
    const base = wechatDraftKey(currentUser?.id, workspaceId);
    if (base) {
      try {
        localStorage.setItem(articleKey(base, newArticleId()), JSON.stringify({ ...old, v: 5, openId: null,
          openName: '', dirty: true, savedAt: Date.now() }));
        return 'library';
      } catch { /* Leave both layouts in place unless a durable backup already exists. */ }
    }
    if (savedLayoutBackup.current && (savedLayoutBackup.current === old ||
      JSON.stringify(savedLayoutBackup.current) === JSON.stringify(old))) return 'server';
    throw Object.assign(new Error('当前排版稿未能保存备份'), { code: 'LAYOUT_BACKUP_REQUIRED' });
  };
  const openStyled = (next, keepPrevious = false) => {
    if (!hasWechatDraft(next)) throw Error('没有可恢复的排版稿');
    const stored = !layoutSaveHandle.current && !latest.current?.styled ? readDraftSnapshot(draftKey) : null;
    const retained = retainLayout(keepPrevious);
    if (stored?.draft) {
      guidedDraftState.current = { raw: stored.raw, revision: stored.draft.workspaceSavedRevision ?? null, blocked: false };
    }
    mountLayout(next); setLayoutDirty(false); setStage('styled');
    setReplacementBlocked(false);
    if (retained === 'library') Toast.info('替换前的排版稿已另存到草稿库');
  };
  const reportReplacementError = (error, message) => {
    if (error.code !== 'LAYOUT_BACKUP_REQUIRED') { Toast.error(error.message || message); return; }
    setReplacementBlocked(true);
    Modal.confirm({ title: '当前排版稿尚未保留', content: '本机未能保存备份。当前排版稿和待用排版都还在，可先保存一份排版稿备份，再重试替换。',
      okText: '保存排版稿备份', cancelText: '稍后重试', onOk: () => saveBackup('layout', true) });
  };
  const canSync = (source, canvas) => {
    const current = latest.current;
    if (current?.mode === 'ai' && current.styled === canvas && contentSignature(current.article) === contentSignature(source)) return true;
    Toast.warning('稿件已有新改动，请重新发起同步');
    return false;
  };
  const syncDrafts = (direction, source, canvas, resolutions = {}) => {
    commitFocusedText();
    if (!canSync(source, canvas)) return;
    if (direction === 'content' && busyRef.current) {
      Toast.info('请等待内容稿生成完成再回写');
      return;
    }
    try {
      let snapshot, layout;
      if (direction === 'content') ({ snapshot, layout } = writeLayoutToContent(source, canvas, resolutions));
      else {
        snapshot = freezeContent(source);
        layout = mergeContentIntoLayout(snapshot, canvas, resolutions);
      }
      retainLayout();
      if (direction === 'content' && !restoreContent(snapshot.article)) {
        setStage('content');
        return false;
      }
      setReplacementBlocked(false);
      if (direction !== 'content') setArticle(snapshot.article);
      setConfirmed(snapshot); mountLayout(layout);
      setStage(direction);
      if (direction === 'content') {
        setLayoutDirty(false);
        Toast.success('已将合并后的文字和配图信息回写到内容稿');
      } else Toast.success('内容已同步到排版稿，原有样式与分组已保留');
      return true;
    } catch (error) {
      if (error.code === 'TEXT_EDIT_CONFLICT' || error.code === 'PHOTO_EDIT_CONFLICT') {
        const kind = error.code === 'PHOTO_EDIT_CONFLICT' ? 'photos' : 'text';
        setMergeChoices({});
        setMergeConflict({ kind, conflicts: error.conflicts, apply: choices => syncDrafts(direction, source, canvas, {
          ...resolutions, [kind]: { ...resolutions[kind], ...choices },
        }) });
      } else reportReplacementError(error, '同步失败，原稿已保留');
      return false;
    }
  };
  const syncLayoutToContent = () => {
    if (!styled?.doc?.length) { Toast.info('还没有排版稿可回写'); return; }
    syncDrafts('content', article, styled);
  };
  const confirmContent = next => {
    try {
      const snapshot = freezeContent(next);
      setArticle(next);
      const baseline = styled?.sourceDocument || confirmed?.article;
      const contentChanged = Boolean(baseline && contentSignature(baseline) !== snapshot.signature);
      if (styled?.doc?.length && contentChanged) {
        // 已有排版稿且内容有改动：默认把新内容合并进现有排版稿，避免重排丢掉样式/换图/图注。
        Modal.confirm({
          title: '内容稿有改动，如何应用到排版稿？',
          content: '同步会保留现有样式与分组。同一段出现不同改动时，你可以逐段选择要采用的版本。也可以重新选样式。',
          okText: '同步到现有排版稿', cancelText: '重新选样式',
          onOk: () => syncDrafts('styled', next, styled),
          onCancel: () => {
            if (!canSync(next, styled)) return;
            if (styled.sourceDocument?.markdown?.trim()) {
              try { mergeContentIntoLayout(snapshot, styled); }
              catch (error) {
                if (error.code === 'TEXT_EDIT_CONFLICT') { syncDrafts('styles', next, styled); return; }
              }
            }
            setConfirmed(snapshot); setStage('styles');
          },
        });
        return;
      }
      setConfirmed(snapshot); setStage('styles');
    } catch (error) { Toast.error(error.message); }
  };
  const applyLayout = (source, layout) => {
    if (latest.current?.stage !== 'styles' || contentSignature(latest.current.article) !== source.signature) return false;
    try { openStyled(layout); return true; }
    catch (error) { reportReplacementError(error, '排版未应用，原稿已保留'); return false; }
  };
  const saveBackup = async (kind, verifyReplacement = false) => {
    if (savingRef.current) return;
    savingRef.current = true; setSaving(true);
    try {
      let payload;
      if (kind === 'content') {
        const source = freezeContent(latest.current.article);
        // Markdown parsing assigns fresh node IDs. A backup of the same content needs stable IDs on replay.
        const doc = source.source.doc.map((block, index) => ({ ...block, uid: `backup-${index + 1}` }));
        payload = { title: source.source.title, doc, sourceDocument: source.article, blockConfig: null };
      } else {
        commitFocusedText();
        payload = currentLayout();
        if (!hasWechatDraft(payload)) throw Error('还没有排版稿');
        if (!payload.doc?.length && payload.markdown?.trim()) throw Error('请先打开当前排版稿，再保存备份');
      }
      const label = kind === 'content' ? '内容稿' : '排版稿';
      const archive = kind === 'layout' ? layoutBackupFields(payload) : payload;
      await saveWechatBackup({
        scopeKey: stateKey, kind, archive, headers: scopeHeaders, isCurrent: () => Boolean(latest.current),
        verify: verifyReplacement ? async (saved, headers) => {
          const stored = await getComposition(saved.id, headers);
          if (compareBackupFields(stored) !== compareBackupFields(payload)) {
            throw Error('备份与当前排版稿有差异，替换仍未进行');
          }
          savedLayoutBackup.current = payload;
        } : undefined,
      });
      Toast.success(`${label}已备份`);
    } catch (error) { Toast.error(error.message || '备份失败，当前稿件未改变'); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const restore = full => {
    if (!latest.current?.backupsOpen) return;
    const isContent = full.draftKind === 'content';
    const current = isContent ? latest.current?.article : currentLayout();
    const kind = isContent ? '内容稿' : '排版稿';
    if (isContent && busyRef.current) { Toast.info('内容稿仍在后台生成，请完成后再恢复'); return; }
    Modal.confirm({ title: `恢复${kind}？`,
      content: `将用备份${draftName(full)}恢复${current ? `当前${kind}${draftName(current)}` : `本篇${kind}`}。${isContent
        ? '现有排版稿保持不变。' : '替换前会保留当前排版稿。'}`, okText: '确认恢复', onOk: () => {
        if (!latest.current?.backupsOpen) return;
        try {
          if (full.draftKind === 'content') {
            if (busyRef.current) throw Error('内容稿仍在生成，请完成后再恢复');
            if (typeof full.sourceDocument?.markdown !== 'string') throw Error('这份备份缺少内容稿');
            restoreContent(full.sourceDocument); setConfirmed(null); setStage('content');
          } else openStyled(full);
          setBackupsOpen(false);
        } catch (error) { reportReplacementError(error, '恢复失败，原稿已保留'); }
      } });
  };
  React.useEffect(() => {
    if (!importKey || session.draft || session.activityIntent) return;
    const snapshot = readDraftSnapshot(importKey);
    if (snapshot.draft?.markdown?.trim()) Modal.confirm({ title: '载入这份内容稿？', content: '当前内容稿会保留到历史版本，现有排版稿不变。', okText: '载入内容稿', onOk: () => {
      if (!latest.current) return;
      if (busyRef.current) { Toast.info('请等待当前生成任务完成'); return; }
      if (readDraftSnapshot(importKey).raw !== snapshot.raw) { Toast.info('待载入的稿件已更新，请重新打开工作区'); return; }
      restoreContent(snapshot.draft); setConfirmed(null); setStage('content'); setMode('ai');
      localStorage.removeItem(importKey);
    } });
    // Imports are offered once, never consumed by a render or another account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const restoreLocal = () => {
    const snapshot = readDraftSnapshot(previousLayoutKey);
    if (!hasWechatDraft(snapshot.draft)) { Toast.info('没有可恢复的排版稿'); return; }
    const current = currentLayout();
    Modal.confirm({ title: '恢复上一份排版草稿？',
      content: `将用${draftName(snapshot.draft)}恢复${hasWechatDraft(current) ? `当前排版稿${draftName(current)}` : '本篇排版稿'}。本机恢复来源会保留，当前排版稿将另存。`, okText: '确认恢复', onOk: () => {
        if (!latest.current) return;
        try {
          if (localStorage.getItem(previousLayoutKey) !== snapshot.raw) throw Error('恢复来源已更新，请重新选择');
          openStyled(snapshot.draft, true);
        } catch (error) { reportReplacementError(error, '恢复失败，原稿已保留'); }
      } });
  };
  return <div className={`wechat-workspace is-${stage}`} ref={workspaceElement} hidden={concealed || view !== 'writing'}>
    {mode === 'library' ? <React.Suspense fallback={<p role="status">正在加载推文列表…</p>}>
      <Composer currentUser={currentUser} workspaceId={workspaceId} draftSaveHandle={layoutSaveHandle} onTransfer={onTransfer}
        preferLibrary={Boolean(session.id || initial.mode === 'library')} onStartAiWorkflow={() => openArticle()}
        recoveryDraftKey={libraryKey} onOpenContentDraft={openArticle} onRemoveContentDraft={snapshot => {
          const flowBase = workflowKey(currentUser?.id, workspaceId);
          return planArticleRemoval(snapshot, [libraryKey, wechatAiDraftKey(currentUser?.id, workspaceId), flowBase], flowBase + ':active-article');
        }} />
    </React.Suspense> : <>
    <div className="wechat-workflow-bar">
      <Button size="small" theme="borderless" icon={<IconListView />} onClick={() => {
        const leave = () => { setInitialContentDraft(null); setMode('library'); };
        const layoutUnstored = hasUnstoredLayout();
        const contentStored = flushContentForExit();
        if (layoutUnstored || !contentStored) Modal.confirm({ title: '草稿尚未保存', content: '可留在此页下载草稿副本，或放弃本次未保存的修改。',
          okText: '仍然离开', cancelText: '留在此页', onOk: leave });
        else leave();
      }}>回到草稿库</Button>
      <nav aria-label="公众号制作进度">
        {[['content', '内容草稿'], ['styles', '选择样式'], ['styled', '排版稿']].map(([key, label], index) => <button key={key} type="button"
          aria-current={stage === key ? 'step' : undefined} disabled={key === 'styles' ? !contentCurrent : key === 'styled' ? !styled : false}
          onClick={() => { if (key === 'content') { openContentStage(); return; }
            if (key === 'styled' && composer === null) { layoutSnapshotRef.current = null; setComposer(++nextComposer.current); }
            setStage(key); }}>
          <span>{index + 1}</span>{label}</button>)}
      </nav>
      <div className="wechat-workflow-actions">
        {stage === 'styled' ? <Button size="small" theme="borderless" className="wechat-split-toggle"
          onClick={() => setSplitView(value => !value)}>{splitView ? '关闭左右对照' : '左右对照'}</Button> : null}
        {stage === 'styled' ? <Button size="small" disabled={!layoutDirty} onClick={syncLayoutToContent}
          title={layoutDirty ? '将修改过的文字同步到内容稿' : '排版文字还没有改动'}>文字回写内容稿</Button> : null}
        <span className={`wechat-autosave${draftSaveOk && !storageError ? '' : ' is-error'}`} role="status"
          title="内容稿与排版稿会自动保存在本机浏览器，刷新后可恢复">
          {layoutConflict === 'conflict-copy' ? '排版稿有跨页冲突，副本已保存到草稿库'
            : layoutConflict ? '排版稿有跨页冲突，请下载本页副本'
              : !draftSaveOk || storageError ? '本机保存失败，请先备份稿件' : savedAt
            ? `已自动保存 ${new Date(savedAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '草稿自动保存在本机'}
        </span>
        {!draftSaveOk || storageError || replacementBlocked ? <Button size="small" icon={<IconDownload />} onClick={downloadRecovery}>下载草稿副本</Button> : null}
        {stage !== 'styles' ? <Button size="small" disabled={saving || (stage === 'content' ? !article?.markdown : !hasWechatDraft(styled))}
          onClick={() => saveBackup(stage === 'content' ? 'content' : 'layout')}>{stage === 'content' ? '保存内容稿备份' : '保存排版稿备份'}</Button> : null}
        <Button size="small" theme="borderless" icon={<IconListView />} onClick={() => setBackupsOpen(true)}>查看备份</Button>
      </div>
    </div>
    {storageError ? <p className="news-input-error" role="alert">{storageError}</p> : null}
    {contentRestoreBlocked && pendingContent ? <div className="wechat-workflow-notice" role="alert">
      内容稿已有更新或旧回写缺少版本记录。已保留本机内容稿，可将旧稿另存为副本。
      <Button size="small" onClick={recoverContentCopy}>将旧稿恢复为副本</Button>
      <Button size="small" onClick={downloadRecovery}>下载草稿副本</Button>
    </div> : null}
    {stage !== 'content' && confirmed && !contentCurrent ? <p className="wechat-workflow-notice" role="status">内容稿已修改，现有排版稿仍保留。重新确认内容后可生成新版排版。</p> : null}
    {stage === 'content' && layoutDirty ? <p className="wechat-workflow-notice" role="status">排版稿有未回写的文字改动。 <Button size="small" onClick={syncLayoutToContent}>同步回内容稿</Button></p> : null}
    {(writerOpened || needWriter) && <div hidden={stage !== 'content'}><React.Suspense fallback={<p role="status">正在加载内容稿…</p>}>
      <Writer currentUser={currentUser} workspaceId={workspaceId} initialChannelKey="wechat_article" onOpenComposer={confirmContent}
        onTransfer={onTransfer ? transferContent : undefined}
        activityIntent={session.activityIntent}
        draftStorageKey={contentKey} snapshotHandle={snapshotHandle} onDraftSaved={onContentSaved} onArticleChange={onArticleChange} onBusyChange={onBusyChange}
        restoredArticle={restoredArticle} onRestoreConflict={blockContentRestore} initialDraft={initialContentDraft} />
      {session.activityIntent && <ConsumeActivityIntent version={session.version} onConsume={consumeActivityIntent} />}
    </React.Suspense></div>}
    {confirmed ? <div hidden={stage !== 'styles'}><WechatLayoutPanel headers={scopeHeaders} confirmed={confirmed} current={contentCurrent}
      active={stage === 'styles'} existing={styled} storageKey={stateKey} onBack={openContentStage} onApply={applyLayout} onSaveContent={() => saveBackup('content')} /></div> : null}
    {composer !== null ? <div className={`wechat-split-stage${splitView ? ' is-split' : ''}`} hidden={stage !== 'styled'}>
      {splitView && stage === 'styled' ? <ContentReference confirmed={confirmed} /> : null}
      <div className="wechat-split-composer" onInputCapture={event => {
        if (event.target.isContentEditable) activeLayoutInput.current = event.target;
      }} onBlurCapture={() => { activeLayoutInput.current = null; }}><React.Suspense fallback={<p role="status">正在加载排版稿…</p>}>
        <RestoredLayoutDraft.Provider value={!pendingLayout}>
          <Composer key={composer} currentUser={currentUser} workspaceId={workspaceId} initialArticle={styled}
            active={stage === 'styled'} onSnapshotChange={onSnapshotChange} draftStorageKey={draftKey} guidedDraftState={guidedDraftState} draftSaveHandle={layoutSaveHandle}
            guided onDraftSaved={onDraftSaved} onTransfer={onTransfer} />
        </RestoredLayoutDraft.Provider>
      </React.Suspense></div>
    </div> : null}
    <div className="wechat-local-recovery">
      {hasPreviousLayout ? <Button size="small" theme="borderless"
        onClick={restoreLocal}>恢复上一份排版草稿</Button> : null}
    </div>
    {mergeConflict ? <Modal visible lockBackground
      title={mergeConflict.kind === 'photos' ? '选择冲突配图的版本' : '选择冲突段落的版本'}
      onCancel={() => setMergeConflict(null)} footer={<>
      <Button onClick={() => setMergeConflict(null)}>先不合并</Button>
      <Button type="primary" disabled={mergeConflict.conflicts.some(({ uid }) => !mergeChoices[uid])} onClick={() => {
        if (mergeConflict.apply(mergeChoices)) setMergeConflict(null);
      }}>按所选版本合并</Button>
    </>}>
      {mergeConflict.conflicts.map(({ uid, content, layout }, index) => <fieldset key={uid}>
        <legend>{mergeConflict.kind === 'photos' ? '冲突配图' : '冲突段落'} {index + 1}</legend>
        {[['content', '内容稿', content], ['layout', '排版稿', layout]].map(([side, label, value]) => <label key={side}
          style={{ display: 'block', marginBlock: 8 }}>
          <input type="radio" name={`wechat-conflict-${uid}`} checked={mergeChoices[uid] === side}
            onChange={() => setMergeChoices(previous => ({ ...previous, [uid]: side }))} /> {label}
          <span style={{ display: 'block', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {value === null ? (mergeConflict.kind === 'photos' ? '（此图已删除）' : '（此段已删除）') : value || '（此段为空）'}
          </span>
        </label>)}
      </fieldset>)}
    </Modal> : null}
    {backupsOpen ? <WechatDraftBackups headers={scopeHeaders} onClose={() => setBackupsOpen(false)} onRestore={restore} /> : null}
    </>}
  </div>;
}
