import React from 'react';
import { isComposingKey } from './utils/keyboard';
import useDeferredComponent from './ui/useDeferredComponent';

const loadTools = () => import(/* webpackChunkName: "article-checks" */ './NewsArticleToolPanel');
const tools = {
  press_release: { lead: '核对导语', captions: '图说', credits: '署名' },
  report_brief: { sections: '分节', figures: '进展数据', tables: '表格' },
};

export default function NewsArticleTools({ platform, doc, onAction, onTable }) {
  const [active, setActive] = React.useState(null);
  const { Component: ToolPanel, loading, failed, retry } = useDeferredComponent(loadTools, !!active);
  const id = React.useId();
  const trigger = React.useRef(null);
  return <div className="news-article-tools" onKeyDown={event => {
    if (active && event.key === 'Escape' && !isComposingKey(event) && event.currentTarget.contains(event.target)) {
      event.preventDefault();
      setActive(null);
      trigger.current?.focus();
    }
  }}>
    <div role="group" aria-label={platform === 'press_release' ? '新闻稿核对' : '简报编辑'}>
      {Object.entries(tools[platform]).map(([key, label]) => <button type="button" key={key}
        aria-controls={id} aria-expanded={key === active} onClick={event => {
          trigger.current = event.currentTarget;
          setActive(key === active ? null : key);
        }}>{label}</button>)}
    </div>
    <div id={id}>
      {active && !ToolPanel && loading && <span role="status">正在打开…</span>}
      {active && !ToolPanel && failed && <button type="button" onClick={retry}>工具未加载，点此重试</button>}
      {active && ToolPanel && <ToolPanel key={active} tool={active} doc={doc} onTable={onTable} onAction={(snapshot, action) => {
        const error = onAction(snapshot, action);
        if (!error) setActive(null);
        return error;
      }} />}
    </div>
  </div>;
}
