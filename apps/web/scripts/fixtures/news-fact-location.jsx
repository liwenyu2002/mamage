import React from 'react';
import { createRoot } from 'react-dom/client';
import NewsArticleEditor from '../../src/NewsArticleEditor';
import NewsFactReview from '../../src/NewsFactReview';

const initial = '第一处记录12人。\n\n![图为校长发言。](/photo.png)\n\n第二处记录12人。正文禁用词。';
const check = {
  issues: [
    { message: '核对第二处人数', found: '12人', snippet: '第二处记录12人。' },
    { message: '核对图说', found: '校长发言' },
    { message: '核对独立标题', found: '校运会', snippet: '春季校运会' },
    { message: '重复人数缺少上下文', found: '12人' },
    { type: 'location', expect: '报告厅' },
  ],
  forbiddenHits: [{ word: '禁用词' }],
};

function App() {
  const [markdown, setMarkdown] = React.useState(initial);
  const [title, setTitle] = React.useState('春季校运会');
  const [request, setRequest] = React.useState(null);
  const [edits, setEdits] = React.useState(0);
  const [selections, setSelections] = React.useState(0);
  const [undos, setUndos] = React.useState(0);
  const locate = issue => setRequest(prev => ({ issue, nonce: (prev?.nonce ?? 0) + 1 }));
  return <>
    <button onClick={() => { setMarkdown('# 新稿标题'); locate({ found: '新稿标题' }); }}>切换到带标题稿件</button>
    <button onClick={() => { setMarkdown(''); setTitle(''); }}>清空稿件</button>
    <output data-testid="edits">{edits}</output>
    <output data-testid="selections">{selections}</output>
    <output data-testid="undos">{undos}</output>
    <NewsFactReview check={check} onLocate={locate} onCollapse={() => {}} />
    <NewsArticleEditor markdown={markdown} title={title} photos={[]} locateRequest={request}
      onChange={value => { setMarkdown(value); setEdits(n => n + 1); }} onChangeTitle={setTitle}
      onSelectionChange={value => { if (value) setSelections(n => n + 1); }} onUndo={() => setUndos(n => n + 1)} />
  </>;
}

createRoot(document.getElementById('app')).render(<App />);
