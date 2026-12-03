import ComposerCardAction from './wechat/ComposerCardAction';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { changedCreationReceipt, createClientRequestId } from './utils/clientRequestId';
import { parseRecordId } from './utils/recordId';
import { PREVIEW_IMG, isPlaceholderImage } from './wechat/imagePlaceholders';
import { pickerPhoto, photoCardContent } from './wechat/pickerPhoto';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import { copyText } from './utils/clipboard';
import { layoutToMarkdown } from './utils/wechatWorkflow';
import DOMPurify from 'dompurify';
import { Layout, Button, Input, Modal, Toast, Typography, Empty } from './ui';
import { getAll as getTransferAll, subscribe as subscribeTransfer } from './services/transferStore';
import { request } from './services/request';
import {
  listCompositions, saveComposition, getComposition, updateComposition, deleteComposition,
  isArchiveChangedError, isArchiveLimitError, getArchiveLimitFromError,
} from './services/wechatCompositionService';
import { THEME_PRESETS, BUILTIN_BLOCKS_BY_ID, applyBlock } from './wechat/themes';
import { copyWechatRichText, renderClipboardArticle } from './wechat/wechatExport';
import { useNewsImageDownload } from './wechat/useNewsImageDownload';
import { missingRequiredFields } from './utils/wechatRequiredFields';
import CanvasEditor from './wechat/CanvasEditor';
import ComposerToolRail from './wechat/ComposerToolRail';
import AlbumPanel from './wechat/AlbumPanel';
import FavoritesPanel from './wechat/FavoritesPanel';
import ImportPreviewModal from './wechat/ImportPreviewModal';
import ImageEditorModal from './wechat/ImageEditorModal';
import ArticlePreviewModal from './wechat/ArticlePreviewModal';
import RawImagesModal from './wechat/RawImagesModal';
import { listFavorites, addFavorite, removeFavorite } from './services/favoritesService';
import { makeUid, markdownToDoc, docToHtml, docToPlainText, createHistory, sanitizeRawHtml, sanitizeParaHtml, replaceRawPhotoSrc, listRawPhotos, listRawPhotoGroups, unproxyWeChatImages, dequoteWeChatCssUrls } from './wechat/docModel';
import { ARTICLE_TEMPLATES, extractPlaceholders } from './wechat/articleTemplates';
import TemplatePanel from './wechat/TemplatePanel';
import PhotoPickerModal from './wechat/PhotoPickerModal';
import AIImageFillModal from './wechat/AIImageFillModal';
import { autoTagThemeColors, detectThemePrimary } from './wechat/themeColor';
import { replaceBlockStyle, replacementError } from './wechat/styleReplacement';
import { GALLERY_STYLES_BY_ID, galleryStyleHtml } from './wechat/galleryStyles';
import { isObservedGallery, observedGalleryHtml } from './wechat/observedGallery';
import { imageRunForUid } from './wechat/imageGroups';
import { createManualDraftEditor, useManualCompositionDrafts } from './useManualCompositionDrafts';
import { wechatDraftKey, hasWechatDraft, compositionBackupKind, compositionName, ARCHIVE_NAME_LIMIT, readDraftSnapshot, removeDraftSnapshot } from './utils/wechatDraftState';
import { articleBodyMarkdown } from './utils/newsArticle';
import { MAX_WECHAT_GROUP_PHOTOS } from './utils/newsImageGroups';
import useWechatDraftRecovery from './useWechatDraftRecovery';
import { IconSparkleAI, IconEditStroked, IconTrash } from './ui/icons';
import './wechat/composer.css';
import './wechat/canvas.css';

const { Header, Content } = Layout;
const { Text } = Typography;

const DEFAULT_THEME_KEY = 'minimal';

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
    ...(row.type === 'imageGroup' ? { slots: row.slots, galleryKind: row.galleryKind, occurrenceSlots: row.occurrenceSlots,
      sourceImages: row.sourceImages, sourceTitle: row.sourceTitle, sourceAccount: row.sourceAccount,
      articleId: row.articleId, revisionId: row.revisionId } : {}),
  };
}

// 存档记录里的 updatedAt（ISO 字符串）→ 列表展示用的本地时间短格式；解析失败原样兜底
function formatArchiveTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16).replace('T', ' ');
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 新建/首次保存未命名推文时的默认文件名（带创建时刻，便于在文件管理器里区分）
function defaultFileName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `未命名推文 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// The workspace confirms imports before mounting; reading initial state has no side effects.
function buildInitialState(stored, imported) {
  const draft = stored || {};
  const hasImport = !!(imported && (Array.isArray(imported.doc) || imported.title || imported.markdown));
  const input = hasImport ? imported : draft;
  const themeKey = input.themeKey || DEFAULT_THEME_KEY;
  const blockConfig = (input.blockConfig && typeof input.blockConfig === 'object') ? input.blockConfig : null;
  const effective = blockConfig || THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY];

  // 文档来源优先级：矩阵导入 markdown > v3 草稿 doc > 旧草稿 markdown（一次性转块）> 空文档
  let doc = null;
  if (hasImport && Array.isArray(imported.doc)) {
    doc = imported.doc;
  } else if (hasImport && imported.markdown) {
    doc = markdownToDoc(articleBodyMarkdown(imported.markdown, imported.title), { blockConfig: effective });
  } else if (Array.isArray(draft.doc) && draft.doc.length) {
    doc = draft.doc;
  } else if (draft.markdown) {
    doc = markdownToDoc(draft.markdown, { blockConfig: effective });
  }
  const title = hasImport ? imported.title || '' : draft.title || '';
  const digest = input.digest || '';
  // 排版稿快照通常不带封面/作者/公众号名；不能因此把草稿里已填的 meta 清空。
  const meta = (hasImport && imported.meta && typeof imported.meta === 'object' ? imported.meta : null)
    || (draft.meta && typeof draft.meta === 'object' ? draft.meta : {});
  const finalDoc = doc || [];
  const draftId = parseRecordId(draft.openId);
  const hasBody = finalDoc.length > 0 || Boolean(title.trim() || digest.trim());
  // Older local snapshots don't record whether the server has this text. Recover them as a copy.
  const pendingCreation = !hasImport && typeof draft.pendingCreation?.id === 'string' && typeof draft.pendingCreation.name === 'string'
    ? draft.pendingCreation : null;
  const recover = !hasImport && (pendingCreation || draft.dirty === true || (hasBody && (!draftId || draft.v < 5)));
  const view = hasImport || recover ? 'editor' : 'manager';
  return {
    title,
    digest,
    meta: {
      wxName: meta.wxName || '',
      author: meta.author || '',
      publishTime: meta.publishTime || '',
      coverBig: meta.coverBig || '',
      coverSmall: meta.coverSmall || '',
    },
    doc: finalDoc,
    themeKey,
    blockConfig,
    sourceDocument: input.sourceDocument || null,
    imported: hasImport,
    view,
    pendingCreation,
    file: recover && !pendingCreation && draftId && draft.v >= 5
      ? { id: draftId, name: draft.openName || '', revision: parseRecordId(draft.revision) } : null,
    dirty: view === 'editor',
  };
}

function WechatComposer({ currentUser, workspaceId, initialArticle = null, active = true, onSnapshotChange, guided = false,
  draftStorageKey = null, onStartAiWorkflow, onDraftSaved, recoveryDraftKey, onOpenContentDraft, onRemoveContentDraft, preferLibrary = false }) {
  const scopeHeaders = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const DRAFT_KEY = draftStorageKey || wechatDraftKey(currentUser?.id, workspaceId);
  const [creationOpen, setCreationOpen] = React.useState(false);
  const [legacyAvailable, setLegacyAvailable] = React.useState(() => {
    try { return !guided && hasWechatDraft(readDraftSnapshot('wechat-composer-draft').draft); } catch { return false; }
  });
  const [manualEditor] = React.useState(() => guided ? null : createManualDraftEditor(DRAFT_KEY));
  const [initial] = React.useState(() => buildInitialState(
    (manualEditor?.initial || readDraftSnapshot(DRAFT_KEY)).draft, initialArticle));
  const [title, setTitle] = React.useState(initial.title);
  const [digest, setDigest] = React.useState(initial.digest);
  const [sourceDocument, setSourceDocument] = React.useState(initial.sourceDocument);
  // 推文预览元信息：公众号名/作者/时间 + 大小图封面（仅用于「推文预览」的文章页与卡片，不进正文）
  const [previewMeta, setPreviewMeta] = React.useState(initial.meta);
  const [articlePreviewOpen, setArticlePreviewOpen] = React.useState(false);
  const [rawImagesUid, setRawImagesUid] = React.useState(null); // 「本块图片」列表弹层目标块 uid
  const setMetaField = React.useCallback((field, val) => setPreviewMeta((m) => ({ ...m, [field]: val })), []);
  // 主题模板 UI 已移除：themeKey 仅作为 blockConfig 未自定义时的预设兜底键保留（草稿兼容）。
  // setThemeKey 平时不用（没有主题选择 UI），仅供"载入存档"时按存档记录的 themeKey 恢复兜底预设。
  const [themeKey, setThemeKey] = React.useState(initial.themeKey);
  // 样式块自选：blockConfig=null 表示跟随主题预设；一旦在样式库里挑过块即转为自定义配置
  const [blockConfig, setBlockConfig] = React.useState(initial.blockConfig);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [stationItemsRaw, setStationItemsRaw] = React.useState(() => getTransferAll());
  const isMobile = useMaxWidth(768);

  // ── 画布文档（v3 编辑主源）────────────────────────────────
  const [doc, setDoc] = React.useState(initial.doc);
  const [selectedUid, setSelectedUid] = React.useState(null);
  const canvasApiRef = React.useRef(null); // CanvasEditor 命令式句柄（insertIntoRawCaret 容器内嵌套插入）
  const HISTORY_KEY = DRAFT_KEY ? `${DRAFT_KEY}:history` : null;
  const historyRef = React.useRef(null);
  if (!historyRef.current) {
    historyRef.current = createHistory(initial.doc);
    // 刷新/切列表后恢复画布撤销栈（只认最后一张快照与当前 doc 完全一致的旧历史，避免错位撤销）。
    try {
      const saved = HISTORY_KEY ? JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null') : null;
      if (saved && Array.isArray(saved.stack) && saved.stack.length > 1
        && JSON.stringify(saved.stack[saved.stack.length - 1]) === JSON.stringify(initial.doc)) historyRef.current.restore(saved);
    } catch (e) { /* 历史损坏/隐私模式：从空历史开始 */ }
  }
  const [historyTick, setHistoryTick] = React.useState(0); // 撤销/重做按钮禁用态的重渲信号
  void historyTick;
  React.useEffect(() => {
    if (!HISTORY_KEY) return undefined;
    const timer = setTimeout(() => {
      try {
        const payload = JSON.stringify(historyRef.current.snapshot(10));
        if (payload.length < 2 * 1024 * 1024) localStorage.setItem(HISTORY_KEY, payload);
      } catch (e) { /* 配额/隐私模式：撤销栈不持久化，不影响编辑 */ }
    }, 600);
    return () => clearTimeout(timer);
  }, [doc, historyTick, HISTORY_KEY]);
  const [replaceTarget, setReplaceTarget] = React.useState(null); // 换样式模式：目标块 uid
  const [pendingStyle, setPendingStyle] = React.useState(null);
  // 中转站选图目标：null=插新图块；uid 字符串=给 imageCard 块换图；{uid, imgIndex}=替换 raw 块内第 N 张图
  const [pickerTarget, setPickerTarget] = React.useState(null);

  const applyDocChange = React.useCallback((nextDoc, opts) => {
    setDoc(nextDoc);
    if (!opts || !opts.transient) {
      historyRef.current.push(nextDoc);
      setHistoryTick((t) => t + 1);
    }
  }, []);

  // ── 推文模板：套用 / 追加 / AI 填充 ──────────────────────────
  const [aiImageOpen, setAiImageOpen] = React.useState(false);

  // 画布中的占位图槽位：imageCard 且 src 是 data: 占位 SVG；语义取 caption「占位图：X」的 X
  const placeholderImageSlots = React.useMemo(() => (doc || [])
    .filter((b) => b.kind === 'styled' && b.type === 'imageCard' && isPlaceholderImage(b.src))
    .map((b) => ({ uid: b.uid, semantic: String(b.caption || '占位图').replace(/^占位图[：:]\s*/, '') || '配图' })), [doc]);

  const handleApplyImagePicks = React.useCallback((picks) => {
    if (!picks.length) return;
    const byUid = new Map(picks.map(({ uid, item }) => [uid, item]));
    let replaced = 0;
    const next = (docRef.current || []).map((b) => {
      const item = byUid.get(b.uid);
      if (!item || b.type !== 'imageCard' || !isPlaceholderImage(b.src)) return b;
      replaced++;
      return { ...b, altText: undefined, originalImageSrc: undefined, ...photoCardContent(item) };
    });
    if (!replaced) return;
    applyDocChange(next);
    Toast.success(`已替换 ${replaced} 张占位图（图注同步为照片描述）`);
  }, [applyDocChange]);

  const [appliedTemplateKey, setAppliedTemplateKey] = React.useState(null);
  const [aiBusy, setAiBusy] = React.useState(false);
  const [aiBrief, setAiBrief] = React.useState('');

  const blocksFromTemplate = React.useCallback((tpl) => markdownToDoc(tpl.markdown, { blockConfig }), [blockConfig]);

  const handleApplyTemplate = React.useCallback((tpl) => {
    // 与 docHasContent 同口径：styled 块（标题/引用/图片卡）只有 content/src，没有 html
    const hasContent = (doc || []).some((b) => ((b.kind === 'para' || b.kind === 'raw') ? String(b.html || '').trim() : (b.content || b.src)));
    if (hasContent && !window.confirm(`用模板「${tpl.name}」替换整个画布？当前内容将丢失（可撤销一次）。`)) return;
    const newBlocks = blocksFromTemplate(tpl);
    {

      applyDocChange(newBlocks);
      setTitle(tpl.titleTemplate || '');
      setDigest(tpl.digestTemplate || '');
    }
    setAppliedTemplateKey(tpl.key);
    Toast.success(`已套用模板「${tpl.name}」，占位文等待填充`);
  }, [doc, applyDocChange, blocksFromTemplate]);

  const handleAppendTemplate = React.useCallback((tpl) => {
    applyDocChange([...(doc || []), ...blocksFromTemplate(tpl)]);
    setAppliedTemplateKey(tpl.key);
    Toast.success(`已追加模板「${tpl.name}」`);
  }, [doc, applyDocChange, blocksFromTemplate]);

  // 画布 + 标题摘要里现存的占位符（供面板展示与 AI 填充目标）
  const docPlaceholderText = React.useMemo(() => {
    const parts = [title || '', digest || ''];
    (doc || []).forEach((b) => {
      // styled 块的占位符在 content/caption 里，para/raw 在 html 里，三处都要扫
      parts.push(String(b.html || ''), String(b.content || ''), String(b.caption || ''));
    });
    return parts.join('\n');
  }, [doc, title, digest]);

  // AI 生成期间用户可能继续编辑：应用结果时读最新值，避免旧闭包覆盖新输入
  const docRef = React.useRef(doc);
  const titleRef = React.useRef(title);
  const digestRef = React.useRef(digest);
  React.useEffect(() => { docRef.current = doc; }, [doc]);
  React.useEffect(() => { titleRef.current = title; }, [title]);
  React.useEffect(() => { digestRef.current = digest; }, [digest]);

  const escapeReKey = (k) => String(k).replace(/[|.*+?^${}()|[\]\\]/g, '\\$&');

  const escapeHtmlLite = (t) => String(t == null ? '' : t)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fillTextToHtml = (t) => escapeHtmlLite(t).replace(/\n/g, '<br>');

  const handleAiFill = React.useCallback(async () => {
    const keys = extractPlaceholders(docPlaceholderText);
    if (!aiBrief.trim() && !keys.length) {
      Toast.warning('请先填写活动简报，或套用一个模板');
      return;
    }
    setAiBusy(true);
    try {
      const slots = (keys.length ? keys : extractPlaceholders(
        (ARTICLE_TEMPLATES.find((t) => t.key === appliedTemplateKey) || ARTICLE_TEMPLATES[0]).markdown
      )).map((key) => ({ key, label: key }));
      const resp = await request('/api/wechat-compositions/ai-fill', { headers: scopeHeaders,
        method: 'POST',
        data: { slots, brief: aiBrief.trim(), titleHint: titleRef.current || '' },
      });
      const values = (resp && resp.values) || {};
      const filled = Object.keys(values);
      if (!filled.length) {
        Toast.info('AI 未返回可填充的内容，请补充简报后重试');
        return;
      }
      const alt = filled.map((k) => escapeReKey(k)).join('|');
      const phRe = new RegExp(`\\{\\{(?:${alt})\\}\\}`, 'g');
      const subPlaceholders = (text) => String(text || '').replace(phRe, (m0) => fillTextToHtml(values[m0.slice(2, -2)] || m0));
      const subPlain = (text) => String(text || '').replace(phRe, (m0) => (values[m0.slice(2, -2)] || m0));
      // 三字段都替换；不先用 test() 判断（全局正则 lastIndex 会跨块残留导致漏替换）
      const nextBlocks = (docRef.current || []).map((b) => {
        const html = b.html != null ? subPlaceholders(b.html) : b.html;
        const content = b.content != null ? subPlain(b.content) : b.content;
        const caption = b.caption != null ? subPlain(b.caption) : b.caption;
        return (html === b.html && content === b.content && caption === b.caption) ? b : { ...b, html, content, caption };
      });
      applyDocChange(nextBlocks);
      let nextTitle = subPlain(titleRef.current || '');
      let nextDigest = subPlain(digestRef.current || '');
      if (resp.title) nextTitle = resp.title;
      if (resp.digest) nextDigest = resp.digest;
      setTitle(String(nextTitle).slice(0, TITLE_LIMIT));
      setDigest(String(nextDigest).slice(0, DIGEST_LIMIT));
      Toast.success(`AI 已填充 ${filled.length} 处占位文${resp.title ? '，标题摘要同步更新' : ''}`);
    } catch (e) {
      console.error('[WechatComposer] ai-fill failed', e);
      Toast.error(`AI 填充失败：${e?.message || '请稍后重试'}`);
    } finally {
      setAiBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiBrief, appliedTemplateKey, docPlaceholderText, applyDocChange]);


  const handleUndo = React.useCallback(() => {
    const prev = historyRef.current.undo();
    if (prev) { setDoc(prev); setSelectedUid(null); setHistoryTick((t) => t + 1); }
  }, []);

  const handleRedo = React.useCallback(() => {
    const next = historyRef.current.redo();
    if (next) { setDoc(next); setSelectedUid(null); setHistoryTick((t) => t + 1); }
  }, []);

  // ⌘S 保存当前文件（含输入框内触发，拦掉浏览器保存网页对话框）；⌘Z / ⌘⇧Z 撤销/重做
  // （画布不拦截，父级统一处理；输入场景交还浏览器原生撤销）。saveOpen/view 用 ref 读最新值避免闭包过期。
  React.useEffect(() => {
    const onKey = (e) => {
      if (!active) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (viewRef.current === 'editor' && saveOpenRef.current) saveOpenRef.current();
        return;
      }
      if (!mod || e.key.toLowerCase() !== 'z') return;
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

  // ── 用户收藏（一用户一收藏，样式块+照片两类）────────────────
  const [styleFavs, setStyleFavs] = React.useState([]);
  const [photoFavs, setPhotoFavs] = React.useState([]);
  // 加载失败必须显式标记，否则空态与"加载失败"无法区分——用户会误以为收藏丢了
  const [favError, setFavError] = React.useState(false);

  const [snippetFavs, setSnippetFavs] = React.useState([]); // 框选收藏的元素片段

  const loadFavorites = React.useCallback(async () => {
    try {
      const resp = await listFavorites(undefined, scopeHeaders);
      const rows = Array.isArray(resp && resp.favorites) ? resp.favorites : [];
      setStyleFavs(rows.filter((r) => r.kind === 'styleBlock'));
      setPhotoFavs(rows.filter((r) => r.kind === 'photo'));
      setSnippetFavs(rows.filter((r) => r.kind === 'snippet'));
      setFavError(false);
    } catch (e) {
      console.error('[WechatComposer] load favorites failed', e);
      setFavError(true);
    }
  }, [scopeHeaders]);

  // 进页即拉：草稿可能引用"仅存在于收藏快照"的样式块（原 db 块已删），blocksById 需要快照兜底
  React.useEffect(() => { loadFavorites(); }, [loadFavorites]);

  const favoriteBlockKeys = React.useMemo(() => new Set(styleFavs.map((f) => f.refKey)), [styleFavs]);
  const favoritePhotoKeys = React.useMemo(() => new Set(photoFavs.map((f) => String(f.refKey))), [photoFavs]);
  const [myBlocks, setMyBlocks] = React.useState([]); // 后端保存的"我的样式库"
  const [myBlocksLoaded, setMyBlocksLoaded] = React.useState(false);
  const [reproduceUrl, setReproduceUrl] = React.useState('');
  const [importing, setImporting] = React.useState(false);
  const [importResult, setImportResult] = React.useState(null); // 画布非空时的"替换/追加"确认弹层数据
  const [previewGen, setPreviewGen] = React.useState(false);     // 手机预览：生成中
  const [previewInfo, setPreviewInfo] = React.useState(null);    // { url, qrSvg } | null，非空显示二维码弹层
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

  // ── 推文文件管理器 ────────────────────────────────────────────
  // view=manager：文件列表（新建/打开/重命名/复制/删除）；view=editor：画布编辑当前文件。
  // openId=当前编辑的服务端文件 id（null=尚未保存的新推文）；dirty=自上次保存/载入后有改动。
  // 文件列表复用上面的 archiveList* 状态（就是 /api/wechat-compositions 的列表）。
  const [view, setView] = React.useState(preferLibrary ? 'manager' : initial.view);
  const [parkedManual, setParkedManual] = React.useState(() => preferLibrary && initial.view === 'editor');
  const recovery = useWechatDraftRecovery(view === 'manager' ? recoveryDraftKey : null, onOpenContentDraft, onRemoveContentDraft, scopeHeaders);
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
  const currentContent = React.useRef(archiveContent);
  React.useLayoutEffect(() => { currentContent.current = archiveContent; }, [archiveContent]);
  // 全局属性写回 blockConfig（body/accent/page）——一改即转为自定义配置，随草稿/文件持久化。
  // patch 是 {body?,accent?,page?} 顶层片段（body/page 传 null=复位默认）；ComposerToolRail 已合好子对象。
  const handleGlobalProps = React.useCallback((patch) => {
    setBlockConfig({ ...effectiveConfig, ...patch });
  }, [effectiveConfig]);
  // 页面级样式（背景/左右留白）→ 画布内联样式对象（导出侧走 docModel.computePageStyleString）
  const pageStyle = React.useMemo(() => {
    const p = effectiveConfig.page || {};
    const st = {};
    if (/^#[0-9a-fA-F]{6}$/.test(String(p.bg || ''))) st.backgroundColor = p.bg;
    if (p.paddingX != null && Number(p.paddingX) > 0) { st.paddingLeft = `${Number(p.paddingX)}px`; st.paddingRight = `${Number(p.paddingX)}px`; }
    return Object.keys(st).length ? st : null;
  }, [effectiveConfig.page]);
  const blocksById = React.useMemo(() => {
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

  const renderOptions = React.useMemo(() => ({
    blocksById, globalAccent: effectiveConfig.accent, body: effectiveConfig.body, page: effectiveConfig.page,
  }), [blocksById, effectiveConfig.accent, effectiveConfig.body, effectiveConfig.page]);

  // 收藏面板里的多块排版使用正式导出链渲染，确保插入前看到的文字、图片、间距和主题效果
  // 与画布/公众号复制结果一致；docToHtml 末端自带 DOMPurify 清洗。
  const renderSnippetPreview = React.useCallback((favorite) => {
    const blocks = favorite && favorite.payload && Array.isArray(favorite.payload.blocks)
      ? favorite.payload.blocks
      : [];
    if (!blocks.length) return '<span style="color:#999;font-size:12px">收藏内容为空</span>';
    try {
      return docToHtml(blocks, renderOptions).html;
    } catch (e) {
      return '<span style="color:#999;font-size:12px">预览失败</span>';
    }
  }, [renderOptions]);

  // 推文预览的正文：与复制/手机预览同源的 docToHtml（保留代理背景图，composer 内正常加载）；仅弹层开着时算
  const [previewOutput, setPreviewOutput] = React.useState('article');
  const previewBodyHtml = React.useMemo(() => {
    if (!articlePreviewOpen) return '';
    try {
      const render = previewOutput === 'clipboard' ? renderClipboardArticle : docToHtml;
      return render(doc, renderOptions).html;
    } catch (e) {
      return '';
    }
  }, [articlePreviewOpen, previewOutput, doc, renderOptions]);

  // 「本块图片」列表：按 svg 分组，供叠层图逐张替换/编辑
  const rawImagesGroups = React.useMemo(() => {
    if (!rawImagesUid) return [];
    const b = doc.find((x) => x.uid === rawImagesUid);
    return b ? listRawPhotoGroups(b.html || '') : [];
  }, [rawImagesUid, doc]);

  const loadMyBlocks = React.useCallback(async () => {
    try {
      const resp = await request('/api/wechat-style/blocks', { headers: scopeHeaders, method: 'GET' });
      const rows = Array.isArray(resp && resp.blocks) ? resp.blocks : (Array.isArray(resp) ? resp : []);
      setMyBlocks(rows.map(normalizeDbBlock));
      setMyBlocksLoaded(true);
    } catch (e) {
      console.error('[WechatComposer] load my blocks failed', e);
    }
  }, [scopeHeaders]);

  // Load saved styles when the library is available, or when the document references them.
  React.useEffect(() => {
    if (!active || view !== 'editor' || myBlocksLoaded) return undefined;
    const usesDbBlock = doc.some(block => String(block.blockId || '').startsWith('db-'))
      || (blockConfig && Object.values(blockConfig).some((v) => typeof v === 'string' && v.startsWith('db-')));
    const desktop = window.matchMedia('(min-width: 969px)');
    if (desktop.matches || libraryOpen || usesDbBlock) {
      loadMyBlocks();
      return undefined;
    }
    const onDesktop = event => { if (event.matches) loadMyBlocks(); };
    desktop.addEventListener('change', onDesktop);
    return () => desktop.removeEventListener('change', onDesktop);
  }, [active, view, libraryOpen, blockConfig, doc, myBlocksLoaded, loadMyBlocks]);


  React.useEffect(() => {
    if (initial.imported && !guided) Toast.success('已导入公众号草稿');
    // 只在挂载时触发一次；initial 本身不随渲染变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 窄屏样式抽屉是最上层 fixed 面板：支持 Esc 关闭，避免只能靠“应用样式”才能退出。
  React.useEffect(() => {
    if (!libraryOpen) return undefined;
    const onKeyDown = event => { if (event.key === 'Escape') setLibraryOpen(false); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [libraryOpen]);

  // 实时镜像中转站：从相册新存入的照片立即能在插图选择器里点选
  React.useEffect(() => subscribeTransfer((items) => setStationItemsRaw(items)), []);
  const stationItems = React.useMemo(() => stationItemsRaw.map(photo => pickerPhoto(photo)).filter(Boolean), [stationItemsRaw]);

  // 编辑器改动即标脏（供"保存/离开确认"判断）。整批程序化装载（载入文件/新建/复位）由 loadingRef 跳过；
  // 首帧也跳过（loadingRef 初值 true），避免挂载即被标脏。一次载入会同步 setTitle/setDoc 等多个 state，
  // React 批处理合并成一次副作用触发，消费一次 loadingRef 即可。
  React.useEffect(() => {
    if (loadingRef.current) { loadingRef.current = false; return; }
    setDirty(true);
  }, [archiveContent]);

  const writeLocalDraft = React.useCallback((attempt, edited) => {
    if (!DRAFT_KEY || view !== 'editor') return;
    try {
      const draft = { ...archiveContent, blockConfig, v: 5, openId, openName, revision: file?.revision, dirty: edited,
        ...(attempt ? { pendingCreation: attempt } : {}) };
      if (manualEditor) manualEditor.save(draft);
      else localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      setLocalSaveFailed(false);
      onDraftSaved?.(true);
    } catch { setLocalSaveFailed(true); onDraftSaved?.(false); }
  }, [DRAFT_KEY, manualEditor, view, archiveContent, blockConfig, openId, openName, file?.revision, onDraftSaved]);
  React.useEffect(() => { writeLocalDraft(pendingCreation, dirty); }, [writeLocalDraft, pendingCreation, dirty]);
  React.useEffect(() => {
    onSnapshotChange?.({ title, digest, doc, meta: previewMeta, blockConfig: effectiveConfig, themeKey, sourceDocument });
  }, [onSnapshotChange, title, digest, doc, previewMeta, effectiveConfig, themeKey, sourceDocument]);

  // 在画布中插入一个新块：有选中块插其后，否则追加末尾；返回新块 uid
  const insertDocBlock = React.useCallback((block) => {
    const withUid = { ...block, uid: makeUid() };
    const next = [...doc];
    const idx = selectedUid ? next.findIndex((b) => b.uid === selectedUid) : -1;
    if (idx >= 0) next.splice(idx + 1, 0, withUid); else next.push(withUid);
    applyDocChange(next);
    setSelectedUid(withUid.uid);
    return withUid.uid;
  }, [doc, selectedUid, applyDocChange]);

  // 中转站选图确认：pickerTarget 按形态分发——对象={uid,imgIndex} 替换 raw 内第 N 图，
  // 字符串=imageCard 换图，null=插入新图片卡块
  const insertPhoto = React.useCallback((item) => {
    const url = item.fullUrl || item.thumbUrl;
    if (!url) { Toast.warning('该照片缺少可用地址'); return; }
    if (pickerTarget && typeof pickerTarget === 'object' && pickerTarget.cover) {
      setMetaField(pickerTarget.cover === 'small' ? 'coverSmall' : 'coverBig', url);
      Toast.success('已设置封面');
    } else if (pickerTarget && typeof pickerTarget === 'object') {
      const { uid, imgIndex } = pickerTarget;
      const next = doc.map((b) => (b.uid === uid ? { ...b, html: replaceRawPhotoSrc(b.html || '', imgIndex, url) } : b));
      applyDocChange(next);
      Toast.success('已替换图片');
    } else if (pickerTarget) {
      const next = doc.map((b) => (b.uid === pickerTarget && b.src !== url ? { ...b, src: url, altText: item.altText, originalImageSrc: undefined } : b));
      applyDocChange(next);
      Toast.success('已替换图片');
    } else {
      const imageBlockId = (blockConfig || THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY]).imageCard;
      insertDocBlock({ kind: 'styled', type: 'imageCard', blockId: imageBlockId, ...photoCardContent(item), accent: null });
      Toast.success('已插入图片卡');
    }
    setPickerTarget(null);
    setPickerOpen(false);
  }, [pickerTarget, doc, applyDocChange, blockConfig, themeKey, insertDocBlock, setMetaField]);

  const titleLen = React.useMemo(() => Array.from(String(title || '')).length, [title]);
  const digestLen = React.useMemo(() => Array.from(String(digest || '')).length, [digest]);
  const titleOver = titleLen > TITLE_LIMIT;
  const digestOver = digestLen > DIGEST_LIMIT;

  // ── 样式库交互 ────────────────────────────────────────────────

  const requestStyleReplacement = React.useCallback((uid, id) => {
    const block = docRef.current.find(item => item.uid === uid);
    const style = blocksById[id];
    const error = style?.type === 'imageGroup' ? replaceBlockStyle(docRef.current, uid, style).error : replacementError(block, style);
    if (error) { Toast.warning(error); return; }
    if (block.blockId === id || (style?.type === 'imageGroup' && block.galleryStyle === id)) { Toast.info('已使用此样式'); return; }
    setSelectedUid(uid);
    setPendingStyle({ uid, id });
  }, [blocksById]);

  const confirmStyleReplacement = () => {
    if (!pendingStyle) return;
    const result = replaceBlockStyle(docRef.current, pendingStyle.uid, blocksById[pendingStyle.id]);
    if (result.error) { Toast.warning(result.error); setPendingStyle(null); return; }
    if (result.changed) applyDocChange(result.doc);
    setSelectedUid(pendingStyle.uid);
    setPendingStyle(null);
    setReplaceTarget(null);
    if (isMobile) setLibraryOpen(false);
    Toast.success('已替换样式');
  };

  const replacementPreview = React.useMemo(() => {
    if (!pendingStyle) return '';
    const result = replaceBlockStyle(doc, pendingStyle.uid, blocksById[pendingStyle.id]);
    if (result.error) return '';
    const block = result.doc.find(item => item.uid === pendingStyle.uid);
    const previewDoc = blocksById[pendingStyle.id]?.type === 'imageGroup'
      ? imageRunForUid(result.doc, pendingStyle.uid).items.map(item => item.block) : [block];
    return docToHtml(previewDoc, { blocksById, globalAccent: effectiveConfig.accent, body: effectiveConfig.body }).html;
  }, [pendingStyle, doc, blocksById, effectiveConfig]);

  // 每种类型插入新块时的默认内容
  const DEFAULT_CONTENT = React.useMemo(() => ({
    h2: '在这里输入标题', h3: '在这里输入小标题', body: '在这里输入正文段落', quote: '在这里输入引用内容', signoff: '— 完 —',
  }), []);

  // 把一个样式块渲染成可嵌入容器的 HTML（文字块带默认文案,divider 无内容）。
  // 用 sanitizeRawHtml 清洗（与 raw 块统一口径,RAW_FORBID_TAGS 最全）——插入后本就会再过一次
  // sanitizeRawHtml,源头即用同一函数可消除清洗口径不一致的窗口。
  const renderStyleBlockHtmlForNest = React.useCallback((type, id) => {
    const block = blocksById[id];
    if (!block) return '';
    const raw = type === 'divider'
      ? applyBlock(block, { accent: effectiveConfig.accent })
      : applyBlock(block, { content: DEFAULT_CONTENT[type] || '', accent: effectiveConfig.accent });
    return sanitizeRawHtml(raw);
  }, [blocksById, effectiveConfig.accent, DEFAULT_CONTENT]);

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
    setBlockConfig({ ...effectiveConfig, [type]: id });
    if (type === 'imageCard') {
      // 图片卡需要先选图：打开中转站选择器，选定后按当前配置插入
      setPickerTarget(null);
      setPickerOpen(true);
      return;
    }
    // 容器内嵌套：光标在某个 raw 容器内时，样式元素插到光标处而非新建顶层块
    const nestHtml = renderStyleBlockHtmlForNest(type, id);
    if (nestHtml && canvasApiRef.current && canvasApiRef.current.insertIntoRawCaret(nestHtml)) {
      Toast.success('已插入到容器内');
      return;
    }
    insertDocBlock({
      kind: 'styled', type, blockId: id,
      content: DEFAULT_CONTENT[type] || '', accent: null,
    });
  }, [replaceTarget, selectedUid, requestStyleReplacement, effectiveConfig, insertDocBlock, DEFAULT_CONTENT, renderStyleBlockHtmlForNest]);

  const applyAccent = React.useCallback((hex) => {
    setBlockConfig({ ...effectiveConfig, accent: hex });
  }, [effectiveConfig]);

  // 单块微缩预览：提取块模板来自后端（已服务端清洗），此处再过一遍 DOMPurify 兜底
  const renderBlockPreview = React.useCallback((block) => {
    try {
      if (block.type === 'imageGroup') {
        const source = imageRunForUid(doc, replaceTarget || selectedUid)?.items.map(item => item.block.src).filter(Boolean) || [];
        const count = block.galleryKind === 'carousel' && source.length >= 2 ? source.length : Math.min(block.slots, MAX_WECHAT_GROUP_PHOTOS);
        const images = Array.from({ length: count }, (_, i) => source[i] || PREVIEW_IMG);
        if (isObservedGallery(block)) return sanitizeRawHtml(observedGalleryHtml(images.map((src, i) => ({ src: source[i] || block.sourceImages?.[i] || src })), block));
        return DOMPurify.sanitize(galleryStyleHtml(images.map(src => `<img src="${String(src).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}" style="display:block;width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;" />`), block.id));
      }
      const typeDef = BLOCK_TYPES.find((t) => t.key === block.type);
      const raw = applyBlock(block, {
        content: (typeDef && typeDef.sample) || '示例文本',
        src: PREVIEW_IMG,
        caption: block.type === 'imageCard' ? '图注示例' : '',
        accent: effectiveConfig.accent,
      });
      return DOMPurify.sanitize(raw, { FORBID_TAGS: ['style', 'script', 'iframe'], ADD_ATTR: ['style'] });
    } catch (e) {
      return '<span style="color:#999;font-size:12px">预览失败</span>';
    }
  }, [effectiveConfig.accent, doc, replaceTarget, selectedUid]);

  // ── 全文复现：把别人的推文完整解析成 raw 块导入画布（文字/图片/排版全保留）──────

  // raw 块（整文导入）以 html 论有无内容，与 para 同轨；styled 块看 content/src
  const docHasContent = React.useMemo(
    () => doc.some((b) => ((b.kind === 'para' || b.kind === 'raw') ? String(b.html || '').trim() : (b.content || b.src))),
    [doc]
  );

  const applyImportedArticle = React.useCallback((result, mode) => {
    const rawBlocks = (result && Array.isArray(result.blocks) ? result.blocks : [])
      .map((html) => ({ uid: makeUid(), kind: 'raw', html: sanitizeRawHtml(html) }))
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
    const next = mode === 'append' ? [...doc, ...rawBlocks] : rawBlocks;
    applyDocChange(next);
    setSelectedUid(null);
    if (result.title && !String(title || '').trim()) setTitle(String(result.title).slice(0, TITLE_LIMIT));
    // 采纳原文主色为主题色（替换导入或空画布时）：既让外观保持原样、也让"换主题色"以此为基线。
    // 追加到已有内容时不动用户既有主题色，避免顺带改了原有块的配色。
    if (detectedPrimary && (mode !== 'append' || !docHasContent)) {
      setBlockConfig({ ...effectiveConfig, accent: detectedPrimary });
    }
    setImportResult(null);
    const imgN = rawBlocks.reduce((n, b) => n + ((b.html.match(/<img\b/gi) || []).length), 0);
    Toast.success(`已导入 ${rawBlocks.length} 个内容块${imgN ? `、${imgN} 张图` : ''}${themedCount ? '，已识别主题色，可一键换色' : ''}`);
  }, [doc, applyDocChange, title, docHasContent, effectiveConfig]);

  const handleImportArticle = React.useCallback(async () => {
    const url = reproduceUrl.trim();
    if (!url) { Toast.warning('先粘贴一篇公众号推文链接'); return; }
    // 前置链接检测：非推文链接不发请求，直接给出格式提示（后端还有同规则的二次校验）
    if (!/^https?:\/\/mp\.weixin\.qq\.com\/s([/?#]|$)/.test(url)) {
      Toast.warning('这不是公众号推文链接（应形如 mp.weixin.qq.com/s/…）');
      return;
    }
    setImporting(true);
    try {
      const resp = await request('/api/wechat-style/import-article', { headers: scopeHeaders, method: 'POST', data: { url } });
      const blocks = Array.isArray(resp && resp.blocks) ? resp.blocks : [];
      if (!blocks.length) { Toast.info('这篇推文没有解析到正文内容'); return; }
      setImportResult(resp); // 一律进完整预览层：块级勾选/框选后再导入
    } catch (e) {
      console.error('[WechatComposer] import article failed', e);
      Toast.error(e && e.message ? `复现失败：${String(e.message).slice(0, 100)}` : '复现失败，请稍后重试');
    } finally {
      setImporting(false);
    }
  }, [scopeHeaders, reproduceUrl]);

  const handleDeleteMyBlock = React.useCallback(async (block) => {
    try {
      await request(`/api/wechat-style/blocks/${block.dbId}`, { headers: scopeHeaders, method: 'DELETE' });
      setMyBlocks((prev) => prev.filter((b) => b.id !== block.id));
      // 正在使用被删块的槽位回退到当前主题预设对应块
      setBlockConfig((prev) => {
        if (!prev) return prev;
        const preset = THEME_PRESETS[themeKey] || THEME_PRESETS[DEFAULT_THEME_KEY];
        const next = { ...prev };
        Object.keys(next).forEach((k) => { if (next[k] === block.id) next[k] = preset[k]; });
        return next;
      });
      Toast.success('已从我的样式库删除');
    } catch (e) {
      Toast.error('删除失败');
    }
  }, [scopeHeaders, themeKey]);

  // ── 收藏交互：样式块/照片星标切换（乐观更新，失败回拉全量对账）────
  const toggleStyleFav = React.useCallback(async (block) => {
    const existing = styleFavs.find((f) => f.refKey === block.id);
    try {
      if (existing) {
        setStyleFavs((prev) => prev.filter((f) => f.id !== existing.id));
        await removeFavorite(existing.id, scopeHeaders);
      } else {
        const payload = {
          type: block.type, name: block.name, htmlTemplate: block.htmlTemplate,
          accentEditable: !!block.accentEditable, source: block.source || 'builtin',
        };
        const resp = await addFavorite({ kind: 'styleBlock', refKey: block.id, payload }, scopeHeaders);
        if (resp && resp.favorite) setStyleFavs((prev) => [resp.favorite, ...prev.filter((f) => f.refKey !== block.id)]);
        Toast.success('已收藏');
      }
    } catch (e) {
      console.error('[WechatComposer] toggle style fav failed', e);
      Toast.error('收藏操作失败');
      loadFavorites();
    }
  }, [scopeHeaders, styleFavs, loadFavorites]);

  const togglePhotoFav = React.useCallback(async (photo, next) => {
    const key = String(photo.id);
    const existing = photoFavs.find((f) => String(f.refKey) === key);
    try {
      if (!next && existing) {
        setPhotoFavs((prev) => prev.filter((f) => f.id !== existing.id));
        await removeFavorite(existing.id, scopeHeaders);
      } else if (next && !existing) {
        const resp = await addFavorite({ kind: 'photo', refKey: key, payload: photo }, scopeHeaders);
        if (resp && resp.favorite) setPhotoFavs((prev) => [resp.favorite, ...prev.filter((f) => String(f.refKey) !== key)]);
        Toast.success('已收藏照片');
      }
    } catch (e) {
      console.error('[WechatComposer] toggle photo fav failed', e);
      Toast.error('收藏操作失败');
      loadFavorites();
    }
  }, [scopeHeaders, photoFavs, loadFavorites]);

  const handleRemoveFav = React.useCallback(async (favId) => {
    setStyleFavs((prev) => prev.filter((f) => f.id !== favId));
    setPhotoFavs((prev) => prev.filter((f) => f.id !== favId));
    setSnippetFavs((prev) => prev.filter((f) => f.id !== favId));
    try {
      await removeFavorite(favId, scopeHeaders);
    } catch (e) {
      console.error('[WechatComposer] remove fav failed', e);
      Toast.error('取消收藏失败，请重试');
      loadFavorites();
    }
  }, [scopeHeaders, loadFavorites]);

  // 框选后"收藏选中"：把选中的 DocBlock 数组存为 snippet 收藏（去掉 uid,插入时重新生成）
  const favoriteSelection = React.useCallback(async (blocks) => {
    if (!Array.isArray(blocks) || !blocks.length) return;
    const cleanBlocks = blocks.map(({ uid, ...rest }) => rest); // 剥 uid,再插入时 makeUid
    // 名称取第一个块的文字预览
    const first = blocks[0];
    const nameText = (first.content || first.html || first.caption || '')
      .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 16) || `收藏内容 ${blocks.length} 块`;
    const refKey = `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const resp = await addFavorite({ kind: 'snippet', refKey, payload: { name: nameText, blocks: cleanBlocks } }, scopeHeaders);
      if (resp && resp.favorite) setSnippetFavs((prev) => [resp.favorite, ...prev]);
      Toast.success(`已收藏 ${blocks.length} 个元素`);
    } catch (e) {
      console.error('[WechatComposer] favorite snippet failed', e);
      Toast.error(e && e.message && /413/.test(String(e.message)) ? '选中内容过大，无法收藏' : '收藏失败');
    }
  }, [scopeHeaders]);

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
    const src = which === 'small' ? previewMeta.coverSmall : previewMeta.coverBig;
    if (!src) { Toast.warning('先设置封面图再裁剪'); return; }
    setImgEditTarget({ cover: which, src });
  }, [previewMeta]);

  // 图片编辑完成：把编辑后的 data URL 写回目标图片（封面 / imageCard 换 src / raw 换第 N img 的 src）
  const applyImageEdit = React.useCallback((dataUrl) => {
    if (!imgEditTarget || !dataUrl) { setImgEditTarget(null); return; }
    const { uid, imgIndex, cover } = imgEditTarget;
    if (cover) {
      setMetaField(cover === 'small' ? 'coverSmall' : 'coverBig', dataUrl);
      setImgEditTarget(null);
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

  // 相册/收藏面板照片 → 画布 imageCard 块（不经中转站）
  const insertPanelPhoto = React.useCallback((photo) => {
    const url = (photo && (photo.url || photo.thumbUrl)) || '';
    if (!url) { Toast.warning('该照片缺少可用地址'); return; }
    const imageBlockId = effectiveConfig.imageCard;
    insertDocBlock({
      kind: 'styled', type: 'imageCard', blockId: imageBlockId,
      ...photoCardContent(photo), accent: null,
    });
    Toast.success('已插入图片卡');
  }, [effectiveConfig, insertDocBlock]);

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
    const next = [...doc];
    const idx = Math.max(0, Math.min(Number(insertIndex) || 0, next.length));

    if (payload.kind === 'photo-item') {
      const photo = payload.data;
      const url = photo.url || photo.thumbUrl || '';
      if (!url) return;
      const block = {
        kind: 'styled', type: 'imageCard', blockId: effectiveConfig.imageCard,
        ...photoCardContent(photo), accent: null, uid: makeUid(),
      };
      next.splice(idx, 0, block);
      applyDocChange(next);
      setSelectedUid(block.uid);
      return;
    }

    const data = payload.data;
    if (data.type === 'imageGroup') { Toast.info('请把组图样式拖到一组图片上'); return; }
    if (!data.type || !data.blockId) return;
    const base = {
      kind: 'styled', type: data.type, blockId: data.blockId, accent: null, uid: makeUid(),
    };
    const block = data.type === 'imageCard'
      ? { ...base, src: PREVIEW_IMG, caption: '点击图片从中转站选图' }
      : data.type === 'divider'
        ? base
        : { ...base, content: DEFAULT_CONTENT[data.type] || '' };
    next.splice(idx, 0, block);
    applyDocChange(next);
    setSelectedUid(block.uid);
  }, [doc, applyDocChange, DEFAULT_CONTENT, effectiveConfig, requestStyleReplacement]);

  const handleCopyRich = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    const missing = missingRequiredFields(docToPlainText(doc));
    if (missing.length) { Toast.warning(`请先处理待补项：${missing.join('、')}`); return; }
    try {
      // 画布与复制共用 docToHtml 同源渲染（所见即所得）；标题填在公众号后台标题栏，不进正文
      const { html: wechatHtml, imageCount } = renderClipboardArticle(doc, renderOptions);
      // 复制到公众号:①把 /api/wx-img 代理链还原为原始 mmbiz(代理链仅本站预览用,微信里无效);
      // ②把原版复刻轮播的 SVG 背景图还原成 <img>(微信粘贴会剥 SVG/背景图,否则整组照片丢失);
      // ③把无文字图片容器的 CSS 背景图展平成 <img>——微信粘贴只留 <img> 并自动转存,
      // 展平后设计文的图才能进公众号(代价:丢叠层版式/交互)。手机预览不做这些(仍走代理背景图保真)。
      const exportedImages = (wechatHtml.match(/<img\b/gi) || []).length;
      const blockingProblems = [], advisoryProblems = [];
      if (imageCount > 0 && exportedImages < imageCount) blockingProblems.push(`${imageCount - exportedImages} 张图片未进入复制内容`);
      if (/\{\{[^}]+\}\}/.test(wechatHtml)) blockingProblems.push('仍有未替换的模板占位符');
      if (/<img[^>]*\bsrc=(""|'')/i.test(wechatHtml)) advisoryProblems.push('有图片缺少地址');
      if (/src="data:/i.test(wechatHtml)) advisoryProblems.push('有内嵌 data: 图片，公众号粘贴可能失败');
      if (/src="\/[^/]/.test(wechatHtml)) advisoryProblems.push('有站内相对路径图片，公众号里可能失效');
      if (/src="https?:\/\/(?!mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn|mp\.weixin\.qq\.com)/i.test(wechatHtml)) advisoryProblems.push('有非微信图床的外链图片，公众号可能不转存');
      const copyPrepared = async () => {
        await copyWechatRichText({ html: wechatHtml, plainText: [title, digest, docToPlainText(doc)].filter(Boolean).join('\n\n') });
        Toast.success('已复制正文，去公众号后台粘贴（标题单独填）；背景图已转为图片以便公众号显示/转存');
      };
      if (blockingProblems.length) {
        Modal.confirm({
          title: '导出前检查发现问题', okText: '仍然复制', cancelText: '先修改',
          content: `${blockingProblems.join('；')}。建议先处理后复制，否则公众号里会缺图或出现占位符。`,
          onOk: async () => { try { await copyPrepared(); } catch (e) { Toast.error(e && e.message ? e.message : '复制失败'); } },
        });
        return;
      }
      // 图片地址类问题先提示但不阻断复制（本地上传图/外链图可能仍能由公众号转存）。
      if (advisoryProblems.length) Toast.warning(`导出检查：${advisoryProblems.join('；')}。若公众号里缺图，请先在画布中替换图片。`);
      await copyPrepared();
    } catch (e) {
      console.error('[WechatComposer] copy rich text failed', e);
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [docHasContent, doc, renderOptions, title, digest]);

  // 手机预览：把当前排版渲染成 HTML 存到后端，拿到公开 token，拼成绝对 URL + 二维码，手机扫码即看
  const handleMobilePreview = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    setPreviewGen(true);
    try {
      const { html } = docToHtml(doc, renderOptions);
      const { wxName, author, publishTime } = previewMeta;
      const resp = await request('/api/wechat-preview', { headers: scopeHeaders, method: 'POST', data: { title, digest, html, wxName, author, publishTime } });
      const path = resp && resp.path;
      if (!path) throw new Error('生成预览失败');
      // 绝对 URL 用当前站点 origin 拼（生产 = mamage.wenyuli.site，手机可直达；本地 dev 手机不可达但流程可测）
      const url = `${window.location.origin}${path}`;
      const { makeQrSvg } = await import(/* webpackChunkName: "wechat-preview-qr" */ './wechat/qr');
      setPreviewInfo({ url, qrSvg: makeQrSvg(url, { cellSize: 6, margin: 12 }) });
    } catch (e) {
      console.error('[WechatComposer] mobile preview failed', e);
      Toast.error('手机预览生成失败，请稍后重试；若持续失败请联系管理员');
    } finally {
      setPreviewGen(false);
    }
  }, [scopeHeaders, docHasContent, doc, renderOptions, title, digest, previewMeta]);

  const handleCopyPreviewUrl = React.useCallback(async () => {
    if (!previewInfo) return;
    try {
      await copyText(previewInfo.url);
      Toast.success('已复制预览链接');
    } catch (e) {
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [previewInfo]);

  const [downloadingImages, downloadImages] = useNewsImageDownload();
  const handleDownloadPack = () => {
    const photos = doc.flatMap(block => {
      if (block.type === 'imageCard') return [{ url: isPlaceholderImage(block.src) ? '' : block.src }];
      return block.html ? listRawPhotos(block.html).filter(photo => !isPlaceholderImage(photo.url)) : [];
    });
    return downloadImages(photos, title || 'wechat');
  };

  const handleCopyMarkdown = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    try {
      const markdown = layoutToMarkdown(doc);
      await copyText(markdown ?? docToPlainText(doc));
      Toast.success(markdown === null ? '复杂排版已按纯文本复制' : '已复制 Markdown');
    } catch (e) {
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [docHasContent, doc]);

  // 「复制·SVG 源码版」：保留 SVG 交互(不展平)、图片还原 mmbiz 原链，以纯文本源码复制。
  // 公众号编辑器直接 Ctrl+V 会被粘贴净化剥掉 SVG；需用 135小助手/壹伴 的「编辑源代码」入口
  // 或 F12「Edit as HTML」把这段源码注入 DOM（绕开粘贴净化，免认证）。后台白名单在保存时仍会
  // 对 SVG 二次过滤(去 id/class、图片须素材库链接等)，故本模式主要面向已发布=已合规的全文复现内容。
  const handleCopySvgSource = React.useCallback(async () => {
    if (!docHasContent) { Toast.warning('画布还是空的，先从样式库插入内容'); return; }
    try {
      const missing = missingRequiredFields(docToPlainText(doc));
      if (missing.length) { Toast.warning(`请先处理待补项：${missing.join('、')}`); return; }
      const { html } = docToHtml(doc, renderOptions);
      // 保留 SVG；还原 mmbiz 原链；去掉 url() 引号(公众号白名单:带引号的背景图会被整段过滤)
      const src = dequoteWeChatCssUrls(unproxyWeChatImages(html));
      if (/\{\{[^}]+\}\}/.test(src)) { Toast.warning('仍有未替换的模板占位符，先在画布中补全再复制'); return; }
      await copyText(src);
      Toast.success('已复制 SVG 源码。请用「135小助手/壹伴」的“编辑源代码”入口或 F12“Edit as HTML”粘贴注入（不要直接粘正文）');
    } catch (e) {
      Toast.error(e && e.message ? e.message : '复制失败');
    }
  }, [docHasContent, doc, renderOptions]);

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

  // 把一份文件详情/空白恢复进编辑器：doc/title/digest/blockConfig/themeKey 各走既有受控 state 的 setter。
  // loadingRef 置 true 让 dirty 副作用跳过这一整批程序化变更（否则载入立刻被标脏）。
  // 撤销栈单独处理：直接把 historyRef 换成以载入内容为起点的新历史栈（不走 applyDocChange，
  // 否则会把"载入前的旧文档"押进历史栈，⌘Z 残影回载入前），载入瞬间撤销/重做即禁用态。
  const applyEditorState = React.useCallback((next) => {
    setPendingCreation(next?.pendingCreation || null);
    loadingRef.current = true;
    try { manualEditor?.clear(); } catch { /* Keep any existing recovery copy. */ }
    setParkedManual(false);
    const nextDoc = Array.isArray(next && next.doc) ? next.doc : [];
    const nextBlockConfig = (next && next.blockConfig && typeof next.blockConfig === 'object') ? next.blockConfig : null;
    const nextThemeKey = (next && next.themeKey) || DEFAULT_THEME_KEY;
    setTitle((next && next.title) || '');
    setPreviewMeta(next?.meta || { wxName: '', author: '', publishTime: '', coverBig: '', coverSmall: '' });
    setDigest((next && next.digest) || '');
    setThemeKey(nextThemeKey);
    setBlockConfig(nextBlockConfig);
    setSourceDocument(next?.sourceDocument || null);
    historyRef.current = createHistory(nextDoc);
    setDoc(nextDoc);
    setHistoryTick((t) => t + 1);
    setSelectedUid(null);
    setReplaceTarget(null);
    setPickerTarget(null);
  }, [manualEditor]);

  // 有未保存改动时拦截"离开当前文件"的动作（返回管理器/打开别的文件/新建），弹三选一确认。
  const guardLeave = React.useCallback((proceed) => {
    if (saveLock.current) { Toast.info('推文正在保存，请稍候'); return; }
    if (!dirty && !parkedManual) { proceed(); return; }
    setLeavePrompt({ proceed });
  }, [dirty, parkedManual]);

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
    applyEditorState(restored);
    manualEditor.select(saved);
    setFile(restored.file);
    setDirty(true);
    setView('editor');
  });

  const discardManualDraft = item => Modal.confirm({ title: '删除本机排版草稿？', content: item.name, okText: '删除',
    onOk: () => {
      try {
        if (!removeDraftSnapshot(item.manual)) Toast.info('本机草稿已有变化，请重新核对');
      } catch { Toast.error('暂时无法删除本机草稿'); }
      manualLibrary.refresh();
    },
  });

  const openFileById = React.useCallback((item) => {
    if (parkedManual && openId === parseRecordId(item.id)) {
      setParkedManual(false); setDirty(true); setView('editor');
      return;
    }
    guardLeave(async () => {
      setArchiveBusyKey(`${item.id}:open`);
      try {
        const full = await getComposition(item.id, scopeHeaders);
        applyEditorState(full);
        setFile({ id: parseRecordId(item.id), name: full.name || item.name, revision: parseRecordId(full.revision) });
        setDirty(false);
        setView('editor');
      } catch (e) {
        console.error('[WechatComposer] open composition failed', e);
        Toast.error(e && e.status === 404 ? '该文件不存在或已被删除' : '打开失败，请稍后重试');
        loadArchiveList();
      } finally {
        setArchiveBusyKey(null);
      }
    });
  }, [scopeHeaders, parkedManual, openId, guardLeave, applyEditorState, loadArchiveList]);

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
      } else Toast.error(error?.status === 400 ? '内容不合法或过大，请检查后重试' : '保存失败，当前编辑内容已保留');
    } finally {
      saveLock.current = false;
      if (mounted.current) setSaving(false);
    }
  }, [manualEditor, pendingCreation, promptForName, scopeHeaders, writeLocalDraft]);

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
    setLeavePrompt(null);
    setDirty(false);
    if (proceed) proceed();
  }, [leavePrompt]);

  // 文件行：重命名 / 复制 / 删除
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

  return (
    <Layout className={`wxc-composer${guided ? ' wxc-guided' : ''}`} style={{ padding: isMobile ? 10 : 16 }}>
      <Modal title="新建推文" visible={creationOpen} onCancel={() => setCreationOpen(false)} footer={null} width={420}>
        <div className="wxc-create-options">
          <Button type="primary" icon={<IconSparkleAI />} onClick={() => { setCreationOpen(false); onStartAiWorkflow?.(); }}>AI 工作流</Button>
          <Button icon={<IconEditStroked />} onClick={() => { setCreationOpen(false); startCustomFile(); }}>自定义编辑台</Button>
        </div>
      </Modal>
      {view === 'manager' ? (
        <Content>
          <div className="wxc-manager">
            <div className="wxc-manager-head">
              <h2 style={{ margin: 0 }}>公众号推文</h2>
              {parkedManual ? <Button size="small" onClick={() => { setParkedManual(false); setDirty(true); setView('editor'); }}>继续手动草稿</Button> : null}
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
                      onClick={() => item.manual ? openManualDraft(item) : isDraft ? recovery.open(item) : openFileById(item)}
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
                        onClick={() => item.manual ? discardManualDraft(item) : recovery.discard(item)} /> :
                      <div className="wxc-manager-card-actions">
                        <Button size="small" disabled={rowBusy} onClick={() => handleRenameFile(item)}>重命名</Button>
                        <Button size="small" loading={busyAction === 'dup'} disabled={rowBusy} onClick={() => handleDuplicateFile(item)}>复制</Button>
                        <Button size="small" type="danger" loading={busyAction === 'delete'} disabled={rowBusy} onClick={() => handleDeleteArchiveItem(item)}>删除</Button>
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
          <div className="wxc-field">
            <label className="wxc-field-label" htmlFor="wxc-title-input">标题</label>
            <Input
              id="wxc-title-input"
              value={title}
              onChange={(v) => setTitle(v)}
              placeholder="文章标题，公众号列表页展示"
            />
            <span className={`wxc-field-count${titleOver ? ' is-over' : ''}`}>{titleLen}/{TITLE_LIMIT}</span>
          </div>
          <div className="wxc-field">
            <label className="wxc-field-label" htmlFor="wxc-digest-input">摘要（可选）</label>
            <Input
              id="wxc-digest-input"
              value={digest}
              onChange={(v) => setDigest(v)}
              placeholder="摘要，显示在分享卡片和消息列表"
            />
            <span className={`wxc-field-count${digestOver ? ' is-over' : ''}`}>{digestLen}/{DIGEST_LIMIT}</span>
          </div>
        </div>
      </Header>

      <Content>
        <div className="wxc-workspace">
          <div className="wxc-canvas-toolbar">
            <div className="wxc-canvas-toolbar-left">
              {/* 窄屏打开左侧样式面板的入口 */}
              <Button size="small" className="wxc-lib-toggle-mobile" onClick={() => setLibraryOpen((v) => !v)}>{libraryOpen ? '收起样式面板' : '样式面板'}</Button>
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
          {/* 桌面随画布吸顶，窄屏由样式面板按钮打开抽屉。 */}
          {libraryOpen ? <div className="wxc-side-backdrop" aria-hidden="true" onClick={() => setLibraryOpen(false)} /> : null}
          <aside className={`wxc-side-lib${libraryOpen ? ' is-open' : ''}`}>
            <button type="button" className="wxc-side-close" aria-label="关闭样式面板" onClick={() => setLibraryOpen(false)}>×</button>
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
            {visitedTabs.album && (
              <div className="wxc-tabpane" style={sideTab === 'album' ? undefined : { display: 'none' }}>
                <AlbumPanel headers={scopeHeaders}
                  onInsertPhoto={insertPanelPhoto}
                  onToggleFavorite={togglePhotoFav}
                  favoritePhotoKeys={favoritePhotoKeys}
                />
              </div>
            )}
            {visitedTabs.tpl && (
              <div className="wxc-tabpane" style={sideTab === 'tpl' ? undefined : { display: 'none' }}>
                <TemplatePanel
                  onAutoImageFill={() => setAiImageOpen(true)}
                  placeholderImageCount={placeholderImageSlots.length}
                  onApplyTemplate={handleApplyTemplate}
                  onAppendTemplate={handleAppendTemplate}
                  appliedTemplateKey={appliedTemplateKey}
                  docPlaceholderText={docPlaceholderText}
                  aiBusy={aiBusy}
                  onAiFill={handleAiFill}
                  aiBrief={aiBrief}
                  onAiBriefChange={setAiBrief}
                />
              </div>
            )}
            {visitedTabs.fav && (
              <div className="wxc-tabpane" style={sideTab === 'fav' ? undefined : { display: 'none' }}>
                {favError ? (
                  <div className="wxc-fav-loaderr">
                    <p>收藏加载失败，可能是网络问题。</p>
                    <Button size="small" onClick={loadFavorites}>重试</Button>
                  </div>
                ) : (
                  <FavoritesPanel
                    styleFavs={styleFavs}
                    photoFavs={photoFavs}
                    snippetFavs={snippetFavs}
                    renderBlockHtml={renderBlockPreview}
                    renderSnippetHtml={renderSnippetPreview}
                    onInsertBlock={handleFavInsertBlock}
                    onInsertPhoto={insertPanelPhoto}
                    onInsertSnippet={insertSnippet}
                    onRemoveFav={handleRemoveFav}
                  />
                )}
              </div>
            )}
            {/* 样式 tab 用 display 显隐而非卸载：保住复现链接与块列表滚动位置 */}
            <div className="wxc-style-pane" style={sideTab === 'style' ? undefined : { display: 'none' }}>
            <div className="wxc-lib-extract">
              <input
                className="wxc-lib-extract-input"
                value={reproduceUrl}
                onChange={(e) => setReproduceUrl(e.target.value)}
                placeholder="粘贴公众号推文链接…"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !importing) {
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
            {[...Object.values(blocksById)].filter((b) => b.type === libType && !b.legacy).length === 0 ? <div className="wxc-lib-empty" role="status">
              当前分类暂无可用样式。可切换上方分类，或用「AI 排版」生成；组图样式为空时可先从推文观察库采集。
            </div> : null}
            <div className="wxc-lib-list">
              {[...Object.values(blocksById)].filter((b) => b.type === libType && !b.legacy)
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
                  <div className="wxc-lib-block-stage" inert="" aria-hidden="true">
                    <div
                      className="wxc-lib-block-scale"
                      // eslint-disable-next-line react/no-danger
                      dangerouslySetInnerHTML={{ __html: renderBlockPreview(b) }}
                    />
                  </div>
                  <div className="wxc-lib-block-meta">
                    <span className="wxc-lib-block-name">{b.name}</span>
                    {b.type !== 'imageGroup' ? <button
                      type="button"
                      className={`wxc-lib-block-star${favoriteBlockKeys.has(b.id) ? ' is-on' : ''}`}
                      title={favoriteBlockKeys.has(b.id) ? '取消收藏' : '收藏'}
                      aria-label={favoriteBlockKeys.has(b.id) ? '取消收藏' : '收藏'}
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

          <div className="wxc-workarea">
            <div className="wxc-canvas-region">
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
                onRequestImagePick={(uid, imgIndex) => {
                  setPickerTarget(imgIndex !== undefined ? { uid, imgIndex } : uid);
                  setPickerOpen(true);
                }}
                onRequestImageEdit={handleRequestImageEdit}
                onManageImages={(uid) => setRawImagesUid(uid)}
                onExternalDrop={handleExternalDrop}
                onNotify={(type, msg) => { (Toast[type] || Toast.info)(msg); }}
                onFavoriteSelection={favoriteSelection}
              />
            </div>

          </div>
          <ComposerToolRail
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
              copy: handleCopyRich, articlePreview: () => setArticlePreviewOpen(true),
              mobilePreview: handleMobilePreview, mobilePending: previewGen,
              download: handleDownloadPack, downloadPending: downloadingImages, markdown: handleCopyMarkdown, svg: handleCopySvgSource,
            }}
          />
        </div>
      </Content>
      </>
      )}

      <AIImageFillModal
        visible={aiImageOpen}
        onClose={() => setAiImageOpen(false)}
        slots={placeholderImageSlots}
        headers={scopeHeaders}
        onApply={handleApplyImagePicks}
      />

      <PhotoPickerModal headers={scopeHeaders}
        visible={pickerOpen}
        onClose={() => setPickerOpen(false)}
        stationItems={stationItems}
        onPick={insertPhoto}
        replacing={!!pickerTarget}
      />

      {/* 全文复现：完整推文预览层，单击选块/双击改字/框选多选，选完再决定替换或追加 */}
      <ImportPreviewModal
        visible={!!importResult}
        result={importResult}
        canvasHasContent={docHasContent}
        onCancel={() => setImportResult(null)}
        onImport={(selectedBlocks, mode) => applyImportedArticle({ ...importResult, blocks: selectedBlocks }, mode)}
      />

      {/* 图片编辑器：裁切/旋转/翻转/比例/滤镜，输出 data URL 写回图片 */}
      <ImageEditorModal
        visible={!!imgEditTarget}
        src={imgEditTarget ? imgEditTarget.src : ''}
        zIndex={imgEditTarget?.cover ? 10010 : undefined}
        onCancel={() => setImgEditTarget(null)}
        onApply={applyImageEdit}
      />

      {/* 推文预览：公众号文章页样式(标题/公众号名·作者·时间/正文) + 大小图封面编辑 + 两张卡片预览 */}
      <ArticlePreviewModal
        visible={articlePreviewOpen}
        onClose={() => { if (!pickerOpen && !imgEditTarget) setArticlePreviewOpen(false); }}
        isMobile={isMobile}
        title={title}
        wxName={previewMeta.wxName}
        author={previewMeta.author}
        publishTime={previewMeta.publishTime}
        bodyHtml={previewBodyHtml}
        output={previewOutput}
        onOutputChange={setPreviewOutput}
        coverBig={previewMeta.coverBig}
        coverSmall={previewMeta.coverSmall}
        onChangeMeta={setMetaField}
        onPickCover={(which) => { setPickerTarget({ cover: which }); setPickerOpen(true); }}
        onEditCover={handleRequestCoverEdit}
      />

      {/* 本块图片列表：按 svg 分组逐张替换/编辑（叠层图点不准时用） */}
      <RawImagesModal
        visible={!!rawImagesUid}
        isMobile={isMobile}
        groups={rawImagesGroups}
        onReplace={(index) => { setPickerTarget({ uid: rawImagesUid, imgIndex: index }); setPickerOpen(true); }}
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
        <div className="wxc-style-confirm-name">{pendingStyle && blocksById[pendingStyle.id]?.name}</div>
        <div className="wxc-style-confirm-preview" dangerouslySetInnerHTML={{ __html: replacementPreview }} />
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
            <div
              className="wxc-qr-code"
              // eslint-disable-next-line react/no-danger -- qrSvg 由 qrcode-generator 生成的纯 SVG，无外部输入
              dangerouslySetInnerHTML={{ __html: previewInfo.qrSvg }}
            />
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
