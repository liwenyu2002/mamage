import React from 'react';
import usePagedItems from './usePagedItems';
import FaceThumbnail from './FaceThumbnail';
import { Button, Input, SegmentedControl, Toast } from './ui';
import { IconSearch } from './ui/icons';
import { getPersonFaces, listFacePersons, mergeFacePersons, updateFacePerson } from './services/photoService';
import './FacePersonMerge.css';

function personLabel(person) {
  const id = person?.personId || person?.id || '';
  return String(person?.displayName || person?.name || '').trim() || `人物 #${id}`;
}

const faceId = face => String(face.faceId);
const personId = person => String(person.personId || person.id);

function useFaceSample(personId) {
  const loadPage = React.useCallback(async (page, signal) => {
    const data = await getPersonFaces({ personId, page, pageSize: 4, order: 'albums', signal });
    return { ...data, list: data.faces || [] };
  }, [personId]);
  return usePagedItems(loadPage, { enabled: Boolean(personId), keyOf: faceId });
}

// 同名消歧与档案补全：工号/部门/职位/别名/重要级，直接写在人物档案上。
function PersonProfileEditor({ person, onSaved }) {
  const id = String(person?.personId || person?.id || '');
  const [open, setOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [draft, setDraft] = React.useState({});
  const original = React.useRef({});
  const start = () => {
    original.current = { personName: person?.name || person?.personName || '', employeeNo: person?.employeeNo || '', department: person?.department || '',
      title: person?.title || '', alias: person?.alias || '', importance: String(person?.importance ?? 0),
      note: person?.note || '' };
    setDraft(original.current);
    setError(''); setOpen(true);
  };
  const changes = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== original.current[key]));
  const changed = Object.keys(changes).length > 0;
  const save = async () => {
    if (!changed || saving) return;
    setSaving(true); setError('');
    try {
      const fields = { ...changes };
      if (fields.importance !== undefined) fields.importance = Number(fields.importance);
      const saved = await updateFacePerson({ personId: id, ...fields });
      Toast.success('人物资料已保存');
      setOpen(false);
      try { onSaved?.(id, saved?.person, fields); } catch (e) { console.warn('refresh person failed', e); }
    } catch (e) { setError(e?.userMessage || e?.message || '保存失败'); }
    finally { setSaving(false); }
  };
  return (
    <div className="person-profile-editor">
      {!open ? (
        <button type="button" className="person-profile-toggle" onClick={start}>
          资料{person?.employeeNo || person?.department ? `：${[person?.employeeNo, person?.department].filter(Boolean).join(' · ')}` : '（补工号/部门可区分同名）'}
        </button>
      ) : (
        <div className="person-profile-form">
          <label>姓名<Input disabled={saving} value={draft.personName} onChange={v => setDraft(d => ({ ...d, personName: v }))} /></label>
          <label>学工号<Input disabled={saving} value={draft.employeeNo} onChange={v => setDraft(d => ({ ...d, employeeNo: v }))} placeholder="用于区分同名人物" /></label>
          <label>部门/院系<Input disabled={saving} value={draft.department} onChange={v => setDraft(d => ({ ...d, department: v }))} /></label>
          <label>职位/身份<Input disabled={saving} value={draft.title} onChange={v => setDraft(d => ({ ...d, title: v }))} /></label>
          <label>别名<Input disabled={saving} value={draft.alias} onChange={v => setDraft(d => ({ ...d, alias: v }))} placeholder="逗号分隔，如：小名、英文名" /></label>
          <label>重要级
            <SegmentedControl value={String(draft.importance)} onChange={v => setDraft(d => ({ ...d, importance: v }))} options={[
              { value: '0', label: '普通' }, { value: '1', label: '关注' }, { value: '2', label: '重要' }, { value: '3', label: '公众人物' },
            ]} />
          </label>
          <label>备注<Input disabled={saving} value={draft.note} onChange={v => setDraft(d => ({ ...d, note: v }))} /></label>
          {error ? <p className="person-profile-error" role="alert">{error}</p> : null}
          <div className="person-profile-actions">
            <Button size="small" theme="borderless" disabled={saving} onClick={() => setOpen(false)}>取消</Button>
            <Button size="small" theme="solid" type="primary" disabled={!changed || saving} loading={saving} onClick={save}>保存资料</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function FaceSample({ person, sample, references, onToggle }) {
  const name = personLabel(person);
  return (
    <div className="person-merge-sample">
      <div className="person-merge-sample-heading">
        <strong>{name}</strong>
        <span>#{person?.personId || person?.id} · {sample.page ? `${sample.total} 张人脸` : sample.error ? '读取失败' : '正在读取人脸'}</span>
      </div>
      <div className="person-merge-faces" aria-label={`${name}的人脸预览`} aria-busy={sample.busy}>
        {sample.items.map((face, index) => (
          <div key={face.faceId} className="person-merge-face" title={face.projectName || undefined}>
            {onToggle && face.avatarDataUrl ? (
              <button type="button" className="person-reference-choice"
                aria-label={`将${name}的第 ${index + 1} 张人脸用作人工参考照${face.projectName ? '，' + face.projectName : ''}`}
                aria-pressed={references.has(face.faceId)} onClick={() => onToggle(face.faceId)}>
                <FaceThumbnail face={face} />
                {references.has(face.faceId) && <span aria-hidden="true">✓</span>}
              </button>
            ) : <FaceThumbnail face={face} />}
            {face.projectName && <small>{face.projectName}</small>}
          </div>
        ))}
      </div>
      {sample.busy && <span className="person-merge-list-message" role="status">正在读取人脸…</span>}
      {sample.page > 0 && !sample.items.length && <span className="person-merge-list-message">暂无人脸</span>}
      {sample.error && <div className="person-merge-sample-error" role="alert">{sample.error}
        <Button size="small" theme="borderless" onClick={sample.loadNext}>重试</Button>
      </div>}
      {sample.hasMore && !sample.error && <Button size="small" theme="borderless" disabled={sample.busy} onClick={sample.loadNext}>更多人脸</Button>}
    </div>
  );
}

function PersonOption({ person, selected, disabled, onPick }) {
  const id = String(person.personId || person.id);
  const affiliation = [person.department, person.title, person.employeeNo].filter(Boolean).join(' · ');
  return <button type="button" className={`person-merge-result${selected ? ' is-selected' : ''}`}
    aria-pressed={selected} disabled={disabled} onClick={() => onPick(person)}>
    <span className="person-merge-result-name">{person.name || personLabel(person)}
      {affiliation ? <small>{affiliation}</small> : null}</span>
    <span className="person-merge-result-meta">#{id}{person.faceCount != null ? ` · ${person.faceCount} 张人脸` : ''}</span>
  </button>;
}

export function FaceLabelChoice({ name, candidates, onConfirm, saving, error }) {
  const [selectedId, setSelectedId] = React.useState(null);
  const selected = candidates.find(person => person.personId === selectedId);
  const sample = useFaceSample(selected?.personId || '');
  return <section className="person-merge person-label-choice" aria-label={name ? '选择同名人物' : '核对候选人物'}>
    <strong>{name ? `选择「${name}」对应的人物` : '上次识别的候选人物'}</strong>
    <div className="person-merge-results">
      {candidates.map(person => <PersonOption key={person.personId} person={person}
        selected={selected?.personId === person.personId} disabled={saving} onPick={person => setSelectedId(person.personId)} />)}
    </div>
    {error && <span className="person-merge-submit-error" role="alert">{error}</span>}
    {selected && <FaceSample person={selected} sample={sample} />}
    <div className="person-merge-actions"><Button size="small" type="primary" disabled={!selected || saving}
      onClick={() => onConfirm(selected.personId)}>关联到所选人物</Button></div>
  </section>;
}

export default function FacePersonMerge({ currentPerson, initialQuery = '', onCancel, onMerged, onProfileSaved }) {
  const currentId = String(currentPerson?.personId || '');
  const [query, setQuery] = React.useState(() => initialQuery.trim());
  const term = query.trim();
  const loadPeople = React.useCallback(async (page, signal) => {
    const data = await listFacePersons({ q: term, page, pageSize: 20, signal });
    return { ...data, list: (data.list || []).filter(person => personId(person) !== currentId) };
  }, [term, currentId]);
  const { items: rows, busy: listLoading, hasMore, error: listError, loadNext, updateItems } =
    usePagedItems(loadPeople, { delay: term ? 250 : 0, keyOf: personId });
  const [selected, setSelected] = React.useState(null);
  const [keep, setKeep] = React.useState('selected');
  const [step, setStep] = React.useState('select');
  const [submitting, setSubmitting] = React.useState(false);
  const submittingRef = React.useRef(false);
  const [submitError, setSubmitError] = React.useState('');
  const currentSample = useFaceSample(currentId);
  const selectedId = String(selected?.personId || selected?.id || '');
  const selectedSample = useFaceSample(selectedId);
  const [references, setReferences] = React.useState(() => new Set());
  const toggleReference = id => setReferences(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const referenceFaceIds = [...currentSample.items, ...selectedSample.items]
    .filter(face => face.avatarDataUrl && references.has(face.faceId)).map(face => face.faceId);

  const onQueryChange = (value) => {
    setQuery(value);
    setSelected(null);
    setReferences(new Set());
    setStep('select');
  };

  const profileSaved = (id, person, fields) => {
    const update = row => {
      if (!row || String(row.personId || row.id) !== id) return row;
      const next = { ...row, ...fields, ...person };
      next.name = person?.name ?? fields.personName ?? row.name;
      next.displayName = [next.name, next.department || next.title].filter(Boolean).join(' · ');
      return next;
    };
    updateItems(list => list.map(update));
    setSelected(update);
    onProfileSaved?.(id, person, fields);
  };

  const previewReady = currentSample.page > 0 && selectedSample.page > 0;
  const target = keep === 'current' ? currentPerson : selected;
  const source = keep === 'current' ? selected : currentPerson;
  const sourceCount = keep === 'current' ? selectedSample.total : currentSample.total;

  const confirmMerge = async () => {
    if (submittingRef.current || !previewReady || !selectedId || selectedId === currentId) return;
    const targetPersonId = keep === 'current' ? currentId : selectedId;
    const sourcePersonId = keep === 'current' ? selectedId : currentId;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError('');
    try {
      const result = await mergeFacePersons({ targetPersonId, sourcePersonIds: [sourcePersonId],
        referenceFaceIds,
      });
      try { onMerged?.(result); } catch (error) { console.warn('refresh merged person failed', error); }
      Toast.success(`已合并 ${result?.movedFaces ?? sourceCount} 张人脸，已记录纠正`);
    } catch (error) {
      setSubmitError(error?.userMessage || error?.message || '合并失败，请重试');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <section className="person-merge" aria-label="合并人物">
      <div className="person-merge-heading">
        <strong>合并人物</strong>
        <span>{step === 'confirm' ? '确认保留与删除的档案' : '选择同一个人的另一份档案'}</span>
      </div>

      {step === 'select' ? (
        <>
          <div className="person-merge-search">
            <IconSearch aria-hidden="true" />
            <Input value={query} onChange={onQueryChange} placeholder="搜索姓名或人物 ID" aria-label="搜索待合并人物" />
          </div>
          <div className="person-merge-results" aria-label="人物搜索结果">
            {rows.map(person => <PersonOption key={person.personId || person.id} person={person}
              selected={String(person.personId || person.id) === selectedId}
              onPick={next => { if (next !== selected) setReferences(new Set()); setSelected(next); setSubmitError(''); }} />)}
            {listLoading ? <span className="person-merge-list-message">正在查找人物…</span> : null}
            {!listLoading && !listError && !rows.length ? <span className="person-merge-list-message">没有其他人物档案</span> : null}
            {listError ? (
              <div className="person-merge-list-message is-error">
                <span>{listError}</span>
                <Button size="small" theme="borderless" onClick={loadNext}>重试</Button>
              </div>
            ) : null}
            {hasMore && !listLoading && !listError ? (
              <Button size="small" theme="borderless" onClick={loadNext}>加载更多</Button>
            ) : null}
          </div>

          {selected ? (
            <>
              <p className="person-reference-hint">可从不同相册点选清晰、确认无误的人脸，用作人工参考照。</p>
              <div className="person-merge-compare">
                <div>
                  <FaceSample person={currentPerson} sample={currentSample} references={references} onToggle={toggleReference} />
                  <PersonProfileEditor key={currentId} person={currentPerson} onSaved={profileSaved} />
                </div>
                <div>
                  <FaceSample person={selected} sample={selectedSample} references={references} onToggle={toggleReference} />
                  <PersonProfileEditor key={selectedId} person={selected} onSaved={profileSaved} />
                </div>
              </div>
              <SegmentedControl label="保留的人物档案" value={keep} onChange={setKeep} options={[
                { value: 'selected', label: '保留选中人物' },
                { value: 'current', label: '保留当前人物' },
              ]} />
            </>
          ) : null}
        </>
      ) : (
        <div className="person-merge-confirm">
          <div><span>保留</span><strong>{personLabel(target)} · #{target?.personId || target?.id}</strong></div>
          <div><span>合并并删除</span><strong>{personLabel(source)} · #{source?.personId || source?.id}</strong></div>
          {referenceFaceIds.length > 0 && <p>已点选 {referenceFaceIds.length} 张人工参考照。</p>}
          <p>{sourceCount} 张人脸将转入保留的人物档案。照片不会删除，但原人物档案会被删除，此操作无法一键撤销。</p>
        </div>
      )}

      {submitError ? <div className="person-merge-submit-error" role="alert">{submitError}</div> : null}
      <div className="person-merge-actions">
        <Button size="small" theme="borderless" disabled={submitting} onClick={step === 'confirm' ? () => { setSubmitError(''); setStep('select'); } : onCancel}>
          {step === 'confirm' ? '返回' : '取消'}
        </Button>
        {step === 'confirm' ? (
          <Button size="small" theme="solid" type="danger" loading={submitting} onClick={confirmMerge}>确认合并</Button>
        ) : (
          <Button size="small" theme="solid" type="primary" disabled={!selected || !previewReady || selectedId === currentId}
            onClick={() => { setSubmitError(''); setStep('confirm'); }}>下一步</Button>
        )}
      </div>
    </section>
  );
}
