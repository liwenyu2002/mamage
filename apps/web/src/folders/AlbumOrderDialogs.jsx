import React from 'react';
import { Input, MotionModal } from '../ui';
import { IconChevronLeft, IconChevronRight, IconClose, IconSearch, IconStar } from '../ui/icons';

function MoveButton({ name, step, disabled, onMove }) {
  const label = step < 0 ? '向前移动' : '向后移动';
  return <button type="button" className="acp-icon" title={label} aria-label={label + ' ' + name}
    aria-disabled={disabled} tabIndex={disabled ? -1 : undefined} onClick={() => { if (!disabled) onMove(step); }}>
    {step < 0 ? <IconChevronLeft /> : <IconChevronRight />}
  </button>;
}

function OrderList({ items, onMove, onUnpin }) {
  return <div className="acp-pins-order">{items.map((item, index) => {
    const id = String(item.key ?? item.id);
    return <div key={id}>
      {onUnpin && <IconStar />}<strong>{item.name}</strong>
      <MoveButton name={item.name} step={-1} disabled={index === 0} onMove={step => onMove(id, step)} />
      <MoveButton name={item.name} step={1} disabled={index === items.length - 1} onMove={step => onMove(id, step)} />
      {onUnpin && <button type="button" className="acp-icon" title="取消置顶" aria-label={`取消置顶 ${item.name}`}
        data-pin-remove onClick={() => onUnpin(id, index)}><IconClose /></button>}
    </div>;
  })}</div>;
}

const CHOICE_PAGE = 40;
const PIN_CHECKBOX = 'input[type="checkbox"]';
const REMOVE_PIN = '[data-pin-remove]';

function PinChoices({ options, pins, onMove, onToggle }) {
  const [query, setQuery] = React.useState('');
  const [limit, setLimit] = React.useState(CHOICE_PAGE);
  const root = React.useRef(null);
  const pendingFocus = React.useRef(null);
  const selected = new Set(pins);
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const candidates = [...options.values()].filter(item => {
    if (selected.has(item.key)) return false;
    const text = (item.name + ' ' + item.type).toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });

  React.useLayoutEffect(() => {
    const intent = pendingFocus.current;
    if (!intent) return;
    pendingFocus.current = null;
    const controls = root.current.querySelectorAll(intent.selector);
    const next = controls[Math.min(intent.index, controls.length - 1)]
      || root.current.querySelector('input[type="search"]')
      || root.current.querySelector(PIN_CHECKBOX + ', ' + REMOVE_PIN);
    next?.focus();
  });

  function toggle(id, index, selector) {
    pendingFocus.current = { selector, index };
    onToggle(id);
  }

  function showMore() {
    pendingFocus.current = { selector: PIN_CHECKBOX, index: limit };
    setLimit(limit + CHOICE_PAGE);
  }

  return <div className="acp-personal-pins" ref={root}>
    <OrderList items={pins.map(key => options.get(key))} onMove={onMove}
      onUnpin={(id, index) => toggle(id, index, REMOVE_PIN)} />
    <div className="acp-pin-candidates">
      {options.size > 12 && <Input type="search" prefix={<IconSearch />} aria-label="搜索可置顶项目"
        placeholder="搜索相册、文件夹或共享项目" value={query}
        onChange={value => { setQuery(value); setLimit(CHOICE_PAGE); }} />}
      <div className="acp-checks">{candidates.slice(0, limit).map((item, index) =>
        <label key={item.key}><input type="checkbox" checked={false} onChange={() => toggle(item.key, index, PIN_CHECKBOX)} />
          <span>{item.name}</span><small>{item.type}</small></label>)}
        {!candidates.length && <p className="acp-pins-empty" role="status">{words.length ? '没有匹配的可置顶项目' : '没有可添加的项目'}</p>}
        {candidates.length > limit && <button type="button" className="acp-text-button" onClick={showMore}>
          显示更多（还剩 {candidates.length - limit} 项）
        </button>}
      </div>
    </div>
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
