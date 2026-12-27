import React from 'react';
import NativeDialog from './ui/NativeDialog';
import './BriefTableEditor.css';
import { BRIEF_COLUMNS, BRIEF_GRID_LIMIT, briefTableMarkdown, pasteBriefCells } from './utils/briefTable';

export default function BriefTableEditor({ target, onClose, onApply }) {
  const titleId = React.useId();
  const [rows, setRows] = React.useState(() => target?.table.rows || [
    BRIEF_COLUMNS, BRIEF_COLUMNS.map(() => ''),
  ]);
  const [error, setError] = React.useState('');
  const width = rows[0].length;
  const change = (i, j, value) => {
    setRows(previous => previous.map((row, r) => i !== r ? row : row.map((cell, c) => j === c ? value : cell)));
    setError('');
  };
  const paste = (event, i, j) => {
    const result = pasteBriefCells(event.clipboardData.getData('text/plain'), rows, i, j);
    if (!result) return;
    event.preventDefault();
    if (result.error) return setError(result.error);
    setRows(result.rows);
    setError('');
  };
  const submit = () => {
    if (rows === target?.table.rows) { onClose(); return; }
    if (rows[0].some(cell => !cell.trim())) return setError('请填写每一列的表头。');
    if (!rows.slice(1).some(row => row.some(cell => cell.trim()))) return setError('请至少填写一项工作进展。');
    const markdown = briefTableMarkdown(rows, target?.table);
    setError(onApply({ markdown, target }) || '');
  };
  return <NativeDialog className="news-brief-table" aria-labelledby={titleId} onDismiss={onClose}>
    <h3 id={titleId}>{target ? `编辑${target.label}` : '插入进展表'}</h3>
    <p>首行为表头，可从电子表格粘贴多行。{target ? '保存后更新原表。' : '填写后插入简报末尾。'}</p>
    <div className="news-brief-grid">
      <table aria-label="进展表"><tbody>{rows.map((row, i) => <tr key={i}>
        {row.map((cell, j) => <td key={j}>
          <input type="text" aria-label={i ? `第 ${i} 行第 ${j + 1} 列` : `表头第 ${j + 1} 列`}
            value={cell} onPaste={event => paste(event, i, j)} onChange={event => change(i, j, event.target.value)} />
        </td>)}
      </tr>)}</tbody></table>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="news-brief-buttons">
      <button type="button" disabled={(rows.length + 1) * width > BRIEF_GRID_LIMIT}
        onClick={() => setRows([...rows, Array(width).fill('')])}>加一行</button>
      <button type="button" disabled={rows.length * (width + 1) > BRIEF_GRID_LIMIT}
        onClick={() => setRows(rows.map(row => [...row, '']))}>加一列</button>
      <button type="button" disabled={rows.length <= 2 || rows.at(-1).some(Boolean)}
        onClick={() => setRows(rows.slice(0, -1))}>删末空行</button>
      <button type="button" disabled={width <= 1 || rows.some(row => row.at(-1))}
        onClick={() => setRows(rows.map(row => row.slice(0, -1)))}>删末空列</button>
    </div>
    <div className="news-brief-buttons">
      <button type="button" onClick={onClose}>取消</button>
      <button type="button" className="news-brief-save" onClick={submit}>{target ? '保存表格' : '插入表格'}</button>
    </div>
  </NativeDialog>;
}
