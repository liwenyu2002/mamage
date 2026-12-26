import React from 'react';
import { FileInput } from 'lucide-react';
import { Button } from './ui';
import { intelFileError, parseActivityIntel } from './utils/activityIntelImport';
import './ActivityIntelImport.css';

const PAGE_SIZE = 20;

export default function ActivityIntelImport({ onChoose }) {
  const picker = React.useRef(null);
  const trigger = React.useRef(null);
  const readId = React.useRef(0);
  const hintId = React.useId();
  const [result, setResult] = React.useState(null);
  const [limit, setLimit] = React.useState(PAGE_SIZE);

  function clear() {
    readId.current += 1;
    setResult(null);
    setLimit(PAGE_SIZE);
    trigger.current?.focus({ preventScroll: true });
  }

  async function readFile(event) {
    event.stopPropagation();
    const input = event.currentTarget;
    const file = input.files?.[0];
    // Keep the file out of the parent form and allow reselecting the same export.
    input.value = '';
    if (!file) return clear();
    const id = ++readId.current;
    const error = intelFileError(file);
    if (error) return setResult({ error });

    setResult({ loading: true });
    try {
      const json = await file.text();
      if (id === readId.current && picker.current) setResult(parseActivityIntel(json));
    } catch {
      if (id === readId.current && picker.current) setResult({ error: '读取失败，请重新选择 JSON 文件。' });
    }
  }

  const articles = result?.articles;
  return (
    <div className="activity-intel-import" onKeyDown={event => {
      if (result && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        clear();
      }
    }}>
      <input hidden ref={picker} type="file" accept=".json,application/json" aria-label="选择情报引擎检索结果"
        onInput={event => event.stopPropagation()} onChange={readFile} />
      <div className="activity-intel-actions">
        <Button ref={trigger} htmlType="button" size="small" icon={<FileInput />} aria-describedby={hintId}
          onClick={() => { clear(); picker.current?.click(); }}>从情报引擎导入</Button>
        {result && <Button htmlType="button" size="small" theme="borderless" onClick={clear}>
          {result.error ? '清除' : '取消'}
        </Button>}
        <span id={hintId} role="status">
          {result?.loading ? '正在本机读取…' : articles
            ? `共 ${articles.length} 篇，选择一篇填入，不会自动提交。`
            : '仅在本机读取 JSON（上限 1 MB），不上传文件。'}
        </span>
      </div>
      {result?.error && <div className="activity-intel-error" role="alert">{result.error}</div>}
      {articles && (
        <div className="activity-intel-list" role="group" aria-label="选择一篇报道填入">
          {articles.slice(0, limit).map(({ article, source }, index) => (
            <button type="button" className="activity-intel-choice" key={index} onClick={() => {
              onChoose(article);
              clear();
            }}>
              <strong>{article.title}</strong>
              <span className="activity-intel-meta">
                {article.channel} · {source} · {article.publishedAt || '发文日期未知'}
              </span>
              <span className="activity-intel-summary">{article.summary || '暂无要点'}</span>
              <span className="activity-intel-pick">填入</span>
            </button>
          ))}
          {limit < articles.length && (
            <Button htmlType="button" size="small" onClick={() => setLimit(count => count + PAGE_SIZE)}>显示更多</Button>
          )}
        </div>
      )}
    </div>
  );
}
