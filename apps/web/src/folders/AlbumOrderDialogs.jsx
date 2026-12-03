import React from 'react';
import { MotionModal } from '../ui';
import { IconChevronLeft, IconChevronRight, IconClose, IconStar } from '../ui/icons';

function OrderList({ items, onMove, onUnpin }) {
  return <div className="acp-pins-order">{items.map((item, index) => {
    const id = String(item.key ?? item.id);
    return <div key={id}>
      {onUnpin && <IconStar />}<strong>{item.name}</strong>
      <button type="button" className="acp-icon" title="向前移动" aria-label={`向前移动 ${item.name}`}
        disabled={index === 0} onClick={() => onMove(id, -1)}><IconChevronLeft /></button>
      <button type="button" className="acp-icon" title="向后移动" aria-label={`向后移动 ${item.name}`}
        disabled={index === items.length - 1} onClick={() => onMove(id, 1)}><IconChevronRight /></button>
      {onUnpin && <button type="button" className="acp-icon" title="取消置顶" aria-label={`取消置顶 ${item.name}`}
        onClick={() => onUnpin(id)}><IconClose /></button>}
    </div>;
  })}</div>;
}

function PinChoices({ options, pins, onMove, onToggle }) {
  const selected = new Set(pins);
  return <div className="acp-personal-pins">
    <OrderList items={pins.map(key => options.get(key))} onMove={onMove} onUnpin={onToggle} />
    <div className="acp-checks">{[...options.values()].filter(item => !selected.has(item.key)).map(item =>
      <label key={item.key}><input type="checkbox" checked={false} onChange={() => onToggle(item.key)} />
        <span>{item.name}</span><small>{item.type}</small></label>)}</div>
  </div>;
}

export function PinsModal({ visible, onClose, ...choices }) {
  return <MotionModal title="我的置顶" visible={visible} onCancel={onClose} width={580} footer={null}>
    <PinChoices {...choices} />
  </MotionModal>;
}

export function FolderOrderModal({ title, visible, onClose, items, onMove }) {
  return <MotionModal title={title} visible={visible} onCancel={onClose} width={480} className="acp-order-modal" footer={null}>
    <OrderList items={items} onMove={onMove} />
  </MotionModal>;
}
