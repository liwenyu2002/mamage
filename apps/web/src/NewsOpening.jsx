import React from 'react';
import { ArrowRight, Plus, X } from 'lucide-react';
import { Button, Modal } from './ui';
import { isComposingKey } from './utils/keyboard';
import { splitArticleHeading } from './utils/newsArticle';
import { demoteBodyHeadings } from './utils/bodyHeadings';
import { BRIEF_COLUMNS as columns, BRIEF_GRID_LIMIT, briefTableMarkdown, pasteBriefCells } from './utils/briefTable';

const blank = () => columns.map(() => '');
const filled = row => row.some(value => value.trim());

// The grid is a lightweight input method. Every edit immediately becomes
// the same Markdown draft that autosave, Word and the full editor see.
function BriefRows({ onEdit }) {
  const [rows, setRows] = React.useState(() => [blank()]);
  const [problem, setProblem] = React.useState('');
  const [removed, setRemoved] = React.useState(null);
  const grid = React.useRef(null);
  const pendingFocus = React.useRef(null);
  const lastRemoval = React.useRef(null);
  React.useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    // Move focus before another Enter can activate the next row's button.
    if (target === 'undo') grid.current.querySelector('.studio-brief-removed button')?.focus();
    else grid.current.querySelectorAll('.studio-brief-row')[target]?.querySelector('input')?.focus();
  }, [rows.length]);
  const commit = (next, group) => {
    setProblem('');
    setRows(next);
    const entries = next.filter(filled);
    onEdit({ markdownText: entries.length ? briefTableMarkdown([columns, ...entries]) : '' }, group);
  };
  const paste = (event, i, j) => {
    const result = pasteBriefCells(event.clipboardData.getData('text/plain'), rows, i, j, { firstDraft: true });
    if (!result) return;
    event.preventDefault();
    if (result.error) setProblem(result.error);
    else commit(result.rows);
  };
  const full = (rows.length + 2) * columns.length > BRIEF_GRID_LIMIT;
  const add = () => {
    if (full) return;
    pendingFocus.current = rows.length;
    setRows([...rows, blank()]);
  };
  const remove = (event, i) => {
    // A double tap can land on the next button as empty rows collapse.
    if (event.detail > 1 && lastRemoval.current === i) return;
    lastRemoval.current = i;
    if (filled(rows[i])) {
      setRemoved({ index: i, row: rows[i] });
      pendingFocus.current = 'undo';
    } else {
      if (removed && i < removed.index) setRemoved({ ...removed, index: removed.index - 1 });
      pendingFocus.current = Math.min(i, rows.length - 2);
    }
    commit(rows.filter((_, n) => n !== i));
  };
  const restore = () => {
    const next = [...rows];
    next.splice(removed.index, 0, removed.row);
    pendingFocus.current = removed.index;
    setRemoved(null);
    commit(next);
  };
  const items = rows.map((row, i) => (
    <div key={i} className="studio-brief-row">
      {row.map((value, j) => <label key={j}>
        <span>{columns[j]}</span>
        <input aria-label={columns[j] + ' ' + (i + 1)} value={value}
          placeholder={['工作事项', '完成情况与数据', '安排与时间'][j]}
          onPaste={event => paste(event, i, j)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || isComposingKey(event)) return;
            event.preventDefault();
            const next = grid.current.querySelectorAll('input')[i * columns.length + j + 1];
            if (next) next.focus();
            else add();
          }}
          onChange={event => {
            const next = [...rows];
            next[i] = [...row];
            next[i][j] = event.target.value;
            commit(next, 'cell-' + i + '-' + j);
          }} />
      </label>)}
      {rows.length > 1 && <Button theme="borderless" size="small" aria-label={'移除事项 ' + (i + 1)}
        icon={<X size={15} />} onClick={event => remove(event, i)} />}
    </div>
  ));
  // Restore just this row so intervening edits to other cells survive.
  if (removed) items.splice(removed.index, 0, <div key="removed" className="studio-brief-removed">
    <span role="status">{full ? '表格已满，请先腾出一行' : `已移除第 ${removed.index + 1} 条事项`}</span>
    <Button theme="borderless" size="small" disabled={full} onClick={restore}>撤销移除</Button>
  </div>);
  return <section className="studio-brief" aria-label="工作进展表" ref={grid}>
    <div className="studio-brief-head" aria-hidden>{columns.map(name => <span key={name}>{name}</span>)}</div>
    {items}
    <div className="studio-brief-add">
      <Button theme="borderless" size="small" icon={<Plus size={15} />} disabled={full} onClick={add}>添加事项</Button>
      <span>粘贴整行表格，自动分填三项</span>
    </div>
    {problem && <p role="alert">{problem}</p>}
  </section>;
}

export default function NewsOpening({ brief, content, onEdit, onContinue, hasSource, onUsePublication, materialLength, disabled, primary }) {
  const title = brief ? '简报标题' : '新闻标题';
  const leadInput = React.useRef(null);
  const [choice, setChoice] = React.useState(null);
  // The summary and the progress grid are two inputs to one saved document.
  // Replacing the summary must not overwrite work already entered in the grid.
  const [table, setTable] = React.useState('');
  const value = content.markdownText || '';
  const lead = table && value.endsWith(table) ? value.slice(0, -table.length).replace(/\n\n$/, '') : value;
  const combine = (intro, grid) => [intro, grid].filter(Boolean).join('\n\n');
  const editRows = ({ markdownText }, group) => {
    setTable(markdownText);
    onEdit({ markdownText: combine(lead, markdownText) }, group);
  };
  const accept = (incoming, keepTitle, advance) => {
    const body = demoteBodyHeadings(incoming.markdownText);
    onEdit({ title: keepTitle ? content.title : incoming.title, markdownText: combine(body, table) });
    setChoice(null);
    if (advance) onContinue();
  };
  const reconcile = (source, advance) => {
    const incoming = splitArticleHeading(source);
    const current = content.title?.trim();
    if (!incoming?.title) {
      // The title may already be filled in and the paste start with prose.
      if (!current) return false;
      const body = demoteBodyHeadings(source);
      if (body === source) return false;
      onEdit({ markdownText: combine(body, table) });
      if (advance) onContinue();
    } else if (current && incoming.title !== current) setChoice({ incoming, advance });
    else accept(incoming, !!current, advance);
    return true;
  };
  const pasteLead = event => {
    // Respect native paste when inserting into a sentence or selection.
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    if (selectionStart || selectionEnd !== value.length) return;
    if (reconcile(event.clipboardData.getData('text/plain'), false)) event.preventDefault();
  };
  const proceed = () => {
    if (!reconcile(lead, true)) onContinue();
  };
  return <section className="studio-opening" aria-label={brief ? '起草工作简报' : '起草新闻稿'}>
    <div className="news-edit-title-field" data-title={content.title || ''}>
      <textarea rows={1} className="news-edit-title" aria-label={title} placeholder={title} value={content.title}
        enterKeyHint="next" onKeyDown={event => {
          if (event.key !== 'Enter' || isComposingKey(event)) return;
          event.preventDefault();
          leadInput.current?.focus();
        }}
        onChange={event => onEdit({ title: event.target.value.replace(/[\r\n]+/g, ' ') }, 'title')} />
    </div>
    <label className={brief ? 'studio-lead studio-brief-lead' : 'studio-lead'}>
      <strong>{brief ? '工作概况' : '导语'}</strong>
      <textarea ref={leadInput} rows={brief ? 2 : 4} aria-label={brief ? '工作概况' : '新闻导语'} value={lead}
        onPaste={pasteLead}
        placeholder={brief ? '可概括本期进展，或直接填下方事项表。' : '用一段话交代时间、地点、事件和主要结果。'}
        onChange={event => onEdit({ markdownText: combine(event.target.value, table) }, 'body')} />
    </label>
    {brief && <BriefRows onEdit={editRows} />}
    {onUsePublication && <p className="studio-opening-reference">已加入参考稿 · 共 {materialLength} 字材料</p>}
    <div className="studio-opening-actions">
      <Button type={primary && !onUsePublication ? 'primary' : 'default'} onClick={proceed}>
        {content.title || content.markdownText ? '继续编辑正文' : hasSource ? '另写空白稿' : '直接写稿'}
        {!onUsePublication && <ArrowRight size={16} aria-hidden />}
      </Button>
      {onUsePublication && <Button type="primary" disabled={disabled} onClick={onUsePublication}>
        用材料起稿<ArrowRight size={16} aria-hidden />
      </Button>}
    </div>
    {choice && <Modal visible title={brief ? '选择简报标题' : '选择新闻标题'} width={460} onCancel={() => setChoice(null)}
      footer={<div className="studio-title-options">
        <Button onClick={() => setChoice(null)}>取消</Button>
        <Button onClick={() => accept(choice.incoming, false, choice.advance)}>使用来稿标题</Button>
        <Button type="primary" onClick={() => accept(choice.incoming, true, choice.advance)}>保留当前标题</Button>
      </div>}>
      <dl className="studio-title-compare">
        <dt>当前标题</dt><dd>{content.title}</dd>
        <dt>来稿标题</dt><dd>{choice.incoming.title}</dd>
      </dl>
    </Modal>}
  </section>;
}
