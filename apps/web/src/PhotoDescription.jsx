import React from 'react';
import SearchMatchText from './SearchMatchText';
import { IconChevronRight } from './ui/icons';
import { Toast } from './ui';
import { copyText } from './utils/clipboard';

function PersonObservations({ photoId, loadPeople }) {
  const [open, setOpen] = React.useState(false);
  const [result, setResult] = React.useState(null);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    if (!open || !photoId || !loadPeople) return undefined;
    const controller = new AbortController();
    setResult(null);
    setError('');
    let timer;
    let attempt = 0;
    const load = async () => {
      const deadline = setTimeout(() => {
        if (!controller.signal.aborted) { setError('人物观察暂不可用'); setResult(null); controller.abort(); }
      }, 8000);
      try {
        const value = await loadPeople(photoId, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setResult(value);
        setError('');
        if (value?.status === 'incomplete' && ++attempt < 15) timer = setTimeout(load, 4000);
      } catch (err) {
        if (!controller.signal.aborted) {
          setResult(null);
          setError(err?.status === 403 ? '暂无人物查看权限' : '人物观察暂不可用');
        }
      } finally { clearTimeout(deadline); }
    };
    void load();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, photoId, loadPeople]);
  const people = Array.isArray(result?.people) ? result.people : [];
  return (
    <details className="viewer-photo-details viewer-person-observations" onClick={event => event.stopPropagation()}
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>人物观察<IconChevronRight aria-hidden="true" /></summary>
      {open ? <div className="viewer-person-observation-list" aria-live="polite">
        {error || (!result ? '加载中' : !people.length ? '暂无人物观察' : '')}
        {people.map(person => <div className="viewer-person-observation" key={person.faceId}>
          <strong>{person.personName || `人物 ${person.faceNo || ''}`}</strong>
          {person.personName && <span className="viewer-person-position">{person.identityLabel ||
            (person.identityStatus === 'confirmed' ? '归属来源未记录' : '候选人物待核对')}</span>}
          {!person.personName && person.reviewReason && <span className="viewer-person-position">待核对 · {person.reviewReason}</span>}
          {person.status === 'ready' ? <>
            {person.position ? <span className="viewer-person-position">{person.position}</span> : null}
            {[['衣着', [person.clothing?.upper, person.clothing?.lower].filter(Boolean).join('，')],
              ['动作', (person.actions || []).join('，')], ['手持物', (person.heldObjects || []).join('，')]]
              .filter(([, value]) => value).map(([label, value]) => <div key={label}><b>{label}</b><span>{value}</span></div>)}
            {person.description ? <div className="viewer-person-observation-description">{person.description}</div> : null}
          </> : <span className="viewer-person-position">{person.status === 'uncertain' ? '头身关系不确定，未绑定衣着与动作' : '尚未分析'}</span>}
        </div>)}
      </div> : null}
    </details>
  );
}

const sourceLabels = new Map([['editor', '人工编辑'], ['ai', 'AI 生成']]);

export function PhotoFieldLabel({ name, source }) {
  const label = sourceLabels.get(source);
  return <>{name}{label && <small> · {label}</small>}</>;
}

function SourceCaption({ name, source }) {
  return sourceLabels.has(source) ? <div className="viewer-metadata-source"><PhotoFieldLabel name={name} source={source} /></div> : null;
}

function PhotoTextDetails({ label, text, copyLabel, matchTerm }) {
  const paragraph = React.useRef(null);
  if (typeof text !== 'string' || !text.trim()) return null;
  const copy = async () => {
    const source = paragraph.current;
    try {
      await copyText(text);
      Toast.success('已复制图中文字');
    } catch {
      if (!source?.isConnected || source.textContent !== text) return;
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      Toast.info('请手动复制图中文字');
    }
  };
  return <details className="viewer-photo-details" open={matchTerm ? true : undefined} onClick={event => event.stopPropagation()}>
    <summary>{label}<IconChevronRight aria-hidden="true" /></summary>
    <p ref={paragraph}><SearchMatchText text={text} term={matchTerm} /></p>
    {copyLabel && <button type="button" className="viewer-copy-text" onClick={copy}>{copyLabel}</button>}
  </details>;
}

export default function PhotoDescription({ photoId, matchEvidence, summary, descriptionSource, tags, tagsSource, initialDetail, initialOcr, initialPeopleEnabled, analysisStatus, loadPhoto, loadPeople }) {
  const [loaded, setLoaded] = React.useState(null);
  const needsDetail = initialDetail === undefined || initialOcr === undefined || initialPeopleEnabled === undefined;
  React.useEffect(() => {
    if (!photoId || !loadPhoto || !needsDetail
      || ['pending', 'queued', 'running', 'processing'].includes(analysisStatus)) return;
    const controller = new AbortController();
    loadPhoto(photoId, { signal: controller.signal, timeoutMs: 8000 }).then(photo => {
      if (!controller.signal.aborted) setLoaded({ id: photoId, photo });
    }).catch(() => {});
    return () => controller.abort();
  }, [photoId, needsDetail, analysisStatus, loadPhoto]);
  const photo = loaded && loaded.id === photoId ? loaded.photo : null;
  const detail = initialDetail === undefined ? photo?.detailedDescription : initialDetail;
  const ocr = initialOcr === undefined ? photo?.ocrText : initialOcr;
  const peopleEnabled = initialPeopleEnabled ?? photo?.personObservationsEnabled;
  return (
    <>
      {summary && <><SourceCaption name="图注" source={descriptionSource} /><div className="viewer-description">{summary}</div></>}
      <PhotoTextDetails label="详细描述" text={detail} />
      <PhotoTextDetails label="图中文字 · AI 识别" text={ocr} copyLabel="复制图中文字"
        matchTerm={matchEvidence?.source === 'ocr' ? matchEvidence.text : undefined} />
      {peopleEnabled && loadPeople ? <PersonObservations key={photoId} photoId={photoId} loadPeople={loadPeople} /> : null}
      {tags?.length > 0 && <><SourceCaption name="标签" source={tagsSource} />
        <div className="viewer-semantic-tags">{tags.map((tag, i) => <span key={i} className="viewer-semantic-tag">{tag}</span>)}</div></>}
    </>
  );
}
