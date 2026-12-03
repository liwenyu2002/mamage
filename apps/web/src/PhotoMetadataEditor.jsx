import React from 'react';
import { Button, Toast } from './ui';
import TagEditor from './TagEditor';
import { PhotoFieldLabel } from './PhotoFieldLabel';
import { updatePhoto } from './services/photoService';
import { appendTagDraft, readPhotoTags } from './utils/photoTags';
import { AI_QUALITY_TAGS } from './utils/photoQuality';
import { withEditorPick } from '../../server/lib/editor_shared/photoTags.mjs';

export function usePhotoMetadataEditor({ visible, photoId, photo, canEdit, onMetadata }) {
  const [draft, setDraft] = React.useState({});
  const [tagInput, setTagInput] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [conflict, setConflict] = React.useState(null);
  const base = React.useRef({});
  const request = React.useRef(null);
  const savedDescription = photo?.description ?? photo?.desc ?? '';
  const allTags = readPhotoTags(photo?.tags);
  const savedTags = photo?.visibleTags ?? allTags.filter(tag => !AI_QUALITY_TAGS.includes(tag));
  const description = draft.description ?? savedDescription;
  const tags = draft.tags ?? savedTags;
  const nextTags = appendTagDraft(tags, tagInput);
  const descriptionChanged = description !== savedDescription;
  const tagsChanged = JSON.stringify(nextTags) !== JSON.stringify(savedTags);
  const dirty = descriptionChanged || tagsChanged;

  function changeDescription(value) {
    base.current.description ??= savedDescription;
    setDraft(old => ({...old, description:value}));
  }
  function changeTags(value) {
    base.current.tags ??= allTags;
    setDraft(old => ({...old, tags:value}));
  }
  function changeTagInput(value) {
    if (value) base.current.tags ??= allTags;
    setTagInput(value);
  }
  const reset = React.useCallback(() => {
    base.current = {};
    setDraft({});
    setTagInput('');
    setError('');
    setConflict(null);
  }, []);
  React.useLayoutEffect(() => {
    reset();
    setSaving(false);
    return () => { request.current?.abort(); request.current = null; };
  }, [visible, photoId, reset]);

  async function persist(payload) {
    if (request.current) return;
    if (!canEdit) return Toast.warning('没有修改这张照片或视频的权限');
    if (!photoId) return Toast.warning('无法获取照片 ID');
    const picking = typeof payload.recommend === 'boolean';
    const controller = new AbortController();
    request.current = controller;
    const timeout = setTimeout(() => controller.abort(), 20000);
    setSaving(true);
    setError('');
    try {
      const data = await updatePhoto(photoId, payload, {signal:controller.signal});
      if (request.current !== controller) return;
      onMetadata(photoId, data);
      if (picking) {
        if (base.current.tags) base.current.tags = withEditorPick(base.current.tags, payload.recommend);
        setDraft(old => old.tags ? {...old, tags:withEditorPick(old.tags, payload.recommend)} : old);
        Toast.success(payload.recommend ? '已标为人工推荐' : '已取消人工推荐');
      } else {
        reset();
        Toast.success('已保存信息');
      }
    } catch (cause) {
      if (request.current !== controller) return;
      const details = cause.details;
      if (!picking && cause.status === 409 && details?.error === 'PHOTO_METADATA_CHANGED' && details.current && Array.isArray(details.fields)) {
        onMetadata(photoId, details.current);
        setConflict(details);
      } else {
        const message = controller.signal.aborted ? '保存超时，请重试'
          : cause.status === 403 ? '没有修改这张照片或视频的权限' : cause.message || '保存失败，请重试';
        if (picking) Toast.error(message);
        else setError(message);
      }
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) { request.current = null; setSaving(false); }
    }
  }

  function save() {
    if (!dirty) return reset();
    const expectedMetadata = {};
    const payload = { expectedMetadata };
    if (descriptionChanged) {
      expectedMetadata.description = base.current.description ?? savedDescription;
      payload.description = description;
    }
    if (tagsChanged) {
      expectedMetadata.tags = base.current.tags ?? allTags;
      payload.tags = [...new Set([...nextTags, ...allTags.filter(tag => AI_QUALITY_TAGS.includes(tag))])];
    }
    // The editor saw these exact values before choosing to keep their draft.
    if (conflict) for (const field of conflict.fields) {
      if (Object.hasOwn(expectedMetadata, field)) expectedMetadata[field] = conflict.current[field];
    }
    return persist(payload);
  }
  function acceptCurrent() {
    setDraft(old => {
      const next = {...old};
      for (const field of conflict.fields) delete next[field];
      return next;
    });
    for (const field of conflict.fields) delete base.current[field];
    if (conflict.fields.includes('tags')) setTagInput('');
    setError('');
    setConflict(null);
  }
  return { description, tags, tagInput, changeDescription, changeTags, changeTagInput, dirty, saving, error, conflict,
    acceptCurrent, save, reset, recommended:savedTags.includes('推荐'), setRecommended:recommend => persist({recommend}) };
}

export default function PhotoMetadataEditor({ editor, photo }) {
  const { saving, conflict, error, dirty } = editor;
  const panel = React.useRef(null);
  const descriptionLabel = React.useRef(null);
  const conflictHeading = React.useRef(null);
  const errorMessage = React.useRef(null);
  const submitted = React.useRef(null);

  React.useLayoutEffect(() => {
    if (saving || !submitted.current) return;
    const submission = submitted.current;
    submitted.current = null;
    const active = document.activeElement;
    if (submission.id !== photo.id || panel.current.closest('[inert]')) return;
    if (active === document.body || panel.current.contains(active)) {
      (conflictHeading.current || errorMessage.current || descriptionLabel.current)?.focus();
    }
  }, [saving, conflict, error, dirty, photo.id]);

  function save() {
    submitted.current = { id: photo.id };
    editor.save();
  }

  function discard(event) {
    if (conflict) editor.acceptCurrent();
    else editor.reset();
    if (event.detail === 0) descriptionLabel.current?.focus();
  }

  return <fieldset ref={panel} className="viewer-edit-panel" disabled={saving}>
    <label ref={descriptionLabel} tabIndex={-1} className="viewer-edit-label" htmlFor="viewer-description"><PhotoFieldLabel name="描述" source={photo.descriptionSource} /></label>
    <textarea id="viewer-description" className="viewer-edit-textarea" value={editor.description}
      onChange={event => editor.changeDescription(event.target.value)} rows={3} placeholder="添加描述" />
    <label className="viewer-edit-label" htmlFor="viewer-tag-input"><PhotoFieldLabel name="标签" source={photo.tagsSource} /></label>
    <TagEditor id="viewer-tag-input" tags={editor.tags} onChange={editor.changeTags}
      draft={editor.tagInput} onDraftChange={editor.changeTagInput} disabled={saving} />
    {(dirty || saving || error || conflict) && <div className={conflict ? 'viewer-metadata-conflict' : undefined}>
      {conflict && <div role="alert">
        <strong ref={conflictHeading} tabIndex={-1}>这张照片的资料已有更新</strong>
        {conflict.fields.includes('description') && <p>已保存的描述：{conflict.current.description || '（空）'}</p>}
        {conflict.fields.includes('tags') && <p>已保存的标签：{conflict.current.tags.join('、') || '（空）'}</p>}
      </div>}
      {error && <p ref={errorMessage} tabIndex={-1} className="viewer-edit-error" role="alert">{error}</p>}
      <div className="viewer-edit-actions">
        <span role="status">{saving ? '保存中' : conflict ? '' : '未保存'}</span>
        <Button size="small" onClick={discard} disabled={saving}>{conflict ? '采用已保存内容' : '撤销'}</Button>
        <Button size="small" theme="solid" type="primary" onClick={save} loading={saving}>{conflict ? '保存我的修改' : '保存'}</Button>
      </div>
    </div>}
  </fieldset>;
}
