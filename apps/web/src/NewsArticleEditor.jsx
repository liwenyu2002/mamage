import React from 'react';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView, Decoration, DecorationSet } from 'prosemirror-view';
import { Slice, Fragment } from 'prosemirror-model';
import { baseKeymap, splitBlockAs } from 'prosemirror-commands';
import { keymap } from 'prosemirror-keymap';
import 'prosemirror-view/style/prosemirror.css';
import './NewsArticleEditor.css';
import { TextArea, Toast } from './ui';
import { readVisualViewport } from './ui/visualViewport';
import { editorDocument, editorMarkdown, editorSelection, setEditorBlockStyle,
  changeEditorImageGroup, moveEditorPhoto, newEditorGalleryId, newsEditorSchema as schema } from './utils/newsEditorModel';
import { editorPhotoDropPlacement } from './utils/newsEditorPhotoDrag';
import { NEWS_EDIT_LIMIT } from './utils/newsWriterState';
import { MAX_WECHAT_GROUP_PHOTOS, draftGalleryColumns } from './utils/newsImageGroups';
import { beginDrag, registerDropZone } from './wechat/pointerDrag';
import { NewsPhotoMaterials, NewsPhotoPicker } from './newsDialogs';
import NewsBlockControls, { articleBlocksInfo } from './NewsBlockControls';
import NewsArticleTools from './NewsArticleTools';
import deferredDialog from './ui/deferredDialog';
import { articleToolTransaction, decorateBriefTable } from './utils/newsArticleTools';
import NewsSourcePhoto from './NewsSourcePhoto';
import { findNewsFactLocation } from './utils/newsFactLocation';
import { galleryRenditionKey, photoAddress, withGalleryPhotoId } from './utils/galleryOriginals.js';
import { articleImageSources } from './utils/newsArticle';
import { indexArticleDescriptions, indexArticleGallerySources, indexArticlePhotoReferences, newsPhotoId } from './utils/newsPhotoSelection';

const MemoizedBlockControls = React.memo(NewsBlockControls);
const BriefTableEditor = deferredDialog(
  () => import(/* webpackChunkName: "brief-table-editor" */ './BriefTableEditor'), '编辑进展表');

// The writer owns undo/redo. Keep just the selections for its local edits, using
// the same Markdown strings, never retaining ProseMirror documents or DOM nodes.
function selectionSnapshot(state, markdown, caption) {
  return { markdown, size: state.doc.content.size, bookmark: state.selection.getBookmark(), caption };
}

function rememberSelection(history, before, after, group, now) {
  if (before.markdown === after.markdown) return;
  history.future.length = 0;
  history.redoRequested = false;
  const edits = history.past;
  const last = edits.at(-1);
  // Match recordNewsEdit's typing window, including intermediate IME candidates.
  if (group && last?.group === group && last.after.markdown === before.markdown && now >= last.time && now - last.time < 750) {
    last.after = after;
    last.time = now;
  } else {
    edits.push({ before, after, group, time: now });
    if (edits.length > NEWS_EDIT_LIMIT) edits.shift();
  }
}

function restoredSelection(history, from, to, doc) {
  // A → B → A can have different selections on each visit to A. Only the
  // adjacent undo/redo steps are candidates, even when the text is identical.
  const { past, future, redoRequested } = history;
  history.redoRequested = false;
  const back = past.at(-1), forward = future.at(-1);
  const undo = back && back.after.markdown === from && back.before.markdown === to;
  const redo = forward && forward.before.markdown === from && forward.after.markdown === to;
  if (redo && (!undo || redoRequested)) {
    past.push(future.pop());
    return forward.after.size === doc.content.size ? forward.after : null;
  }
  if (undo) {
    future.push(past.pop());
    return back.before.size === doc.content.size ? back.before : null;
  }
  return null;
}

// After a reload there is no live bookmark. Resolve a text edit within its block
// so a shorter paragraph cannot send the next keystroke into a following heading.
function selectionWithoutBookmark(state, doc) {
  const { $head } = state.selection;
  if ($head.depth === 1 && state.doc.childCount === doc.childCount) {
    const index = $head.index(0), before = $head.parent, after = doc.child(index);
    if (before.type === after.type && before.attrs.href === after.attrs.href) {
      const end = before.content.findDiffEnd(after.content);
      // The common prefix and suffix may overlap, e.g. when both sentences end in "。".
      const offset = end ? Math.max(end.b, before.content.findDiffStart(after.content) + Math.max(0, end.b - end.a)) : $head.parentOffset;
      return TextSelection.create(doc, doc.resolve(0).posAtIndex(index) + 1 + offset);
    }
  }
  return TextSelection.near(doc.resolve(Math.min(state.selection.from, doc.content.size)));
}

function isInlineTextChange(before, after) {
  if (before.childCount !== after.childCount) return false;
  const start = before.content.findDiffStart(after.content);
  if (start === null) return false;
  const end = before.content.findDiffEnd(after.content);
  const from = before.resolve(start), nextFrom = after.resolve(start);
  return from.depth === 1 && nextFrom.depth === 1 && from.index(0) === nextFrom.index(0) && from.parent.isTextblock
    && from.parent.type !== schema.nodes.photo && from.parent.sameMarkup(nextFrom.parent)
    && from.sameParent(before.resolve(Math.max(start, end.a)))
    && nextFrom.sameParent(after.resolve(Math.max(start, end.b)));
}

function currentBlockTarget(target, doc, compatibleDocs) {
  if (target.doc === doc) return target;
  if (!compatibleDocs.has(target.doc)) return null;
  const index = target.index ?? target.doc.resolve(target.pos).index();
  // Text edits can move positions, but within a compatible snapshot the block order is unchanged.
  return { ...target, pos: doc.resolve(0).posAtIndex(index), doc };
}

function photoSourceKey(href) {
  const rendition = galleryRenditionKey(href);
  if (rendition) return rendition;
  const url = photoAddress(href);
  if (!url) return null;
  // Older drafts also append placement IDs to unsigned URLs. Keep crop fragments.
  url.hash = url.hash.replace(/[#&]mamage-photo=\d+$/, '');
  return url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function photoUsedElsewhere(sources, photo) {
  // Only PHOTO: placeholders identify an image by ID alone. Crops can share an ID.
  const urls = [photo.url, photo.fullUrl, photo.thumbUrl, photo.thumbSrc, photo.thumb, photo.src];
  const candidates = new Set(urls.map(photoSourceKey).filter(Boolean));
  return sources.some(href => href?.startsWith('PHOTO:')
    ? newsPhotoId(href.slice(6)) === newsPhotoId(photo.id) : candidates.has(photoSourceKey(href)));
}

function insertBlock(state, pos, content = schema.nodes.paragraph.create()) {
  const tr = state.tr.insert(pos, content);
  return tr.setSelection(TextSelection.create(tr.doc, pos + 1)).setMeta('newsEditBoundary', true).scrollIntoView();
}

const plugins = callbacks => [keymap({
  'Mod-z': () => callbacks.current.history(false),
  'Mod-Shift-z': () => callbacks.current.history(true),
  'Mod-y': () => callbacks.current.history(true),
  'Mod-Alt-0': setEditorBlockStyle('paragraph'),
  'Mod-Alt-1': setEditorBlockStyle('h1'),
  'Mod-Alt-2': setEditorBlockStyle('h2'),
  'Mod-Alt-3': setEditorBlockStyle('h3'),
  'Shift-Enter': (state, dispatch) => {
    if (state.selection.$from.parent.type.name === 'photo') return false;
    dispatch?.(state.tr.insertText('\n').setMeta('newsEditBoundary', true).scrollIntoView()); return true;
  },
  Enter: (state, dispatch) => {
    if (state.selection.$from.parent.type.name !== 'photo') return splitBlockAs(() => ({ type: schema.nodes.paragraph }))(state, transaction => dispatch?.(transaction.setMeta('newsEditBoundary', true)));
    if (dispatch) dispatch(insertBlock(state, state.selection.$from.after()));
    return true;
  },
}), keymap(baseKeymap)];
export default function NewsArticleEditor({ platform, focusBody, markdown, photos, workspaceId, onChange, title, onChangeTitle, onPhotosAdded, onSelectionChange, highlight, onUndo, onRedo, locateRequest }) {
  const altFor = React.useMemo(() => indexArticleDescriptions(photos), [photos]);
  const displayFor = React.useMemo(() => {
    const gallerySource = indexArticleGallerySources(photos);
    return href => gallerySource(href)?.url ?? null;
  }, [photos]);
  const host = React.useRef(null), view = React.useRef(null), emitted = React.useRef(markdown);
  const selectionEdits = React.useRef({ past: [], future: [] }), resumeSelection = React.useRef(false);
  const callbacks = React.useRef(null);
  callbacks.current = { platform, highlight, onChange,
    select: selection => onSelectionChange?.(selection),
    history(redo) {
      selectionEdits.current.redoRequested = redo;
      (redo ? onRedo : onUndo)?.();
      return true;
    },
  };
  const [editSession] = React.useState(() => `manual-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const typing = React.useRef({ group: 0, caret: null });
  const pointerDown = React.useRef(false);
  const captionEditing = React.useRef(null);
  const titleInput = React.useRef(null), locatedSelection = React.useRef(null), handledLocation = React.useRef(null);
  const emptyBodyHint = React.useId();
  const [locateMessage, setLocateMessage] = React.useState('');
  const resolvePhotoId = React.useMemo(() => indexArticlePhotoReferences(photos), [photos]);
  const [table, setTable] = React.useState(null);
  const tableResume = React.useRef(null);
  const [sourcePhoto, setSourcePhoto] = React.useState(null);
  const captionToResume = React.useRef(null);
  const [editorDoc, setEditorDoc] = React.useState(null);
  const [blockRevision, bumpBlockRevision] = React.useReducer(revision => revision + 1, 0);
  const openedBlockMenu = React.useRef(false);
  const compatibleDocs = React.useRef(new WeakSet());
  const observeBlocks = React.useRef(null);
  const resetBlockLayout = React.useCallback(doc => {
    compatibleDocs.current = new WeakSet([doc]);
    observeBlocks.current?.();
    openedBlockMenu.current = false;
    bumpBlockRevision();
  }, []);
  const blockActionRef = React.useRef(null);
  const onBlockAction = React.useCallback((...args) => blockActionRef.current(...args), []);
  const editorHost = React.useMemo(() => <div ref={host} />, []);
  const lastCapture = React.useRef(null);
  const [picking, setPicking] = React.useState(null), [insertError, setInsertError] = React.useState('');
  const activeReplacement = React.useRef(null);
  const materials = React.useContext(NewsPhotoMaterials);
  React.useLayoutEffect(() => {
    if (!picking?.node) return;
    if (picking.workspaceId !== workspaceId || picking.doc !== editorDoc || resolvePhotoId(picking.href) !== picking.id) {
      setPicking(null);
      setInsertError('正文或小组已变化，请重新选择要更换的图片');
      return;
    }
    // Permission checks can finish after cancellation or a change of workspace.
    activeReplacement.current = picking;
    return () => { activeReplacement.current = null; };
  }, [picking, workspaceId, editorDoc, resolvePhotoId]);
  const capture = (event, explicit = false) => {
    const editor = view.current;
    if (!editor || editor.composing || (!explicit && (pointerDown.current || !editor.hasFocus()))) return;
    const { doc, selection: range } = editor.state;
    if (!explicit && (range.empty || locatedSelection.current?.eq(range))) return;
    if (!explicit && lastCapture.current?.doc === doc && lastCapture.current.range.eq(range)) return;
    const selection = editorSelection(doc, range);
    if (!selection.ranges.length) return;
    lastCapture.current = { doc, range };
    if (selection.markdown !== emitted.current) { emitted.current = selection.markdown; callbacks.current.onChange(selection.markdown, { record: false }); }
    const { from, to } = range;
    const rect = editor.coordsAtPos(to), first = editor.coordsAtPos(from);
    callbacks.current.select({ ...selection, explicit, editorRange: { from, to }, anchor: {
      x: event?.clientX ?? rect.left, top: Math.min(first.top, rect.top), bottom: Math.max(first.bottom, rect.bottom),
    }, nonce: Date.now() });
  };
  React.useLayoutEffect(() => {
    const finishPointer = event => {
      pointerDown.current = false;
      setTimeout(() => capture(event), 0);
    };
    const editor = new EditorView(host.current, {
      state: EditorState.create({ schema, doc: editorDocument(markdown, altFor, displayFor), plugins: plugins(callbacks) }),
      attributes: { class: 'news-edit-document', 'aria-label': '内容稿正文', spellcheck: 'false' },
      decorations: state => {
        const decorations = []; let paragraph = 0;
        const { groups, cells, titleIndex, titleOnly, emptyParagraph } = articleBlocksInfo(state.doc);
        groups.forEach(({ id, items }) => {
          if (!id || items.length < 2) return;
          const { pos, index } = items[0];
          decorations.push(Decoration.widget(pos, () => {
            const header = document.createElement('div'); header.className = 'news-edit-gallery-header'; header.contentEditable = 'false';
            const name = `${items.length} 图组`;
            header.setAttribute('role', 'group'); header.setAttribute('aria-label', name);
            const label = document.createElement('span'); label.textContent = name; header.append(label);
            if (cells.get(index).canMerge) {
              const element = document.createElement('button'); element.type = 'button'; element.textContent = '合并下一组';
              element.addEventListener('pointerdown', event => event.preventDefault());
              element.addEventListener('click', () => {
                const current = view.current; if (!current || current.state.doc !== state.doc) return;
                const transaction = changeEditorImageGroup(current.state, pos, 'mergeNext');
                if (transaction) current.dispatch(transaction);
              });
              header.append(element);
            }
            return header;
          }, { side: -1, stopEvent: () => true, ignoreSelection: true }));
        });
        state.doc.forEach((node, pos, index) => {
          if (callbacks.current.platform === 'report_brief') decorateBriefTable(decorations, state, node, pos, setTable);
          const cell = cells.get(index);
          const attrs = { 'data-news-index': String(index) };
          if (cell) {
            attrs['data-caption-empty'] = String(!node.textContent.trim());
            attrs['data-caption-editing'] = String(captionEditing.current === pos);
            attrs['data-gallery-id'] = cell.id || '';
            attrs['data-gallery-columns'] = String(cell.columns);
            attrs.style = `grid-column: span ${6 / cell.columns};`;
          } else {
            attrs.role = 'textbox';
            attrs['aria-multiline'] = 'true';
            attrs['aria-label'] = index === titleIndex ? '稿件标题' : node.type === schema.nodes.heading
              ? ['', '一级标题', '二级标题', '三级标题'][node.attrs.depth] || '小标题' : `正文段落 ${++paragraph}`;
            if (titleOnly || index === emptyParagraph) attrs['aria-describedby'] = emptyBodyHint;
          }
          decorations.push(Decoration.node(pos, pos + node.nodeSize, attrs));
        });
        const snapshot = callbacks.current.highlight, range = snapshot?.editorRange;
        if (range && Number.isInteger(range.from) && Number.isInteger(range.to) && range.from < range.to
          && range.from >= 0 && range.to <= state.doc.content.size && snapshot.markdown === editorMarkdown(state.doc).markdown) {
          state.doc.forEach((node, pos) => {
            // A cross-photo edit excludes its caption, just like editorSelection.
            if (node.type.name === 'photo' && (range.from < pos + 1 || range.to > pos + 1 + node.textContent.length)) return;
            const from = Math.max(pos + 1, range.from), to = Math.min(pos + 1 + node.textContent.length, range.to);
            if (from < to) decorations.push(Decoration.inline(from, to, { class: 'news-ai-selection' }));
          });
        }
        return DecorationSet.create(state.doc, decorations);
      },
      dispatchTransaction: transaction => {
        const origin = editor.state.selection.$from;
        const replacement = !editor.composing && transaction.getMeta('composition') == null
          && transaction.steps.some(step => Number.isInteger(step.from) && step.to - step.from > 1);
        const photoReplacement = transaction.getMeta('newsPhotoReplacement');
        const boundary = photoReplacement || transaction.getMeta('newsEditBoundary') || replacement;
        if (boundary || (typing.current.caret !== null && typing.current.caret !== origin.pos)) typing.current.group++;
        const group = boundary ? null : `${editSession}:${origin.depth ? origin.before() : 0}:${typing.current.group}`;
        const previousState = editor.state, previousDoc = previousState.doc, previousCaption = captionEditing.current;
        const nextState = editor.state.apply(transaction);
        if (transaction.docChanged || !locatedSelection.current?.eq(nextState.selection)) locatedSelection.current = null;
        // A hidden figcaption makes Chromium compose in the next text block.
        // Keep it open on insertion and when typing deletes the last character.
        const { $from, empty } = nextState.selection;
        const caption = $from.parent.type === schema.nodes.photo ? $from.before() : null;
        const keepOpen = previousCaption !== null && transaction.mapping.map(previousCaption) === caption;
        const editEmpty = caption !== null && transaction.docChanged && empty && !$from.parent.textContent.trim();
        captionEditing.current = !transaction.getMeta('removeCaption') && (keepOpen || editEmpty) ? caption : null;
        editor.updateState(nextState);
        if (transaction.docChanged) {
          if (isInlineTextChange(previousDoc, nextState.doc)) {
            compatibleDocs.current.add(nextState.doc);
            if (openedBlockMenu.current) {
              openedBlockMenu.current = false;
              bumpBlockRevision();
            }
          } else resetBlockLayout(nextState.doc);
          setEditorDoc(nextState.doc);
          typing.current.caret = editor.state.selection.from;
          const nextMarkdown = editorMarkdown(nextState.doc).markdown, now = Date.now();
          rememberSelection(selectionEdits.current, selectionSnapshot(previousState, emitted.current, previousCaption),
            selectionSnapshot(nextState, nextMarkdown, captionEditing.current), group, now);
          emitted.current = nextMarkdown;
          callbacks.current.onChange(nextMarkdown, { group, now, ...(photoReplacement ? { photoReplacement } : {}) });
          callbacks.current.select(null);
        }
      },
      handleTextInput: (editor, from, to, text) => {
        const { $from, empty } = editor.state.selection;
        if (editor.composing || !empty || from !== to || text !== ' ' || $from.parent.type.name !== 'paragraph'
          || !/^#{1,3}$/.test($from.parent.textContent) || $from.parentOffset !== $from.parent.content.size) return false;
        const depth = $from.parent.textContent.length;
        editor.dispatch(editor.state.tr.delete($from.start(), from).setNodeMarkup($from.before(), schema.nodes.heading, { depth })
          .setMeta('newsEditBoundary', true).scrollIntoView()); return true;
      },
      handlePaste: (editor, event) => {
        const text = event.clipboardData?.getData('text/plain');
        if (text == null) return false;
        if (editor.state.selection.$from.parent.type.name === 'photo') {
          editor.dispatch(editor.state.tr.insertText(text.replace(/[\r\n]+/g, ' ')).setMeta('newsEditBoundary', true)); return true;
        }
        const nodes = text.replace(/\r\n/g, '\n').split('\n').map(line => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
        editor.dispatch(editor.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 1, 1)).setMeta('newsEditBoundary', true).scrollIntoView());
        return true;
      },
      handleDOMEvents: {
        // Native focus can target any block. ProseMirror's delayed focus repair can
        // restore the previous block before it observes the new browser selection.
        focus: editor => {
          // Toolbar undo can rebuild the DOM while the editor is blurred.
          if (resumeSelection.current) {
            resumeSelection.current = false;
            editor.focus();
          }
          return true;
        },
        pointerdown: (editor, event) => {
          resumeSelection.current = false;
          locatedSelection.current = null;
          lastCapture.current = null;
          callbacks.current.select(null);
          const image = event.target instanceof Element && event.target.closest('.news-edit-photo > img');
          if (image && event.button === 0 && event.pointerType !== 'touch') {
            const index = Number(image.parentElement.dataset.newsIndex);
            const doc = editor.state.doc;
            const cell = articleBlocksInfo(doc).cells.get(index);
            if (cell) {
              event.preventDefault();
              beginDrag(event, { kind: 'news-photo', data: { doc, index, grouped: cell.grouped },
                ghostLabel: '移动照片' });
              return true;
            }
          }
          pointerDown.current = true;
          return false;
        },
        pointerup: (_, event) => { finishPointer(event); return false; },
        keyup: (editor, event) => {
          if (event.key === 'Escape') {
            clearTimeout(timer);
            if (lastCapture.current) lastCapture.current.dismissed = true;
            callbacks.current.select(null);
          } else if (/^(Arrow|Home|End|Shift)/.test(event.key)) {
            if (editor.composing || event.isComposing) return false;
            // Keyup may precede selectionchange. Read the native range before
            // painting a highlight can restore the previous ProseMirror selection.
            editor.domObserver.flush();
            if (lastCapture.current?.dismissed) lastCapture.current = null;
            if (editor.state.selection.empty) {
              lastCapture.current = null;
              callbacks.current.select(null);
            } else capture();
          }
          return false;
        },
        compositionstart: () => {
          clearTimeout(timer);
          callbacks.current.select(null);
          return false;
        },
        beforeinput: (_, event) => {
          if (['historyUndo', 'historyRedo'].includes(event.inputType)) {
            event.preventDefault(); return callbacks.current.history(event.inputType === 'historyRedo');
          }
          return false;
        },
        drop: (_, event) => { event.preventDefault(); return true; },
      },
    });
    view.current = editor; setEditorDoc(editor.state.doc);
    if (focusBody?.current) {
      focusBody.current = false;
      if (document.activeElement === document.body) {
        editor.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)).scrollIntoView());
        editor.focus();
      }
    }
    // A rewrapped block can move its neighbors even when the paper stays at its minimum height.
    let heights;
    const blockSizes = new ResizeObserver(entries => {
      let resized = false;
      for (const { target, contentRect } of entries) {
        const previous = heights.get(target);
        heights.set(target, contentRect.height);
        if (previous !== undefined && previous !== contentRect.height) resized = true;
      }
      if (resized) bumpBlockRevision();
    });
    observeBlocks.current = () => {
      blockSizes.disconnect();
      heights = new WeakMap();
      editor.state.doc.forEach((node, pos) => {
        const element = editor.nodeDOM(pos);
        if (node.isTextblock && node.type !== schema.nodes.photo && element instanceof Element) blockSizes.observe(element);
      });
    };
    resetBlockLayout(editor.state.doc);
    const dropIndicator = document.createElement('div');
    dropIndicator.className = 'news-photo-drop-indicator';
    dropIndicator.setAttribute('aria-hidden', 'true');
    dropIndicator.hidden = true;
    document.body.append(dropIndicator);
    const placement = (point, payload) => payload.kind === 'news-photo' ? editorPhotoDropPlacement(editor, point, payload.data) : null;
    const unregisterDrop = registerDropZone(editor.dom, {
      onMove: (point, payload) => {
        const next = placement(point, payload);
        dropIndicator.hidden = !next;
        if (!next) return;
        const image = next.image, rect = image || editor.dom.getBoundingClientRect();
        dropIndicator.dataset.mode = next.full ? 'full' : next.target.mode;
        dropIndicator.dataset.side = next.target.after ? 'after' : 'before';
        Object.assign(dropIndicator.style, { left: rect.left + 'px', top: (image ? rect.top : next.line) + 'px',
          width: rect.width + 'px', height: (image ? rect.height : 2) + 'px' });
      },
      onLeave: () => { dropIndicator.hidden = true; },
      onDrop: (point, payload) => {
        const next = placement(point, payload);
        if (!next) return;
        if (next.full) { Toast.info(`一组最多 ${MAX_WECHAT_GROUP_PHOTOS} 张照片`); return; }
        const transaction = moveEditorPhoto(editor.state, payload.data.index, next.target);
        if (transaction) editor.dispatch(transaction);
      },
    });
    const onSelection = () => {
      clearTimeout(timer);
      if (window.getSelection()?.isCollapsed) {
        if (editor.state.selection.empty) lastCapture.current = null;
        return;
      }
      timer = setTimeout(() => {
        // Ignore a delayed selection event after typing has already replaced it.
        if (!window.getSelection()?.isCollapsed && !editor.state.selection.empty) capture();
      }, 120);
    };
    const outsidePointerUp = event => { if (pointerDown.current) finishPointer(event); };
    let timer;
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('pointerup', outsidePointerUp);
    return () => {
      clearTimeout(timer);
      blockSizes.disconnect(); observeBlocks.current = null;
      unregisterDrop(); dropIndicator.remove();
      document.removeEventListener('selectionchange', onSelection); document.removeEventListener('pointerup', outsidePointerUp);
      view.current = null; editor.destroy();
    };
    // 初始化只跑一次；外部 markdown 变化由下一个 effect 同步进编辑器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  React.useLayoutEffect(() => {
    if (markdown === emitted.current || !view.current) return;
    const editor = view.current, doc = editorDocument(markdown, altFor, displayFor);
    const saved = restoredSelection(selectionEdits.current, emitted.current, markdown, doc);
    const selection = saved ? saved.bookmark.resolve(doc) : selectionWithoutBookmark(editor.state, doc);
    emitted.current = markdown;
    typing.current = { group: typing.current.group + 1, caret: null };
    const emptyCaption = selection.empty && selection.$head.parent.type === schema.nodes.photo && !selection.$head.parent.textContent.trim();
    captionEditing.current = saved ? saved.caption : emptyCaption && editor.hasFocus() ? selection.$head.before() : null;
    resumeSelection.current = !!saved && !editor.hasFocus() && (!emptyCaption || saved.caption !== null);
    locatedSelection.current = selection.empty ? null : selection;
    editor.updateState(EditorState.create({ doc, selection, plugins: editor.state.plugins }));
    resetBlockLayout(doc);
    setEditorDoc(doc);
  }, [markdown, altFor, displayFor, resetBlockLayout]);
  React.useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const transaction = editor.state.tr;
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name !== 'photo') return;
      const altText = altFor(node.attrs.href) ?? null;
      const displaySrc = displayFor(node.attrs.href);
      if (altText !== node.attrs.altText || displaySrc !== node.attrs.displaySrc) {
        transaction.setNodeMarkup(pos, null, { ...node.attrs, altText, displaySrc });
      }
    });
    if (transaction.docChanged) {
      editor.updateState(editor.state.apply(transaction.setMeta('addToHistory', false)));
      resetBlockLayout(editor.state.doc);
      setEditorDoc(editor.state.doc);
    }
  }, [altFor, displayFor, resetBlockLayout]);
  React.useLayoutEffect(() => { view.current?.setProps({}); }, [highlight, platform]);
  const { issue: locateIssue, nonce: locateNonce } = locateRequest || {};
  const locateText = React.useCallback((state, { from, to }) => {
    const selection = TextSelection.create(state.doc, from, to);
    locatedSelection.current = selection;
    if (selection.$from.parent.type === schema.nodes.photo) captionEditing.current = selection.$from.before();
    return state.tr.setSelection(selection).setMeta('addToHistory', false);
  }, []);
  React.useLayoutEffect(() => {
    const editor = view.current;
    if (!locateIssue) {
      handledLocation.current = null;
      return;
    }
    if (!editor || editorDoc !== editor.state.doc || (handledLocation.current && handledLocation.current.nonce === locateNonce)) return;
    handledLocation.current = { nonce: locateNonce };
    const field = titleInput.current;
    const location = findNewsFactLocation(editorDoc, field?.value, locateIssue);
    if (!location) {
      setLocateMessage('无法在当前稿件中唯一定位原文，请对照核对项手动查找。');
      return;
    }
    setLocateMessage('');
    callbacks.current.select(null);
    const { target, from, to } = location;
    if (target === 'title') {
      field.focus({ preventScroll: true });
      field.setSelectionRange(from, to);
      field.scrollIntoView({ block: 'nearest' });
      return;
    }
    const transaction = locateText(editor.state, location);
    editor.focus();
    editor.dispatch(transaction.scrollIntoView());
  }, [editorDoc, locateIssue, locateNonce, locateText]);

  const focusCaption = React.useCallback(target => {
    const editor = view.current;
    if (!editor || target.doc !== editor.state.doc || editor.state.doc.nodeAt(target.pos)?.type !== schema.nodes.photo) return;
    captionEditing.current = target.pos;
    editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, target.pos + 1)).scrollIntoView());
    editor.focus();
  }, []);
  React.useLayoutEffect(() => {
    const editor = view.current;
    if (picking || !editor) return;
    // The dialog, image load and soft keyboard can each change the available space.
    const revealCaption = () => {
      if (captionEditing.current === null || !editor.hasFocus()) return;
      const caption = editor.nodeDOM(captionEditing.current)?.querySelector('.news-edit-caption');
      if (!caption) return;
      const rect = caption.getBoundingClientRect(), viewport = readVisualViewport();
      if (rect.top < viewport.top || rect.bottom > viewport.top + viewport.height) {
        caption.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }
    };
    const frame = requestAnimationFrame(revealCaption), controller = new AbortController();
    const { signal } = controller;
    editor.dom.addEventListener('load', revealCaption, { capture: true, signal });
    window.addEventListener('resize', revealCaption, { signal });
    window.visualViewport?.addEventListener('resize', revealCaption, { signal });
    return () => {
      cancelAnimationFrame(frame);
      controller.abort();
    };
  }, [picking]);
  React.useLayoutEffect(() => {
    const target = captionToResume.current;
    if (sourcePhoto || !target) return;
    captionToResume.current = null;
    if (target.workspaceId === workspaceId && resolvePhotoId(target.href) === target.id) focusCaption(target);
  }, [sourcePhoto, workspaceId, resolvePhotoId, focusCaption]);
  const insert = (pos, content) => {
    const editor = view.current;
    editor.dispatch(insertBlock(editor.state, pos, content));
    editor.focus();
  };
  blockActionRef.current = (action, snapshot, value) => {
    const editor = view.current;
    const target = editor && snapshot?.doc && currentBlockTarget(snapshot, editor.state.doc, compatibleDocs.current);
    if (!target) return;
    callbacks.current.select(null); setInsertError('');
    if (action === 'menu') { openedBlockMenu.current = true; return; }
    const { pos, doc, index, trigger } = target;
    if (action === 'insert' || action === 'insertBefore') { insert(pos); return; }
    const node = doc.nodeAt(pos); if (!node?.isBlock) return;
    const end = pos + node.nodeSize;
    if (action === 'insertAfter') { insert(end); return; }
    if (action === 'photo') { setPicking({ pos: end, doc }); return; }
    if (action === 'source' || action === 'replacePhoto') {
      if (node.type !== schema.nodes.photo || (target.photoHref && target.photoHref !== node.attrs.href)) return;
      const id = resolvePhotoId(node.attrs.href);
      const photoTarget = { id, href: node.attrs.href, node, pos, workspaceId, doc, trigger };
      if (action === 'replacePhoto') setPicking(photoTarget);
      else if (id) setSourcePhoto(photoTarget);
      return;
    }
    if (['splitBefore', 'splitAfter', 'mergeNext'].includes(action)) {
      const transaction = changeEditorImageGroup(editor.state, pos, action);
      if (transaction) editor.dispatch(transaction); return;
    }
    if (action === 'addCaption') { focusCaption(target); return; }
    const { tr, selection } = editor.state;
    if (action === 'removeCaption' && node.type === schema.nodes.photo) {
      editor.dispatch(tr.delete(pos + 1, end - 1).setMeta('removeCaption', true).setMeta('newsEditBoundary', true));
      return;
    }
    const inside = selection.from > pos && selection.to < end;
    const placeCaret = at => tr.setSelection(TextSelection.near(tr.doc.resolve(at)));
    if (action === 'format' && node.type !== schema.nodes.photo) {
      if (value === 'paragraph') tr.setNodeMarkup(pos, schema.nodes.paragraph);
      else tr.setNodeMarkup(pos, schema.nodes.heading, { depth: Number(value.slice(1)) });
      if (!inside) placeCaret(pos + 1);
    } else if (action === 'ai') {
      if (!inside) editor.dispatch(placeCaret(pos + 1));
      editor.focus(); capture(null, true);
      return;
    } else if (action === 'delete') {
      tr.delete(pos, end);
      placeCaret(Math.min(pos, tr.doc.content.size));
    } else if (action === 'move') {
      const nodes = doc.children.slice(), destination = index + value;
      if (destination < 0 || destination >= nodes.length) return;
      [nodes[index], nodes[destination]] = [nodes[destination], nodes[index]];
      tr.replaceWith(0, doc.content.size, nodes);
      placeCaret(tr.doc.resolve(0).posAtIndex(destination) + 1);
    } else return;
    editor.dispatch(tr.setMeta('newsEditBoundary', true).scrollIntoView());
    editor.focus();
  };
  const closePicker = () => {
    activeReplacement.current = null;
    setPicking(null);
    if (picking.trigger?.isConnected) picking.trigger.focus({ preventScroll: true });
  };
  const confirmReplacement = photos => {
    const active = activeReplacement.current, editor = view.current;
    if (!editor || active !== picking) return;
    const { doc, pos, node, id: previousId } = picking;
    if (editor.state.doc !== doc || doc.nodeAt(pos) !== node || node.type !== schema.nodes.photo) {
      closePicker();
      setInsertError('正文已变化，请重新选择要更换的图片');
      return;
    }
    const photo = photos?.length === 1 ? photos[0] : null;
    const url = photo?.url || photo?.thumbUrl;
    if (!newsPhotoId(photo?.id) || !/^(https?:\/\/|\/[^/])/.test(url) || !photoAddress(url)) {
      Toast.info('所选照片不可用，请重新选图');
      return;
    }
    const otherSources = articleImageSources(editorMarkdown(doc, { omitPos: pos }).markdown);
    // Markdown serialization can drop a definition shared by several images.
    if (otherSources.length + 1 < articleImageSources(emitted.current).length) {
      closePicker();
      setInsertError('换图会使其他配图失效，请先将引用式图片改为直接链接');
      return;
    }
    if (photoUsedElsewhere(otherSources, photo)) {
      Toast.info('正文其他位置已使用这张照片，请另选一张');
      return;
    }
    const href = withGalleryPhotoId(url, photo.id);
    closePicker();
    if (href === node.attrs.href) return;
    editor.dispatch(editor.state.tr.setNodeMarkup(pos, null, {
      ...node.attrs, original: null, href, displaySrc: null, altText: photo.altText ?? null,
    }).setMeta('newsPhotoReplacement', { previousId, previousHref: node.attrs.href, photo }));
  };
  const runArticleTool = (doc, action) => {
    const editor = view.current;
    if (!editor || doc !== editor.state.doc) return '正文已变化，请重新打开核对。';
    if (editor.composing) return '请先完成当前文字输入。';
    if (action.appendPhoto) {
      setInsertError('');
      callbacks.current.select(null);
      setPicking({ pos: doc.content.size, doc });
      return;
    }
    const transaction = action.locate ? locateText(editor.state, action.locate) : articleToolTransaction(editor.state, action);
    if (!transaction) return '无法在这里安全插入，请检查前文的 Markdown 格式。';
    setLocateMessage('');
    callbacks.current.select(null);
    if (action.markdown) {
      tableResume.current = { target: action.target, doc: transaction.doc };
      editor.dispatch(transaction);
    } else {
      editor.dispatch(transaction.scrollIntoView());
      editor.focus();
    }
  };
  // NativeDialog restores its trigger on close. Return focus after that cleanup,
  // before the next keystroke, without stealing focus on a later frame.
  React.useLayoutEffect(() => {
    const resume = tableResume.current, editor = view.current;
    if (table || !resume) return;
    tableResume.current = null;
    if (resume.doc !== editor?.state.doc) return;
    const button = resume.target && editor.nodeDOM(resume.target.from - 1)?.querySelector('.news-brief-preview button');
    if (button) button.focus();
    else {
      editor.focus();
      editor.dispatch(editor.state.tr.scrollIntoView());
    }
  }, [table]);
  const { titleIndex, titleOnly, emptyParagraph } = editorDoc ? articleBlocksInfo(editorDoc) : {};
  return <div className="news-article-editor" aria-label="编辑稿件">
    {editorDoc && (platform === 'press_release' || platform === 'report_brief') &&
      <NewsArticleTools key={platform} platform={platform} doc={editorDoc} onAction={runArticleTool} onTable={setTable} />}
    {platform === 'report_brief' && table && <BriefTableEditor target={table.target} onClose={() => setTable(null)}
      onApply={action => {
        const error = runArticleTool(table.doc, action);
        if (!error) setTable(null);
        return error;
      }} />}
    {titleIndex === -1 ? <div className="news-edit-title-field" data-title={title || ''}>
      <TextArea ref={titleInput} className="news-edit-title" aria-label="稿件标题" placeholder="输入稿件标题"
        value={title || ''} rows={1} onChange={onChangeTitle} />
    </div> : null}
    <div role="status">{locateMessage && <p>{locateMessage}</p>}</div>
    {titleOnly ? <p id={emptyBodyHint}>在标题末尾按回车，再输入或粘贴正文。</p>
      : emptyParagraph >= 0 && <p id={emptyBodyHint}>在正文段落输入或粘贴文字。</p>}
    <MemoizedBlockControls editorRef={view} revision={blockRevision} resolvePhotoId={resolvePhotoId} onAction={onBlockAction}>{editorHost}</MemoizedBlockControls>
    {insertError ? <p role="alert" className="news-input-error">{insertError}</p> : null}
    {sourcePhoto && sourcePhoto.doc === editorDoc && sourcePhoto.workspaceId === workspaceId && resolvePhotoId(sourcePhoto.href) === sourcePhoto.id &&
      <NewsSourcePhoto id={sourcePhoto.id} workspaceId={workspaceId} label="核对配图原图" caption={sourcePhoto.node.textContent} onReplace={() => {
        setSourcePhoto(null);
        setPicking(sourcePhoto);
      }} onEditCaption={() => {
        captionToResume.current = sourcePhoto;
        setSourcePhoto(null);
      }} onClose={() => {
        setSourcePhoto(null);
        if (sourcePhoto.trigger?.isConnected) sourcePhoto.trigger.focus({preventScroll:true});
      }} />}
    {picking ? <NewsPhotoPicker workspaceId={workspaceId} photos={[]} single={!!picking.node} onClose={closePicker}
      materialPhotos={picking.node && picking.id ? materials?.filter(item => newsPhotoId(item.id) !== picking.id) : materials}
      onConfirm={picking.node ? confirmReplacement : photos => {
      const editor = view.current;
      if (picking.doc !== editor.state.doc) { setInsertError('正文已变化，请重新选择插入位置'); setPicking(null); return; }
      const confirmedSource = indexArticleGallerySources(photos);
      const existing = new Set(), refreshing = new Set();
      editor.state.doc.forEach(node => {
        if (node.type.name !== 'photo') return;
        existing.add(node.attrs.href);
        const current = confirmedSource(node.attrs.href);
        if (current) refreshing.add(current.id);
      });
      const added = photos.filter(photo => /^(https?:\/\/|\/[^/])/.test(photo.url || photo.thumbUrl || '')
        && !refreshing.has(photo.id) && !existing.has(photo.url || photo.thumbUrl)).slice(0, Math.max(0, 30 - existing.size));
      const nodes = [];
      for (let i = 0; i < added.length; i += MAX_WECHAT_GROUP_PHOTOS) {
        const group = added.slice(i, i + MAX_WECHAT_GROUP_PHOTOS);
        const galleryId = newEditorGalleryId();
        nodes.push(...group.map(photo => schema.nodes.photo.create({ href: withGalleryPhotoId(photo.url || photo.thumbUrl, photo.id), altText: photo.altText ?? null,
          galleryId, galleryColumns: draftGalleryColumns(group.length) })));
      }
      if (nodes.length) insert(picking.pos, nodes);
      const confirmed = [...added, ...photos.filter(photo => refreshing.has(photo.id))];
      if (confirmed.length) onPhotosAdded?.(confirmed);
      setPicking(null);
    }} /> : null}
  </div>;
}
