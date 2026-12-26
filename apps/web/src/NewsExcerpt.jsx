import React from 'react';
import { Button, Modal, SegmentedControl } from './ui';
import { TextSelect } from 'lucide-react';
import './NewsExcerpt.css';

const sources = [{ value: 'original', label: '转入时原稿' }, { value: 'material', label: '当前材料' }];

export function ExcerptDialog({ label, original, material, changed, allowAppend, replaceLabel, onUse, onClose, children }) {
  const [source, setSource] = React.useState('original');
  const [selections, setSelections] = React.useState(() => ({ original: new Set(), material: new Set() }));
  const selected = selections[source];
  const body = source === 'material' ? material : original.body;
  const [review, setReview] = React.useState(false);
  const list = React.useRef(null);
  const previousScroll = React.useRef(0);
  const paragraphs = React.useMemo(() =>
    body.split(/\r?\n[ \t]*\r?\n+/).map(s => s.trim()).filter(Boolean), [body]);
  const excerpt = paragraphs.filter((_, i) => selected.has(i)).join('\n\n');
  const disabled = !excerpt || Boolean(changed);
  const selectedOnly = review && selected.size > 0;
  React.useLayoutEffect(() => {
    list.current.scrollTop = selectedOnly ? 0 : previousScroll.current;
  }, [selectedOnly, source]);
  const toggle = (index, row) => {
    const next = new Set(selected);
    if (next.has(index)) next.delete(index);
    else {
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
      <span role="status">{selected.size} 段 · {Array.from(excerpt).length} 字</span>
      <Button size="small" theme="borderless" onClick={onClose}>取消</Button>
      {allowAppend && <Button size="small" disabled={disabled} onClick={() => take(true)}>追加到末尾</Button>}
      <Button size="small" type="primary" disabled={disabled || excerpt === original.currentText} onClick={() => take(false)}>{replaceLabel}</Button>
    </div>
  }>
    {children}
    {material && <SegmentedControl compact label="选段来源" options={sources} value={source} onChange={value => {
      previousScroll.current = 0;
      setReview(false);
      setSource(value);
    }} />}
    {changed && <p role="alert">正文或材料已更新，请关闭后重新选择。</p>}
    <div className="news-excerpt-heading">
      {source === 'original' && (original.title || original.label) &&
        <h3>{[original.label, original.title].filter(Boolean).join(' · ')}</h3>}
      {paragraphs.length > 2 && <Button theme="borderless" size="small" disabled={!selected.size}
        aria-pressed={selectedOnly} onClick={() => {
          if (!selectedOnly) previousScroll.current = list.current.scrollTop;
          setReview(!selectedOnly);
        }}>{selectedOnly ? '查看全部' : '只看已选'}</Button>}
    </div>
    <div ref={list} className="news-excerpt" role="group" aria-label="按原文顺序摘录段落">
      {paragraphs.map((paragraph, i) => (!selectedOnly || selected.has(i)) && <label key={i}>
        <input type="checkbox" checked={selected.has(i)} onChange={event => toggle(i, event.currentTarget.parentElement)} />
        <span>{paragraph}</span>
      </label>)}
    </div>
  </Modal>;
}

// The source remains local to this draft. Picking text never submits it to AI.
export default function NewsExcerpt({ original, material, text, onUse }) {
  const [picked, setPicked] = React.useState(null);
  const source = original?.body || material;
  if (!source?.trim()) return null;

  const alternative = material?.trim() && material !== source ? material : undefined;
  const label = original?.body ? '从原稿选段' : '从材料选段';
  return <>
    <Button size="small" theme="borderless" icon={<TextSelect size={15} />} onClick={() =>
      setPicked({ ...original, body: source, currentText: text, alternative })}>{label}</Button>
    {picked && <ExcerptDialog label={label} original={picked} material={picked.alternative} allowAppend={Boolean(text)}
      replaceLabel={text ? '替换正文' : '插入正文'}
      changed={picked.currentText !== text || picked.body !== source || picked.alternative !== alternative}
      onUse={(excerpt, append) => onUse(append ? [text.trimEnd(), excerpt].filter(Boolean).join('\n\n') : excerpt)}
      onClose={() => setPicked(null)} />}
  </>;
}
