import React from 'react';
import { isComposingKey } from './utils/keyboard';
import { leadDates } from './utils/newsArticleReview';
import { articleToolItems } from './utils/newsArticleTools';

const hints = {
  lead: '对照活动记录核实日期、地点、单位和主要结果。',
  captions: '点选图说，核实人物顺序、活动环节和摄影署名。',
  credits: '点选署名回到原文，对照供稿单核实姓名、供稿单位和图片来源。',
  sections: '点选小标题可回到对应分节。',
  figures: '点选数字回到原文，核对统计时段、单位和口径。',
  tables: '普通表格可逐格编辑并导出为 Word 表格。复杂表格请点选原文核对。',
};
const empty = {
  lead: '尚未找到导语，请检查首段正文。',
  captions: '正文中还没有独立配图。',
  credits: '未识别到署名，请先核对导语、图说和文末，再按供稿单补写。',
  sections: '还没有分节标题。',
  figures: '未找到阿拉伯数字。',
  tables: '正文中还没有表格。',
};

function creditSelections(item) {
  if (item.label !== '图说') return [item];
  const part = (value, offset, context) => {
    const from = item.from + offset;
    return { ...item, value, context, from, to: from + value.length };
  };
  const credits = [...item.value.matchAll(/[（(](?:(?:通讯员|记者|摄影|供稿|供图|图源|图片来源)[^()（）]+|[^()（）]+摄)[）)]/g)];
  if (credits.length) {
    const context = item.value.slice(0, credits[0].index).trim();
    return credits.map(match => part(match[0], match.index, context));
  }
  // Split only at explicit role labels. Keep names and units together.
  const role = /(?:^|\s)(?:文字|文案|撰稿|供稿|摄影|摄像|供图|图源|图片来源|编辑|责编|责任编辑|校对|审核|初审|复审|终审|文|图)\s*[：:｜|]/g;
  const starts = Array.from(item.value.matchAll(role), match => match.index + (/^\s/.test(match[0]) ? 1 : 0));
  if (!starts.length) return [item];
  const context = item.value.slice(0, starts[0]).trim();
  return starts.map((start, i) => part(item.value.slice(start, starts[i + 1]).trimEnd(), start, context));
}

export default function NewsArticleToolPanel({ tool, doc, onAction, onTable }) {
  const [limit, setLimit] = React.useState(30);
  const [line, setLine] = React.useState('');
  const [error, setError] = React.useState('');
  const items = React.useMemo(() => {
    const entries = articleToolItems(doc, tool);
    return tool === 'credits' ? entries.flatMap(creditSelections) : entries;
  }, [doc, tool]);
  const lead = tool === 'lead' && items[0];
  const dates = lead ? leadDates(lead) : [];
  const credits = tool === 'credits';
  const appendLine = () => {
    const text = line.trim();
    if (text) setError(onAction(doc, credits ? { credit: text } : { heading: text }) || '');
  };
  return <div className="news-article-tool-panel">
    <p>{items.length ? hints[tool] : empty[tool]}</p>
    {lead && !dates.length && <p>导语中未识别到具体月日，请与活动记录核对。</p>}
    {dates.length > 1 && <p>导语中有多处日期，请分别核对活动日期和发稿日期。</p>}
    {dates.map((date, index) => <button key={date.from} type="button"
      onClick={() => setError(onAction(doc, { locate: date }) || '')}>
      核对日期 · {date.value}{dates.length > 1 && `（第 ${index + 1} 处）`}
    </button>)}
    {tool === 'captions' && !items.length && <button type="button"
      onClick={() => setError(onAction(doc, { appendPhoto: true }) || '')}>在文末插图</button>}
    {(tool === 'sections' || (credits && !items.length)) && <div className="news-brief-section">
      <input aria-label={credits ? '补写署名' : '新增分节标题'} value={line}
        placeholder={credits ? '供稿｜姓名或单位' : '输入分节标题'} onChange={event => setLine(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !isComposingKey(event)) { event.preventDefault(); appendLine(); }
        }} />
      <button type="button" disabled={!line.trim()} onClick={appendLine}>{credits ? '添加到文末' : '在文末加节'}</button>
    </div>}
    {tool === 'tables' && <button type="button" onClick={() => onTable({ doc })}>插入进展表</button>}
    {error && <p role="alert">{error}</p>}
    {items.length > 0 && <div className="news-article-tool-list">
      {items.slice(0, limit).map(item => <button key={item.from} type="button"
        onClick={() => {
          if (item.table) onTable({ doc, target: item });
          else setError(onAction(doc, { locate: item }) || '');
        }}>
        <strong>{item.label}</strong>
        <span>{item.context && `${item.context} `}{item.value || (tool === 'captions' ? '补写图说' : '空标题')}</span>
        {tool === 'lead' && <small>{[...item.value.replace(/\s/g, '')].length} 字</small>}
        {item.table && <small>{item.table.rows.length - 1} 行 · 编辑</small>}
      </button>)}
      {items.length > limit && <button type="button" onClick={() => setLimit(limit + 30)}>查看更多（余 {items.length - limit} 项）</button>}
    </div>}
  </div>;
}
