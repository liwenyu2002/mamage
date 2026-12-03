import React from 'react';

export default function PhotoTagPreview({ analysis, descriptionId, children }) {
  const [pointed, setPointed] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const tags = analysis?.tags.slice(0, 5) || [];
  const status = analysis?.pending ? '分析中' : analysis?.failed && !tags.length ? '分析失败' : '';
  const show = analysis && (pointed || focused || analysis.pending || analysis.failed);
  return <div style={{ position:'relative' }}
    onPointerEnter={event => { if (analysis && event.pointerType !== 'touch') setPointed(true); }}
    onPointerLeave={() => setPointed(false)}
    onFocus={() => { if (analysis) setFocused(true); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
    {children}
    {analysis && <span hidden id={descriptionId}>{[status, ...tags].filter(Boolean).join('、') || '暂无标签'}</span>}
    {show && <div aria-hidden="true" className={`detail-tag-overlay${analysis.pending ? ' is-analysis-pending' : ''}${analysis.failed ? ' is-analysis-failed' : ''}`}>
      {status || tags.length ? <div className="detail-tag-strip">
        {status && <span className={`detail-tag-chip detail-tag-chip--${analysis.pending ? 'analysis' : 'failed'}`}>
          {analysis.pending && <span className="detail-analysis-dot" />}{status}
        </span>}
        {tags.map((tag, index) => <span key={index} className="detail-tag-chip">{tag}</span>)}
      </div> : <span className="detail-tag-empty">暂无标签</span>}
    </div>}
  </div>;
}
