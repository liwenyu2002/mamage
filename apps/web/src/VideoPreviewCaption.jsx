import React from 'react';

export default function VideoPreviewCaption({ text }) {
  const viewport = React.useRef(null);
  const content = React.useRef(null);
  const [overflow, setOverflow] = React.useState(false);
  React.useLayoutEffect(() => {
    const box = viewport.current;
    const measure = () => setOverflow(box.scrollHeight > box.clientHeight + 1);
    box.scrollTop = 0;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [text]);

  return <>
    <div className="ve-preview-caption" ref={viewport} tabIndex={overflow ? 0 : undefined}
      role={overflow ? 'region' : undefined} aria-label={overflow ? '字幕全文' : undefined}>
      <span ref={content}>{text}</span>
    </div>
    {overflow && <small className="ve-caption-overflow" role="status">字幕超出安全区，可滚动查看全文</small>}
  </>;
}
