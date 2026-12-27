import { marked } from 'marked';
import { Decoration } from 'prosemirror-view';
import { TextSelection } from 'prosemirror-state';
import { newsEditorSchema as schema, editorMarkdown } from './newsEditorModel';
import { articleCredits, leadBody } from './newsArticleReview';
import { briefTableMarkdown, BRIEF_GRID_LIMIT, readBriefCell } from './briefTable';
export { briefTableMarkdown, BRIEF_GRID_LIMIT };

const section = /^(?:[一二三四五六七八九十百]+、|[（(][一二三四五六七八九十百]+[）)])/;
// Skip URLs in both authored Markdown and escaped spreadsheet cells.
const figurePattern = /&#(?:x[0-9a-fA-F]+|[0-9]+);|(?:(?:https?|ftp)(?::|&#58;)\/\/|www(?:\.|&#46;))[^\s)）]+|\]\([^\n)]*\)|<[^>\n]+>|`[^`\n]+`|([+＋-]?[0-9０-９]+(?:[,，][0-9０-９]{3})*(?:[.．][0-9０-９]+)?(?:[ \t]*(?:个百分点|[%％‰]|[亿万千百]?(?:人次|人|名|项|场次|场|所|家|个|次|份|件|支|组|门|课时|小时|天|万元|元|篇|册|班|套|年|月|日|周|届|期|批|台|种|间|条|公里|平方米)|[万亿]))?)/gi;

// Keep offsets in the current PM document. Searching a flattened string loses
// duplicate values, photo captions and the boundaries of imported paragraphs.
export function articleToolItems(doc, tool) {
  const items = [];
  let titleSeen = false;
  doc.forEach((node, pos) => {
    if (tool === 'lead' && items.length) return;
    const text = node.textContent, start = pos + 1;
    const add = (label, value, offset = 0, size = value.length) =>
      items.push({ label, value, from: start + offset, to: start + offset + size });
    if (node.type === schema.nodes.photo) {
      if (tool === 'captions') add(`图 ${items.length + 1}`, text);
      if (tool === 'credits' && /(?:摄影|供图|图源|图片来源)\s*[：:｜|/／ ]|[（(][^（）()]+摄[）)]/.test(text)) add('图说', text);
      return;
    }
    if (tool === 'captions') return;
    if (node.type === schema.nodes.heading) {
      const title = node.attrs.depth === 1 && !titleSeen;
      if (title) titleSeen = true;
      if (tool === 'sections' && !title) add(`H${node.attrs.depth}`, text);
      return;
    }
    if (tool === 'tables') {
      if (/^\s*<table\b/i.test(text) || (text.includes('|') && /\n[ |:\t]*-+\s*[:|]/.test(text))) {
        const table = briefTable(node);
        items.push({ label: `表 ${items.length + 1}`, value: table ? table.rows[0].join(' · ') : '查看表格原文',
          table, from: start, to: start });
      }
      return;
    }
    const original = node.attrs.original;
    if (original?.text === text && ['code', 'html', 'hr'].includes(original.type)) return;
    if (tool === 'lead' && (original?.type === 'table' || /^\s*(?:[|>]|!\[|`{3}|~~~|<)/.test(text))) return;
    let leadEnd;
    for (const match of text.matchAll(/[^\n]+/g)) {
      const line = match[0].trim();
      if (!line) continue;
      const offset = match.index + match[0].indexOf(line);
      if (tool === 'sections' && section.test(line)) add('分节', line, offset);
      if (tool === 'credits') {
        for (const part of articleCredits(line)) add('署名', part.value, offset + part.offset);
      }
      if (tool === 'lead') {
        const body = leadBody(line);
        if (!body || section.test(body) || /^(?:!\[|[|>])/.test(line)) {
          if (items.length) break;
          continue;
        }
        if (!items.length) add('导语', line, offset);
        else leadEnd = offset + line.length;
      }
      if (tool === 'figures') {
        for (const hit of line.matchAll(figurePattern)) {
          if (!hit[1] || (hit.index === 0 && /^[.、]\s/.test(line.slice(hit[0].length)))) continue;
          const left = Math.max(0, hit.index - 16), right = hit.index + hit[0].length + 18;
          const context = (left ? '…' : '') + line.slice(left, right) + (right < line.length ? '…' : '');
          add(hit[0], context, offset + hit.index, hit[0].length);
        }
      }
    }
    // Include soft breaks for date lookup without enlarging the editable lead selection.
    if (leadEnd) items[0].dateSource = text.slice(items[0].from - start, leadEnd);
  });
  return items;
}

// Marked pads/truncates ragged rows. Check the original widths before offering
// grid editing, so saving one cell cannot silently drop another.
function splitRow(line) {
  const cells = [''];
  for (const token of line.trim().match(/\\.|[^\\|]+|[\\|]/g) || []) {
    if (token === '|') cells.push('');
    else cells[cells.length - 1] += token;
  }
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map(value => value.trim());
}

function readBriefTable(text) {
  const lines = text.trimEnd().split('\n');
  if (lines.length < 2 || !lines[0].includes('|') || !/^[ |:\t-]+$/.test(lines[1])) return null;
  if (lines.length > BRIEF_GRID_LIMIT + 1) return null;
  const [header, rules, ...body] = lines.map(splitRow);
  if (!header.length || (lines.length - 1) * header.length > BRIEF_GRID_LIMIT || rules.length !== header.length ||
      body.some(row => row.length !== header.length)) return null;
  // A line starting with a pipe cannot interrupt a GFM table. After checking
  // every width above, only lex the header and rules for our generated tables.
  const piped = !text.includes('\r') && lines.every(line => line.startsWith('|'));
  const tokens = marked.lexer(piped ? lines[0] + '\n' + lines[1] : text, { gfm: true });
  if (tokens.length !== 1 || tokens[0].type !== 'table' || (!piped && tokens[0].rows.length !== body.length)) return null;
  const raw = [header, ...body];
  const rows = raw.map(row => row.map(readBriefCell));
  return { rows, raw, rules };
}

// PM nodes are immutable. Reuse the parse and the widget when typing in other blocks.
const tables = new WeakMap();
function briefTable(node) {
  if (!tables.has(node)) {
    const text = node.textContent;
    tables.set(node, text.includes('|') && text.includes('\n') ? readBriefTable(text) : null);
  }
  return tables.get(node);
}

const historyKey = event => event.type === 'keydown' && (event.metaKey || event.ctrlKey) && /^[zy]$/i.test(event.key);

export function decorateBriefTable(decorations, state, node, pos, onEdit) {
  if (node.type !== schema.nodes.paragraph) return;
  const table = briefTable(node);
  if (!table) return;
  const from = pos + 1, to = from + node.content.size;
  const active = state.selection.from <= to && state.selection.to >= from;
  decorations.push(Decoration.inline(from, to, { class: 'news-brief-source' }));
  if (active) decorations.push(Decoration.node(pos, to + 1, { class: 'news-brief-current' }));
  decorations.push(Decoration.widget(from, (view, getPos) => {
    const container = document.createElement('div');
    container.className = 'news-brief-preview';
    // Undo may destroy the focused button along with the old widget.
    container.addEventListener('keydown', event => { if (historyKey(event)) view.focus(); });
    const button = (label, action) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.addEventListener('click', () => {
        const at = getPos();
        if (at != null && !view.composing) action(at);
      });
      container.append(element);
    };
    button('编辑表格', at => onEdit({ doc: view.state.doc, target: { table, from: at, label: '表格' } }));
    button('查看原文', at => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)).scrollIntoView());
      view.focus();
    });
    const grid = document.createElement('table');
    grid.setAttribute('aria-label', '简报表格');
    table.rows.forEach((row, i) => {
      const tr = grid.insertRow();
      for (const value of row) {
        const cell = document.createElement(i ? 'td' : 'th');
        cell.textContent = value;
        tr.append(cell);
      }
    });
    container.append(grid);
    return container;
  }, { side: -1, key: 'brief:' + node.textContent, ignoreSelection: true,
    stopEvent: event => !historyKey(event),
  }));
}

// Insert whole blocks without consuming the current selection or splitting a
// photo group. Check the serialized result in case an open fence swallows it.
export function articleToolTransaction(state, { heading, markdown, target, credit }) {
  const text = heading || credit || markdown;
  const node = heading ? schema.nodes.heading.create({ depth: 2 }, schema.text(text))
    : schema.nodes.paragraph.create(null, schema.text(text));
  const pos = target ? target.from - 1 : state.doc.content.size;
  const end = target ? pos + state.doc.nodeAt(pos).nodeSize : pos;
  const tr = state.tr.replaceWith(pos, end, target || credit ? node : [node, schema.nodes.paragraph.create()]);
  const output = editorMarkdown(tr.doc);
  const entry = output.entries.find(item => item.pos === pos);
  let offset = 0;
  const valid = marked.lexer(output.markdown, { gfm: true }).some(token => {
    const at = offset;
    offset += token.raw.length;
    if (at !== entry.start || token.raw.trimEnd() !== entry.raw) return false;
    if (credit) return token.type === 'paragraph' && token.text === credit;
    return heading ? token.type === 'heading' && token.text === heading : token.type === 'table';
  });
  if (!valid) return null;
  const caret = credit ? pos + 1 + credit.length : pos + (target ? 0 : node.nodeSize) + 1;
  return tr.setSelection(TextSelection.create(tr.doc, caret)).setMeta('newsEditBoundary', true);
}
