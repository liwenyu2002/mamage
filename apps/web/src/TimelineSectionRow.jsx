import React from 'react';
import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react';
import './TimelineSectionRow.css';

const sectionDragType = 'application/x-mamage-timeline-section';
const sectionKey = section => String(section.id || section.key);

export default function TimelineSectionRow({ sections, index, onOrder, disabled = false, className = '', children }) {
  const [dragging, setDragging] = React.useState(false);
  const [over, setOver] = React.useState(false);
  const move = (from, to) => {
    if (disabled || from === to || from < 0 || to < 0 || from >= sections.length || to >= sections.length) return;
    const next = [...sections];
    const [section] = next.splice(from, 1);
    next.splice(to, 0, section);
    onOrder(next);
  };
  const onDragOver = event => {
    if (disabled || !event.dataTransfer.types.includes(sectionDragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setOver(!dragging);
  };
  const onDrop = event => {
    setOver(false);
    const source = event.dataTransfer.getData(sectionDragType);
    if (!source) return;
    event.preventDefault();
    move(sections.findIndex(section => sectionKey(section) === source), index);
  };
  const name = sections[index].name || String(index + 1);
  return <div className={'timeline-section-row ' + className} data-dragging={dragging || undefined}
    data-drag-over={over || undefined} onDragOver={onDragOver} onDrop={onDrop}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOver(false); }}>
    <div className="timeline-order-controls" role="group" aria-label={'调整环节顺序：' + name}>
      <span className="timeline-order-grip" aria-hidden="true" title="拖动调整顺序" draggable={!disabled}
        onDragStart={event => {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData(sectionDragType, sectionKey(sections[index]));
          setDragging(true);
        }} onDragEnd={() => { setDragging(false); setOver(false); }}><GripVertical size={14} /></span>
      <button type="button" title="上移环节" aria-label="上移环节" disabled={disabled || index === 0}
        onClick={() => move(index, index - 1)}><ArrowUp size={15} /></button>
      <button type="button" title="下移环节" aria-label="下移环节" disabled={disabled || index === sections.length - 1}
        onClick={() => move(index, index + 1)}><ArrowDown size={15} /></button>
    </div>
    {children}
  </div>;
}
