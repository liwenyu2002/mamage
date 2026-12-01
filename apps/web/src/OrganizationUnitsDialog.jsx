import React from 'react';
import { createPortal } from 'react-dom';
import { Pencil, Plus, X } from 'lucide-react';
import { Button, Input } from './ui';
import { request } from './services/request';

const endpoint = '/api/users/access/units';

export default function OrganizationUnitsDialog({ college, units, onClose, onSaved }) {
  const dialog = React.useRef(null);
  const headingId = React.useId();
  const nameId = React.useId();
  const errorId = React.useId();
  const lock = React.useRef(false);
  const focusBack = React.useRef(null);
  const [draft, setDraft] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const draftId = draft?.unitId;
  const name = draft?.name.trim().normalize('NFC') || '';
  const isNew = draftId === null;

  React.useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  React.useLayoutEffect(() => {
    if (draftId !== undefined) dialog.current.querySelector('input')?.focus();
    else if (focusBack.current) {
      dialog.current.querySelector(focusBack.current)?.focus();
      focusBack.current = null;
    }
  }, [draftId]);

  function begin(unit) {
    setDraft({ unitId: unit?.id ?? null, name: unit?.name ?? '', original: unit?.name ?? '' });
    setError('');
    setNotice('');
  }
  function cancel(resultId = draftId) {
    focusBack.current = resultId ? `[data-edit-unit="${resultId}"]` : '[data-add-unit]';
    setDraft(null);
    setError('');
  }
  async function save(event) {
    event.preventDefault();
    if (lock.current || !draft || !name || name === draft.original || name.length > 60) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await request(isNew ? endpoint : `${endpoint}/${draftId}`, {
        method: isNew ? 'POST' : 'PATCH', data: { organizationId: college.id, name },
      });
      onSaved(result);
      cancel(result.id);
      setNotice(isNew ? `已新增「${result.name}」` : `已改名为「${result.name}」`);
    } catch (failure) {
      setError(failure.message || '未能保存组织名称，请重试');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const form = draft && <form className="unit-management-form" onSubmit={save} aria-busy={busy}>
    <label htmlFor={nameId}>组织名称</label>
    <div className="unit-management-fields">
      <Input id={nameId} value={draft.name} maxLength={60} readOnly={busy} required
        aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        onChange={value => { setDraft(previous => ({ ...previous, name: value })); setError(''); }} />
      <div className="unit-management-buttons">
        <Button type="tertiary" size="small" disabled={busy} onClick={() => cancel()}>取消</Button>
        <button type="submit" data-glass-button="" className="mamage-button mamage-button-primary mamage-button-small"
          disabled={busy || !name || name.length > 60 || name === draft.original}>{busy ? '保存中…' : isNew ? '创建组织' : '保存名称'}</button>
      </div>
    </div>
    {error && <p id={errorId} role="alert" className="user-access-error">{error}</p>}
  </form>;

  return createPortal(<dialog ref={dialog} className="user-access-dialog unit-management-dialog" data-glass="readable" aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); if (!lock.current) { if (draft) cancel(); else onClose(); } }}>
    <div className="unit-management-content">
      <header className="user-access-editor-head">
        <div><h3 id={headingId}>组织管理</h3><small>{college.name}</small></div>
        <Button icon={<X />} size="small" aria-label="关闭组织管理" title="关闭" disabled={busy}
          onClick={() => { if (!lock.current) onClose(); }} />
      </header>
      <div className="user-access-editor-body">
        <div className="unit-management-toolbar">
          <h4>现有组织 <small>{units.length} 个</small></h4>
          <Button type="secondary" size="small" icon={<Plus size={16} />} data-add-unit=""
            disabled={busy || Boolean(draft)} onClick={() => begin(null)}>新增组织</Button>
        </div>
        {isNew && form}
        {notice && <p role="status" className="user-access-notice">{notice}</p>}
        <ul className="unit-management-list">
          {units.map(unit => <li key={unit.id}>
            {Number(draftId) === Number(unit.id) ? form : <div className="unit-management-row">
              <span>{unit.name}</span>
              <Button size="small" type="tertiary" icon={<Pencil size={16} />} title="编辑名称" aria-label={`编辑「${unit.name}」的名称`}
                data-edit-unit={unit.id} disabled={busy || Boolean(draft)} onClick={() => begin(unit)} />
            </div>}
          </li>)}
        </ul>
      </div>
    </div>
  </dialog>, document.body);
}
