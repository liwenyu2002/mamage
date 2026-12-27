import React from 'react';
import { Button, Input, Modal, SegmentedControl } from './ui';
import { TextSelect } from 'lucide-react';
import { isComposingKey } from './utils/keyboard';
import { appendExcerpt, excerptRows, selectedExcerpt } from './utils/newsExcerpt';
import './NewsExcerpt.css';

const sources = [{ value: 'original', label: '转入时原稿' }, { value: 'material', label: '当前材料' }];

export function ExcerptDialog({ label, original, material, changed, allowAppend, replaceLabel, onUse, onClose, children, searchable = false }) {
  const [query, setQuery] = React.useState('');
  const searchBox = React.useRef(null);
  const removedIndex = React.useRef(null);
  const [source, setSource] = React.useState('original');
  const [selections, setSelections] = React.useState(() => ({ original: new Set(), material: new Set() }));
  const selected = selections[source];
  const body = source === 'material' ? material : original.body;
  const [review, setReview] = React.useState(false);
  const list = React.useRef(null);
  const previousScroll = React.useRef(0);
  const social = original.currentText != null;
  const preserveSpacing = social || searchable;
  const paragraphs = React.useMemo(() => {
    const rows = excerptRows(body);
    if (searchable) rows.forEach(row => { row.search = row.text.toLowerCase(); });
    return rows;
  }, [body, searchable]);
  const excerpt = React.useMemo(() => selectedExcerpt(body, paragraphs, selected, preserveSpacing),
    [body, paragraphs, selected, preserveSpacing]);
  const disabled = !excerpt || Boolean(changed);
  const selectedOnly = review && selected.size > 0;
  const term = query.trim().toLowerCase();
  const matches = React.useMemo(() => term ? paragraphs.filter(row => row.search.includes(term)) : paragraphs,
    [paragraphs, term]);
  const visible = React.useMemo(() => selectedOnly ? paragraphs.filter(row => selected.has(row.index)) : matches,
    [selectedOnly, paragraphs, selected, matches]);
  const hidden = term && !selectedOnly ? [...selected].filter(i => !paragraphs[i].search.includes(term)).length : 0;
  const search = value => {
    previousScroll.current = 0;
    setQuery(value);
  };
  React.useLayoutEffect(() => {
    list.current.scrollTop = selectedOnly ? 0 : previousScroll.current;
  }, [selectedOnly, source, term]);
  React.useLayoutEffect(() => {
    const index = removedIndex.current;
    if (index == null) return;
    removedIndex.current = null;
    // On leaving review the active search may hide even the last unchecked row.
    const next = visible.findIndex(row => row.index >= index);
    const row = list.current.children[next < 0 ? visible.length - 1 : next];
    const target = row?.querySelector('input') || searchBox.current?.querySelector('input');
    target?.focus();
  }, [visible, selected]);
  const toggle = (index, row) => {
    const next = new Set(selected);
    if (next.delete(index)) {
      if (selectedOnly && row.contains(document.activeElement)) removedIndex.current = index;
    } else {
      next.add(index);
      const bounds = list.current.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.height <= bounds.height && item.bottom > bounds.bottom) {
        list.current.scrollTop += item.bottom - bounds.bottom;
      }
    }
    setSelections({ ...selections, [source]: next });
    if (!next.size) setReview(false);
  };
  const take = append => {
    if (!disabled && onUse(excerpt, append) !== false) onClose();
  };

  return <Modal visible title={label} width={640} onCancel={onClose} footer={
    <div className="news-excerpt-footer">
      {/* Match the server's UTF-16 material limit, including line breaks. */}
      <span role="status">{searchable && '已选 '}{selected.size} 段 · {excerpt.length} 字</span>
      <Button size="small" theme="borderless" onClick={onClose}>取消</Button>
      {allowAppend && <Button size="small" type="primary" disabled={disabled} onClick={() => take(true)}>追加到末尾</Button>}
      <Button size="small" type={allowAppend ? 'default' : 'primary'} disabled={disabled || excerpt === original.currentText} onClick={() => take(false)}>{replaceLabel}</Button>
    </div>
  }>
    {children}
    {material && <SegmentedControl compact label="选段来源" options={sources} value={source} onChange={value => {
      previousScroll.current = 0;
      setReview(false);
      setSource(value);
    }} />}
    {changed ? <p role="alert">{social ? '原稿、正文或材料' : '正文或材料'}已更新，请关闭后重新选择。</p> : allowAppend && (
      <details className="news-excerpt-compare">
        <summary>对照当前正文（替换将覆盖手改内容）</summary>
        <div tabIndex={0} role="region" aria-label="当前正文">{original.currentText}</div>
      </details>
    )}
    <div className="news-excerpt-heading">
      {source === 'original' && (original.title || original.label) &&
        <h3>{[original.label, original.title].filter(Boolean).join(' · ')}</h3>}
      {(paragraphs.length > (searchable ? 1 : 2) || term) && <Button theme="borderless" size="small" disabled={!selected.size}
        aria-pressed={selectedOnly} onClick={() => {
          if (!selectedOnly) previousScroll.current = list.current.scrollTop;
          setReview(!selectedOnly);
        }}>{selectedOnly ? (term ? '返回搜索结果' : '查看全部') : '只看已选'}</Button>}
    </div>
    {searchable && !selectedOnly && <div ref={searchBox} className="news-import-preview">
      <Input role="searchbox" aria-label="按人名或关键词查找段落" placeholder="按人名或关键词查找段落"
        value={query} showClear autoComplete="off" onChange={search} onKeyDown={event => {
          if (event.key === 'Escape' && query && !isComposingKey(event)) {
            event.preventDefault();
            search('');
          }
        }} />
      <span role="status">{term && (matches.length ? `找到 ${matches.length} 段` : '没有匹配的段落，请换个关键词')}
        {hidden > 0 && `。另有 ${hidden} 段已选，将一并追加`}</span>
    </div>}
    <div ref={list} className="news-excerpt" role="group" aria-label="按原文顺序摘录段落">
      {visible.map(({ text, index: i }) => <label key={i}>
        <input type="checkbox" checked={selected.has(i)} onChange={event => toggle(i, event.currentTarget.parentElement)} />
        <span>{preserveSpacing ? text : text.trim()}</span>
      </label>)}
    </div>
  </Modal>;
}

// The source remains local to this draft. Picking text never submits it to AI.
export default function NewsExcerpt({ original, material, text, onUse }) {
  const [picked, setPicked] = React.useState(null);
  const upstream = original?.body?.trim() ? original : null;
  const source = upstream?.body || (material?.trim() ? material : '');
  if (!source && !picked) return null;

  const alternative = upstream && material?.trim() && material !== source ? material : undefined;
  const label = upstream ? '从原稿选段' : '从材料选段';
  const sourceLabel = upstream
    ? [!alternative && '转入时原稿', upstream.label].filter(Boolean).join(' · ')
    : '当前写作材料';
  return <>
    {source && <Button size="small" theme="borderless" icon={<TextSelect size={15} />} onClick={() =>
      setPicked({ label: sourceLabel, title: upstream?.title, body: source, currentText: text, alternative, dialogTitle: label })}>{label}</Button>}
    {picked && <ExcerptDialog label={picked.dialogTitle} original={picked} material={picked.alternative} allowAppend={Boolean(picked.currentText)}
      replaceLabel={picked.currentText ? '替换正文' : '插入正文'}
      changed={picked.currentText !== text || picked.body !== source || picked.alternative !== alternative ||
        picked.dialogTitle !== label || picked.label !== sourceLabel || picked.title !== upstream?.title}
      onUse={(excerpt, append) => onUse(append ? appendExcerpt(picked.currentText, excerpt) : excerpt)}
      onClose={() => setPicked(null)} />}
  </>;
}
