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
import { editorDocument, editorMarkdown, editorSelection, setEditorBlockStyle, editorPhotoGroups,
  changeEditorImageGroup, moveEditorPhoto, newEditorGalleryId, newsEditorSchema as schema } from './utils/newsEditorModel';
import { editorPhotoDropPlacement } from './utils/newsEditorPhotoDrag';
import { NEWS_EDIT_LIMIT } from './utils/newsWriterState';
import { MAX_WECHAT_GROUP_PHOTOS, draftGalleryColumns } from './utils/newsImageGroups';
import { beginDrag, registerDropZone } from './wechat/pointerDrag';
import { NewsPhotoPicker } from './newsDialogs';
import NewsBlockControls from './NewsBlockControls';
import NewsSourcePhoto from './NewsSourcePhoto';
import { findNewsFactLocation } from './utils/newsFactLocation';
import { withGalleryPhotoId } from './utils/galleryOriginals.js';
import { indexArticleDescriptions, indexArticleGallerySources, indexArticlePhotoReferences } from './utils/newsPhotoSelection';

const MemoizedBlockControls = React.memo(NewsBlockControls);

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
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return { ...target, pos, doc };
}

function hasEmptyBody(doc) {
  let hasParagraph = false, hasText = false;
  doc.forEach(node => {
    if (node.type.name === 'paragraph') {
      hasParagraph = true;
      if (node.textContent.trim()) hasText = true;
    }
  });
  return hasParagraph && !hasText;
}

const plugins = callbacks => [keymap({
  'Mod-z': () => { callbacks.current.onUndo?.(); return true; },
  'Mod-Shift-z': () => { callbacks.current.onRedo?.(); return true; },
  'Mod-y': () => { callbacks.current.onRedo?.(); return true; },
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
    const pos = state.selection.$from.after(), transaction = state.tr.insert(pos, schema.nodes.paragraph.create());
    if (dispatch) dispatch(transaction.setSelection(TextSelection.create(transaction.doc, pos + 1)).setMeta('newsEditBoundary', true).scrollIntoView());
    return true;
  },
}), keymap(baseKeymap)];
export default function NewsArticleEditor({ markdown, photos, workspaceId, onChange, title, onChangeTitle, onPhotosAdded, onSelectionChange, highlight, onUndo, onRedo, locateRequest }) {
  const altFor = React.useMemo(() => indexArticleDescriptions(photos), [photos]);
  const displayFor = React.useMemo(() => {
    const gallerySource = indexArticleGallerySources(photos);
    return href => gallerySource(href)?.url ?? null;
  }, [photos]);
  const host = React.useRef(null), view = React.useRef(null), emitted = React.useRef(markdown);
  const selectionEdits = React.useRef({ past: [], future: [] }), resumeSelection = React.useRef(false);
  const callbacks = React.useRef(null);
  callbacks.current = { onChange, onSelectionChange,
    onUndo: () => { selectionEdits.current.redoRequested = false; onUndo?.(); },
    onRedo: () => { selectionEdits.current.redoRequested = true; onRedo?.(); },
  };
  const editSession = React.useRef(`manual-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const typing = React.useRef({ group: 0, caret: null });
  const captureRef = React.useRef(null), pointerDown = React.useRef(false);
  const highlighted = React.useRef(highlight); highlighted.current = highlight;
  const captionEditing = React.useRef(null);
  const titleInput = React.useRef(null), locatedSelection = React.useRef(null), handledLocation = React.useRef(null);
  const emptyBodyHint = React.useId();
  const [locateMessage, setLocateMessage] = React.useState('');
  const resolvePhotoId = React.useMemo(() => indexArticlePhotoReferences(photos), [photos]);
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
  const [missingTitle, setMissingTitle] = React.useState(false);
  const updateMeta = doc => {
    const nodes = []; doc.forEach(node => nodes.push(node));
    setMissingTitle(!nodes.some(node => node.type.name === 'heading' && node.attrs.depth === 1));
  };
  captureRef.current = (event, explicit = false) => {
    const editor = view.current;
    if (!editor || editor.composing || (!explicit && (pointerDown.current || !editor.hasFocus()))) return;
    if (!explicit && (editor.state.selection.empty || locatedSelection.current?.eq(editor.state.selection))) return;
    const { doc, selection: range } = editor.state;
    if (!explicit && lastCapture.current?.doc === doc && lastCapture.current.range.eq(range)) return;
    const selection = editorSelection(doc, range);
    if (!selection.ranges.length) return;
    lastCapture.current = { doc, range };
    if (selection.markdown !== emitted.current) { emitted.current = selection.markdown; callbacks.current.onChange(selection.markdown, { record: false }); }
    const rect = editor.coordsAtPos(editor.state.selection.to), first = editor.coordsAtPos(editor.state.selection.from);
    callbacks.current.onSelectionChange?.({ ...selection, explicit, editorRange: { from: editor.state.selection.from, to: editor.state.selection.to }, anchor: {
      x: event?.clientX ?? rect.left, top: Math.min(first.top, rect.top), bottom: Math.max(first.bottom, rect.bottom),
    }, nonce: Date.now() });
  };
  React.useLayoutEffect(() => {
    const editor = new EditorView(host.current, {
      state: EditorState.create({ schema, doc: editorDocument(markdown, altFor, displayFor), plugins: plugins(callbacks) }),
      attributes: { class: 'news-edit-document', 'aria-label': '内容稿正文', spellcheck: 'false' },
      decorations: state => {
        const decorations = []; let paragraph = 0, index = 0, titleFound = false;
        const emptyBody = hasEmptyBody(state.doc);
        const groups = editorPhotoGroups(state.doc), cells = new Map();
        groups.forEach((group, groupIndex) => {
          const columns = Math.min(group.columns, group.items.length);
          group.items.forEach((item, i) => cells.set(item.pos, { columns, start: i === 0, id: group.id }));
          if (!group.id || group.items.length < 2) return;
          decorations.push(Decoration.widget(group.items[0].pos, () => {
            const header = document.createElement('div'); header.className = 'news-edit-gallery-header'; header.contentEditable = 'false';
            const name = `${group.items.length} 图组`;
            header.setAttribute('role', 'group'); header.setAttribute('aria-label', name);
            const label = document.createElement('span'); label.textContent = name; header.append(label);
            const next = groups[groupIndex + 1], last = group.items.at(-1);
            if (next && next.items[0].pos === last.pos + last.node.nodeSize && group.items.length + next.items.length <= MAX_WECHAT_GROUP_PHOTOS) {
              const element = document.createElement('button'); element.type = 'button'; element.textContent = '合并下一组';
              element.addEventListener('pointerdown', event => event.preventDefault());
              element.addEventListener('click', () => {
                const current = view.current; if (!current || current.state.doc !== state.doc) return;
                const transaction = changeEditorImageGroup(current.state, group.items[0].pos, 'mergeNext');
                if (transaction) current.dispatch(transaction);
              });
              header.append(element);
            }
            return header;
          }, { side: -1, stopEvent: () => true, ignoreSelection: true }));
        });
        state.doc.forEach((node, pos) => {
          const label = node.type.name === 'heading' ? node.attrs.depth === 1 && !titleFound ? '稿件标题' : ['', '一级标题', '二级标题', '三级标题'][node.attrs.depth] || '小标题' : node.type.name === 'photo' ? '图片说明' : `正文段落 ${++paragraph}`;
          if (node.type.name === 'heading' && node.attrs.depth === 1) titleFound = true;
          decorations.push(Decoration.node(pos, pos + node.nodeSize, { 'data-news-index': String(index++), ...(node.type.name !== 'photo' ? {
            role: 'textbox', 'aria-label': label, 'aria-multiline': 'true',
            ...((node.type.name === 'paragraph' && paragraph === 1 && emptyBody)
              || (node.type === schema.nodes.heading && state.doc.childCount === 1) ? { 'aria-describedby': emptyBodyHint } : {}),
          } : { 'data-caption-empty': node.textContent.trim() ? 'false' : 'true', 'data-caption-editing': captionEditing.current === pos ? 'true' : 'false',
            'data-gallery-id': cells.get(pos)?.id || '', 'data-gallery-columns': String(cells.get(pos)?.columns || 1),
            style: `grid-column: span ${6 / (cells.get(pos)?.columns || 1)};` }) }));
        });
        const snapshot = highlighted.current, range = snapshot?.editorRange;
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
        const boundary = transaction.getMeta('newsEditBoundary') || replacement;
        if (boundary || (typing.current.caret !== null && typing.current.caret !== origin.pos)) typing.current.group++;
        const group = boundary ? null : `${editSession.current}:${origin.depth ? origin.before() : 0}:${typing.current.group}`;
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
          callbacks.current.onChange(nextMarkdown, { group, now }); callbacks.current.onSelectionChange?.(null); updateMeta(nextState.doc);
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
          callbacks.current.onSelectionChange?.(null);
          const image = event.target instanceof Element && event.target.closest('.news-edit-photo > img');
          if (image && event.button === 0 && event.pointerType !== 'touch') {
            const index = Number(image.parentElement.dataset.newsIndex);
            const doc = editor.state.doc;
            const group = editorPhotoGroups(doc).find(group => group.items.some(item => item.index === index));
            if (group) {
              event.preventDefault();
              beginDrag(event, { kind: 'news-photo', data: { doc, index, grouped: group.items.length > 1 },
                ghostLabel: '移动照片' });
              return true;
            }
          }
          pointerDown.current = true;
          return false;
        },
        pointerup: (_, event) => { pointerDown.current = false; setTimeout(() => captureRef.current(event), 0); return false; },
        keyup: (editor, event) => {
          if (event.key === 'Escape') {
            clearTimeout(timer);
            if (lastCapture.current) lastCapture.current.dismissed = true;
            callbacks.current.onSelectionChange?.(null);
          } else if (/^(Arrow|Home|End|Shift)/.test(event.key)) {
            if (lastCapture.current?.dismissed) lastCapture.current = null;
            if (editor.state.selection.empty) {
              lastCapture.current = null;
              callbacks.current.onSelectionChange?.(null);
            } else captureRef.current();
          }
          return false;
        },
        compositionstart: () => {
          clearTimeout(timer);
          callbacks.current.onSelectionChange?.(null);
          return false;
        },
        beforeinput: (_, event) => {
          if (['historyUndo', 'historyRedo'].includes(event.inputType)) {
            event.preventDefault(); callbacks.current[event.inputType === 'historyUndo' ? 'onUndo' : 'onRedo']?.(); return true;
          }
          return false;
        },
        drop: (_, event) => { event.preventDefault(); return true; },
      },
    });
    view.current = editor; setEditorDoc(editor.state.doc); updateMeta(editor.state.doc);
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
        if (!window.getSelection()?.isCollapsed && !editor.state.selection.empty) captureRef.current();
      }, 120);
    };
    const finishPointer = event => { if (pointerDown.current) { pointerDown.current = false; setTimeout(() => captureRef.current(event), 0); } };
    let timer;
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('pointerup', finishPointer);
    return () => {
      clearTimeout(timer);
      blockSizes.disconnect(); observeBlocks.current = null;
      unregisterDrop(); dropIndicator.remove();
      document.removeEventListener('selectionchange', onSelection); document.removeEventListener('pointerup', finishPointer);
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
    editor.updateState(EditorState.create({ schema, doc, selection, plugins: plugins(callbacks) }));
    resetBlockLayout(doc);
    setEditorDoc(doc);
    updateMeta(view.current.state.doc);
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
  React.useLayoutEffect(() => { view.current?.setProps({}); }, [highlight]);
  const locateIssue = locateRequest?.issue, locateNonce = locateRequest?.nonce;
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
    callbacks.current.onSelectionChange?.(null);
    const { target, from, to } = location;
    if (target === 'title') {
      field.focus({ preventScroll: true });
      field.setSelectionRange(from, to);
      field.scrollIntoView({ block: 'nearest' });
      return;
    }
    const selection = TextSelection.create(editorDoc, from, to);
    locatedSelection.current = selection;
    if (selection.$from.parent.type === schema.nodes.photo) captionEditing.current = selection.$from.before();
    editor.focus();
    editor.dispatch(editor.state.tr.setSelection(selection).setMeta('addToHistory', false).scrollIntoView());
  }, [editorDoc, locateIssue, locateNonce]);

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
    const frame = requestAnimationFrame(revealCaption);
    editor.dom.addEventListener('load', revealCaption, true);
    window.addEventListener('resize', revealCaption);
    window.visualViewport?.addEventListener('resize', revealCaption);
    return () => {
      cancelAnimationFrame(frame);
      editor.dom.removeEventListener('load', revealCaption, true);
      window.removeEventListener('resize', revealCaption);
      window.visualViewport?.removeEventListener('resize', revealCaption);
    };
  }, [picking]);
  React.useLayoutEffect(() => {
    const target = captionToResume.current;
    if (sourcePhoto || !target) return;
    captionToResume.current = null;
    if (target.workspaceId === workspaceId && resolvePhotoId(target.href) === target.id) focusCaption(target);
  }, [sourcePhoto, workspaceId, resolvePhotoId, focusCaption]);
  const insert = (pos, content = schema.nodes.paragraph.create()) => {
    const editor = view.current, transaction = editor.state.tr.insert(pos, content);
    editor.dispatch(transaction.setSelection(TextSelection.create(transaction.doc, pos + 1)).setMeta('newsEditBoundary', true).scrollIntoView());
    editor.focus();
  };
  blockActionRef.current = (action, snapshot, value) => {
    const editor = view.current;
    const target = editor && snapshot?.doc && currentBlockTarget(snapshot, editor.state.doc, compatibleDocs.current);
    if (!target) return;
    callbacks.current.onSelectionChange?.(null); setInsertError('');
    if (action === 'menu') { openedBlockMenu.current = true; return; }
    if (action === 'insert') { insert(target.pos); return; }
    const node = editor.state.doc.nodeAt(target.pos); if (!node?.isBlock) return;
    if (action === 'source') {
      const id = node.type.name === 'photo' && resolvePhotoId(node.attrs.href);
      if (id) setSourcePhoto({ id, href: node.attrs.href, caption: node.textContent, pos: target.pos, workspaceId, doc: editor.state.doc,
        trigger: host.current?.closest('.news-article-editor')?.querySelector(`[data-news-block-handle="${target.index}"]`) });
      return;
    }
    if (action === 'insertBefore' || action === 'insertAfter') { insert(target.pos + (action === 'insertAfter' ? node.nodeSize : 0)); return; }
    if (action === 'photo') { setPicking({ pos: target.pos + node.nodeSize, doc: editor.state.doc }); return; }
    if (['splitBefore', 'splitAfter', 'mergeNext'].includes(action)) {
      const transaction = changeEditorImageGroup(editor.state, target.pos, action);
      if (transaction) editor.dispatch(transaction); return;
    }
    if (action === 'addCaption') { focusCaption(target); return; }
    if (action === 'removeCaption' && node.type.name === 'photo') {
      editor.dispatch(editor.state.tr.delete(target.pos + 1, target.pos + node.nodeSize - 1)
        .setMeta('removeCaption', true).setMeta('newsEditBoundary', true)); return;
    }
    const inside = editor.state.selection.from >= target.pos + 1 && editor.state.selection.to <= target.pos + node.nodeSize - 1;
    if (action === 'format' && node.type.name !== 'photo') {
      const type = value === 'paragraph' ? schema.nodes.paragraph : schema.nodes.heading;
      const attrs = value === 'paragraph' ? { original: null } : { original: null, depth: Number(value.slice(1)) };
      const transaction = editor.state.tr.setNodeMarkup(target.pos, type, attrs);
      if (!inside) transaction.setSelection(TextSelection.near(transaction.doc.resolve(target.pos + 1)));
      editor.dispatch(transaction.setMeta('newsEditBoundary', true).scrollIntoView()); editor.focus();
    } else if (action === 'ai') {
      if (!inside) editor.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(target.pos + 1))));
      editor.focus(); captureRef.current(null, true);
    } else if (action === 'delete') {
      const transaction = editor.state.tr.delete(target.pos, target.pos + node.nodeSize);
      editor.dispatch(transaction.setSelection(TextSelection.near(transaction.doc.resolve(Math.min(target.pos, transaction.doc.content.size))))
        .setMeta('newsEditBoundary', true).scrollIntoView()); editor.focus();
    } else if (action === 'move') {
      const nodes = []; editor.state.doc.forEach(block => nodes.push(block));
      const destination = target.index + value;
      if (destination < 0 || destination >= nodes.length) return;
      [nodes[target.index], nodes[destination]] = [nodes[destination], nodes[target.index]];
      const transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, nodes);
      const pos = nodes.slice(0, destination).reduce((sum, block) => sum + block.nodeSize, 0) + 1;
      editor.dispatch(transaction.setSelection(TextSelection.near(transaction.doc.resolve(pos))).setMeta('newsEditBoundary', true).scrollIntoView()); editor.focus();
    }
  };
  const titleOnly = editorDoc?.childCount === 1 && editorDoc.firstChild.type === schema.nodes.heading;
  return <div className="news-article-editor" aria-label="编辑稿件">
    {missingTitle ? <div className="news-edit-title-field" data-title={title || ''}>
      <TextArea ref={titleInput} className="news-edit-title" aria-label="稿件标题" value={title || ''} rows={1} onChange={onChangeTitle} />
    </div> : null}
    <div role="status">{locateMessage && <p>{locateMessage}</p>}</div>
    {titleOnly ? <p id={emptyBodyHint}>在标题末尾按回车，再输入或粘贴正文。</p>
      : editorDoc && hasEmptyBody(editorDoc) && <p id={emptyBodyHint}>在正文段落输入或粘贴文字。</p>}
    <MemoizedBlockControls editorRef={view} revision={blockRevision} resolvePhotoId={resolvePhotoId} onAction={onBlockAction}>{editorHost}</MemoizedBlockControls>
    {insertError ? <p role="alert" className="news-input-error">{insertError}</p> : null}
    {sourcePhoto && sourcePhoto.doc === editorDoc && sourcePhoto.workspaceId === workspaceId && resolvePhotoId(sourcePhoto.href) === sourcePhoto.id &&
      <NewsSourcePhoto id={sourcePhoto.id} workspaceId={workspaceId} label="核对配图原图" caption={sourcePhoto.caption} onEditCaption={() => {
        captionToResume.current = sourcePhoto;
        setSourcePhoto(null);
      }} onClose={() => {
        setSourcePhoto(null);
        if (sourcePhoto.trigger?.isConnected) sourcePhoto.trigger.focus({preventScroll:true});
      }} />}
    {picking ? <NewsPhotoPicker workspaceId={workspaceId} photos={[]} onClose={() => setPicking(null)} onConfirm={photos => {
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
