import React from 'react';
import { Button, Input, DateTimePicker, Modal } from './ui';
import TimelineSectionRow from './TimelineSectionRow';
import { sectionTimeToInputValue, inputValueToSectionTime } from './utils/sectionTime';
import { createTimelineSection, updateTimelineSection, deleteTimelineSection, reorderTimelineSections } from './services/projectService';

function SectionTimeField({ value, disabled, onChange }) {
  const inputValue = sectionTimeToInputValue(value);
  return <div className="timeline-editor-time">
    <DateTimePicker value={inputValue} onChange={next => onChange(inputValueToSectionTime(next))}
      clearable disabled={disabled} followScroll title="环节时间（可选）" />
    {value && !inputValue && <small>原时间为 {value}，选择日期后更新</small>}
  </div>;
}

const emptyDraft = { name:'', sectionTime:'' };

export default function AlbumTimelineEditor({ projectId, sections, onChange, onRefresh, onClose }) {
  const [draft, setDraft] = React.useState(emptyDraft);
  const [edits, setEdits] = React.useState({});
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef(false);
  const [feedback, setFeedback] = React.useState(null);
  const lastAction = React.useRef(0);
  const warn = message => setFeedback({message, error:true});
  const run = async (action, success) => {
    if (pending.current) return;
    const actionId = ++lastAction.current;
    pending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await action();
      setFeedback({message:success});
      void onRefresh({quiet:true}).then(fresh => {
        if (!fresh && actionId === lastAction.current) setFeedback({message:success + '，相册信息暂未刷新'});
      });
    } catch (error) {
      if (error.status === 409) warn('同名环节已存在');
      else if (error.status === 403) warn('没有编辑环节的权限');
      else warn(error.message || '时间线保存失败，请稍后重试');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const add = () => {
    const name = draft.name.trim();
    if (!name) return warn('请输入环节名称');
    return run(async () => {
      const created = await createTimelineSection(projectId, {name, sectionTime:draft.sectionTime.trim() || undefined});
      if (created?.id) onChange(current => [...current.filter(item => String(item.id) !== String(created.id)), created]);
      setDraft(emptyDraft);
    }, '环节已添加');
  };
  const save = (section, values) => {
    const name = values.name.trim();
    if (!name) return warn('环节名称不能为空');
    return run(async () => {
      const saved = await updateTimelineSection(projectId, section.id, {name, sectionTime:values.sectionTime.trim() || null});
      if (saved?.id) onChange(current => current.map(item => String(item.id) === String(saved.id) ? saved : item));
      setEdits(previous => { const next = {...previous}; delete next[section.id]; return next; });
    }, '环节已保存');
  };
  const remove = section => Modal.confirm({
    title:'删除环节「' + section.name + '」？', content:'该环节中的照片将移入“未归类”。',
    okText:'删除', cancelText:'取消', okButtonProps:{type:'danger'},
    onOk:() => run(async () => {
      await deleteTimelineSection(projectId, section.id);
      onChange(current => current.filter(item => String(item.id) !== String(section.id)));
    }, '环节已删除'),
  });
  const reorder = ordered => run(async () => {
    const ids = ordered.map(item => item.id);
    await reorderTimelineSections(projectId, ids);
    const positions = new Map(ids.map((id, index) => [String(id), index]));
    onChange(current => current.map(item => ({...item, sortOrder:positions.get(String(item.id)) ?? item.sortOrder})));
  }, '环节顺序已更新');

  return <Modal visible title="编辑时间线" className="detail-edit-modal timeline-editor" width={560}
    closable={!busy} onCancel={() => { if (!pending.current) onClose(); }}
    footer={<div className="timeline-editor-footer">
      {feedback && <span role={feedback.error ? 'alert' : 'status'}>{feedback.message}</span>}
      <Button type="primary" disabled={busy} onClick={onClose}>完成</Button>
    </div>}>
    <div className="timeline-editor-list">
      {!sections.length && <p>还没有环节，可以在下方添加。</p>}
      {sections.map((section, index) => {
        const values = edits[section.id] || section;
        const change = patch => setEdits(previous => ({...previous, [section.id]:{...values, ...patch}}));
        const dirty = values.name !== section.name || values.sectionTime !== section.sectionTime;
        return <TimelineSectionRow key={section.id || section.key} sections={sections} index={index}
          className="timeline-editor-row" onOrder={reorder} disabled={busy || !section.id}>
          <Input value={values.name} onChange={name => change({name})} placeholder="环节名称"
            aria-label={'环节名称，' + section.name} maxLength={100} disabled={busy} />
          <SectionTimeField value={values.sectionTime} onChange={sectionTime => change({sectionTime})} disabled={busy} />
          <div className="timeline-editor-actions">
            <Button type="primary" theme="borderless" disabled={busy || !dirty} onClick={() => save(section, values)}>保存</Button>
            <Button type="danger" theme="borderless" disabled={busy || !section.id} onClick={() => remove(section)}>删除</Button>
          </div>
        </TimelineSectionRow>;
      })}
      <div className="timeline-editor-new">
        <Input value={draft.name} onChange={name => setDraft(previous => ({...previous, name}))}
          placeholder="新环节名称" aria-label="新环节名称" maxLength={100} disabled={busy} />
        <SectionTimeField value={draft.sectionTime} onChange={sectionTime => setDraft(previous => ({...previous, sectionTime}))} disabled={busy} />
        <Button type="primary" disabled={busy} onClick={add}>添加环节</Button>
      </div>
    </div>
  </Modal>;
}
