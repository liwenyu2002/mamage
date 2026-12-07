import { GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuTrigger } from './components/liquid-glass/glass-dropdown-menu';
import { GlassMenuRadioGroup, GlassMenuRadioItem } from './components/liquid-glass/glass-menu';
import { GlassPopover, GlassPopoverClose, GlassPopoverContent, GlassPopoverTitle, GlassPopoverTrigger } from './components/liquid-glass/glass-popover';
import useFocusAfterRender from './ui/useFocusAfterRender';
import React from 'react';
import { IconChevronLeft, IconChevronRight, IconClose, IconSliders, IconTimelineFlow } from './ui/icons';
import { calendarDateKey, calendarMonthDays, selectCalendarRange, shiftCalendarDay, shiftCalendarMonth } from './utils/projectCalendar';
import './ProjectLibraryToolbar.css';

const SORT_OPTIONS = [
  { key: 'createdAt', order: 'desc', label: '最新创建的相册', short: '最新创建', detail: '创建时间 · 从新到旧' },
  { key: 'createdAt', order: 'asc', label: '最早创建的相册', short: '最早创建', detail: '创建时间 · 从旧到新' },
  { key: 'eventDate', order: 'desc', label: '最近开展的活动', short: '最近活动', detail: '活动日期 · 从近到远' },
  { key: 'eventDate', order: 'asc', label: '最早开展的活动', short: '最早活动', detail: '活动日期 · 从远到近' },
];

function dateLabel(filter) {
  const format = value => {
    const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(value || '');
    return match ? `${Number(match[1])}/${Number(match[2])}` : '';
  };
  const from = format(filter.from), to = format(filter.to);
  if (from && to) return `${from} - ${to}`;
  if (from) return `${from} 起`;
  if (to) return `至 ${to}`;
  return '全部时间';
}

export default function ProjectLibraryToolbar({ sort = {}, dateFilter = {}, onSortChange, onDateFilterChange }) {
  const [open, setOpen] = React.useState(null);
  const [month, setMonth] = React.useState(() => (dateFilter.from || dateFilter.to || calendarDateKey()).slice(0, 7));
  const [endpoint, setEndpoint] = React.useState('from');
  const panelRef = React.useRef(null);
  const calendarRef = React.useRef(null);
  const focusAfterRender = useFocusAfterRender();
  const id = React.useId();
  const current = SORT_OPTIONS.find(option => option.key === sort.key && option.order === sort.order) || SORT_OPTIONS[0];
  const hasDate = Boolean(dateFilter.from || dateFilter.to);
  const days = React.useMemo(() => calendarMonthDays(month), [month]);
  const today = calendarDateKey();
  const focusDate = dateFilter[endpoint]?.startsWith(month) ? dateFilter[endpoint] : `${month}-01`;
  const onOpenDate = next => {
    if (next) {
      setMonth((dateFilter.from || dateFilter.to || today).slice(0, 7));
      setEndpoint(dateFilter.from && !dateFilter.to ? 'to' : 'from');
    }
    setOpen(value => next ? 'date' : value === 'date' ? null : value);
  };
  const selectDate = value => {
    const next = selectCalendarRange(dateFilter, endpoint, value);
    onDateFilterChange?.(next);
    setEndpoint(next.to ? 'from' : 'to');
    setMonth(value.slice(0, 7));
  };

  return <div className="project-toolbar album-library-controls" role="group" aria-label="相册排序与时间筛选">
    <GlassDropdownMenu over="edge" from="anchor" tempo="quick" modal={false}
      open={open === 'sort'} onOpenChange={next => setOpen(value => next ? 'sort' : value === 'sort' ? null : value)}>
      <GlassDropdownMenuTrigger className="album-library-trigger" aria-label={`排序：${current.short}`}>
        <IconSliders /><span>{current.short}</span>
      </GlassDropdownMenuTrigger>
      <GlassDropdownMenuContent align="start" className="mamage-scrollable-glass-menu gallery-action-menu" aria-labelledby={`${id}-sort`}>
        <span id={`${id}-sort`} className="sr-only">相册排序方式</span>
        <GlassMenuRadioGroup value={`${current.key}-${current.order}`} onValueChange={value => {
          const option = SORT_OPTIONS.find(item => `${item.key}-${item.order}` === value);
          if (option) onSortChange?.({ key: option.key, order: option.order });
        }}>
          {SORT_OPTIONS.map(option => <GlassMenuRadioItem key={`${option.key}-${option.order}`}
            value={`${option.key}-${option.order}`} aria-label={option.label} closeOnSelect>
            <span className="album-library-sort-option"><strong>{option.short}</strong><small>{option.detail}</small></span>
          </GlassMenuRadioItem>)}
        </GlassMenuRadioGroup>
      </GlassDropdownMenuContent>
    </GlassDropdownMenu>
    <GlassPopover from="anchor" tempo="quick" open={open === 'date'} onOpenChange={onOpenDate}>
      <GlassPopoverTrigger className="album-library-trigger" aria-label={`时间：${dateLabel(dateFilter)}`}
        title={hasDate ? `${dateFilter.from || '不限'} 至 ${dateFilter.to || '不限'}` : '按活动日期筛选'}>
        <IconTimelineFlow /><span>{dateLabel(dateFilter)}</span>
      </GlassPopoverTrigger>
      <GlassPopoverContent ref={panelRef} className="album-library-date-panel" over="edge" align="end"
        initialFocus={() => panelRef.current?.querySelector('[data-range-endpoint]')}>
        <GlassPopoverTitle className="sr-only">按时间筛选</GlassPopoverTitle>
        <div className="album-library-range-fields" role="group" aria-label="活动日期范围">
          {['from', 'to'].map(value => <button type="button" key={value} data-range-endpoint={value} aria-pressed={endpoint === value}
            aria-label={`${value === 'from' ? '开始日期' : '结束日期'}：${dateFilter[value] || '不限'}`} onClick={() => setEndpoint(value)}>
            <small>{value === 'from' ? '开始日期' : '结束日期'}</small><strong>{dateFilter[value] ? dateFilter[value].replace(/-/g, '.') : '不限'}</strong>
          </button>)}
        </div>
        <div className="album-library-calendar-header"><strong id={`${id}-month`}>{Number(month.slice(0, 4))} 年 {Number(month.slice(5))} 月</strong>
          <div><button type="button" aria-label="上个月" title="上个月" onClick={() => setMonth(value => shiftCalendarMonth(value, -1))}><IconChevronLeft /></button>
            <button type="button" aria-label="下个月" title="下个月" onClick={() => setMonth(value => shiftCalendarMonth(value, 1))}><IconChevronRight /></button></div>
        </div>
        <div className="album-library-calendar" ref={calendarRef} role="group" aria-labelledby={`${id}-month`}>
          <div className="album-library-weekdays" aria-hidden="true">{['一', '二', '三', '四', '五', '六', '日'].map(day => <span key={day}>{day}</span>)}</div>
          <div className="album-library-days">{days.map(value => {
            const selected = value === dateFilter.from || value === dateFilter.to;
            const inRange = dateFilter.from && dateFilter.to && value > dateFilter.from && value < dateFilter.to;
            return <button type="button" key={value} data-date={value} aria-label={value} aria-pressed={selected}
              aria-current={value === today ? 'date' : undefined} tabIndex={value === focusDate ? 0 : -1}
              className={`${selected ? 'is-selected' : ''}${inRange ? ' is-in-range' : ''}${!value.startsWith(month) ? ' is-outside' : ''}`}
              onClick={() => selectDate(value)} onKeyDown={event => {
                const index = days.indexOf(value);
                const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -(index % 7), End: 6 - index % 7 }[event.key];
                if (offset === undefined && !['PageUp', 'PageDown'].includes(event.key)) return;
                event.preventDefault();
                const target = offset === undefined ? `${shiftCalendarMonth(month, event.key === 'PageUp' ? -1 : 1)}-01` : shiftCalendarDay(value, offset);
                const dayButton = () => calendarRef.current?.querySelector(`[data-date="${target}"]`);
                if (target.slice(0, 7) !== month) {
                  focusAfterRender(dayButton, {preventScroll:true});
                  setMonth(target.slice(0, 7));
                } else dayButton()?.focus({preventScroll:true});
              }}>{Number(value.slice(-2))}</button>;
          })}</div>
        </div>
        <div className="album-library-date-actions"><button type="button" disabled={!hasDate} onClick={() => { onDateFilterChange?.({ from: '', to: '' }); setEndpoint('from'); }}>清空</button>
          <button type="button" onClick={() => { onDateFilterChange?.({ from: shiftCalendarDay(today, -29), to: today }); setMonth(today.slice(0, 7)); setEndpoint('from'); }}>近 30 天</button>
          <GlassPopoverClose>完成</GlassPopoverClose></div>
      </GlassPopoverContent>
    </GlassPopover>
    {hasDate && <button type="button" className="album-library-clear" aria-label="清除时间范围" title="清除时间范围"
      onClick={() => onDateFilterChange?.({ from: '', to: '' })}><IconClose /></button>}
  </div>;
}
