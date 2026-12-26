import React from 'react';
import { Button, Modal, SegmentedControl, Toast } from './ui';
import { listRenderPublications } from './services/videoPublications';
import { copyText } from './utils/clipboard';
import { videoPublicationPlatforms, videoPublicationText } from './utils/videoPublication.mjs';

// The MP4 is immutable. Never substitute the current editor contents for a missing snapshot.
function CapturedCopy({ jobId, headers, count, onDenied }) {
  const [state, setState] = React.useState(null);
  const [attempt, retry] = React.useReducer(value => value + 1, 0);
  const [selected, select] = React.useState('');
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState(null);
    listRenderPublications(jobId, headers, { signal }).then(({ items }) => {
      if (signal.aborted) return;
      if (!Array.isArray(items) || items.length !== count || new Set(items.map(item => item.platform)).size !== count ||
          !items.every(item => Object.hasOwn(videoPublicationPlatforms, item.platform)
            && typeof item.draft?.body === 'string' && typeof item.draft?.topics === 'string')) {
        throw new Error('导出文案不完整');
      }
      setState({ items });
    }).catch(error => {
      if (signal.aborted) return;
      if ([401, 403, 404].includes(error.status)) onDenied();
      else setState({ error: true });
    });
    return () => controller.abort();
  }, [jobId, headers, count, attempt, onDenied]);

  if (!state) return <p role="status">正在读取导出时的文案…</p>;
  if (state.error) return <div className="ve-captured-copy">
    <p role="alert">暂时无法读取这次导出的文案。</p>
    <Button onClick={retry}>重试</Button>
  </div>;
  const options = Object.entries(videoPublicationPlatforms)
    .filter(([key]) => state.items.some(item => item.platform === key))
    .map(([value, label]) => ({ value, label }));
  const { platform, draft } = state.items.find(item => item.platform === (selected || options[0].value));
  const title = draft.title?.trim();
  const body = videoPublicationText(draft);
  async function copy(value, label) {
    try { await copyText(value); Toast.success(`已复制${videoPublicationPlatforms[platform]}${label}`); }
    catch { Toast.warning('复制失败，请选中文字手动复制'); }
  }
  return <div className="ve-captured-copy">
    {count > 1
      ? <SegmentedControl label="成片平台" value={platform} options={options} onChange={select} />
      : <strong>{videoPublicationPlatforms[platform]}</strong>}
    <article key={platform} aria-label={videoPublicationPlatforms[platform] + '导出文案'}>
      {title && <h3>{title}</h3>}
      <p>{body || (!title && '这次导出没有填写文案。')}</p>
    </article>
    <div>
      {title && <Button onClick={() => copy(title, '标题')}>复制标题</Button>}
      {body && <Button type="primary" onClick={() => copy(body, '文案')}>复制文案</Button>}
    </div>
  </div>;
}

export default function VideoRenderPublications({ jobId, version, headers, count, onDenied }) {
  const [open, setOpen] = React.useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>随片文案</button>
    {open && <Modal visible title={version ? `导出时的文案 · 剪辑 v${version}` : '导出时的文案'}
      width={560} onCancel={() => setOpen(false)} footer={null}>
      <CapturedCopy jobId={jobId} headers={headers} count={count} onDenied={onDenied} />
    </Modal>}
  </>;
}
