import { readErrorBody, serverMessage } from './services/httpError.mjs';
import { parseRecordId } from './utils/recordId';
import { createClientRequestId } from './utils/clientRequestId';
import TimelineSectionRow from './TimelineSectionRow';
import StagedMediaPreview from './StagedMediaPreview';
import useUploadStaging, { acceptedUploadFiles, groupStagedFiles, stagedFilesBySection, uploadFileGroups, isCurrentUploadScope, MOBILE_MEDIA_ACCEPT, DESKTOP_MEDIA_ACCEPT } from './useUploadStaging';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import { Button, DateTimePicker, Input, SegmentedControl, Toast } from './ui';
import { IconClose, IconPlus, IconTimelineFlow, IconDownload } from './ui/icons';
import AlbumDetailsFields, { AlbumTitleInput } from './AlbumDetailsFields';
import AlbumFormModal, { AlbumMediaPicker } from './AlbumFormModal';
import UploadProgressSummary, { UploadReceiptNotice, UploadReviewNotice } from './UploadProgressSummary';
import { sectionTimeToInputValue, inputValueToSectionTime } from './utils/sectionTime';
import './CreateAlbumModal.css';
import { getProjectById } from './services/projectService';
import { photoUploadScope } from './services/photoService';
import { getPermissions } from './permissions/permissionStore';
import {
  createInitialUploadProgress,
  reduceUploadProgress,
} from './utils/uploadProgress';


// Validate all destinations before uploading any files from the draft.
function resolveUploadGroups(groups, localSections, serverSections) {
  const resolved = new Map(), missing = [];
  for (const [key, files] of groups) {
    if (!key) { resolved.set('', files); continue; }
    const local = localSections.find(section => String(section.sourceKey) === key);
    const matches = (Array.isArray(serverSections) ? serverSections : []).filter(section => section?.name === local?.name);
    const id = matches.length === 1 && parseRecordId(matches[0].id);
    if (id && !resolved.has(id)) resolved.set(id, files);
    else missing.push({key, name:local?.name || '未命名环节', count:files.length});
  }
  return {resolved, missing};
}

function albumUploadSummary(album, fresh) {
  return {
    id:parseRecordId(album.projectId),
    count:fresh?.photoCount ?? fresh?.photos?.length ?? album.receipts.ids.size,
    thumbUrl:fresh ? fresh.coverThumbUrl || fresh.photos?.[0]?.thumbUrl || null
      : album.result.coverThumbUrl || album.receipts.cover?.thumbUrl || null,
    calibrated:Boolean(fresh),
  };
}

export default function CreateAlbumModal({ visible, onClose, onCreated, onUploadReceipts, createProject, presentation, originRef,
  compact = true, createFolder, parentName, initialType = 'album', allowAlbum = true }) {
  const [creationType, setCreationType] = React.useState(initialType);
  const [timelineOpen, setTimelineOpen] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);
  const [folderName, setFolderName] = React.useState('');
  const isFolder = Boolean(createFolder) && (creationType === 'folder' || !allowAlbum);
  const [name, setName] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [tags, setTags] = React.useState([]);
  const [startDate, setStartDate] = React.useState(null);
  const [externalImportUrl, setExternalImportUrl] = React.useState('');
  const [timelineEnabled, setTimelineEnabled] = React.useState(false);
  const [timelineSections, setTimelineSections] = React.useState(() => [{ key: 1, name: '', sectionTime: '' }]);
  const [submitting, setSubmitting] = React.useState(false);
  const [userPermissions, setUserPermissions] = React.useState(() => getPermissions());
  const inFlight = React.useRef(false);
  const createRequest = React.useRef(null);
  const uploadLifetime = React.useRef(null);
  React.useLayoutEffect(() => {
    if (!visible) return undefined;
    const lifetime = new AbortController();
    uploadLifetime.current = lifetime;
    return () => lifetime.abort();
  }, [visible]);
  const [unconfirmedSections, setUnconfirmedSections] = React.useState([]);
  const [createdAlbum, setCreatedAlbum] = React.useState(null);
  const { rows: staged, files: stagingFiles, review, add, remove, clear, assign, unassignSection, applyResults,
    checkingFiles, isCheckingFiles, cancelPendingSelections } = useUploadStaging();
  const filePickerRef = React.useRef(null);
  const pendingSectionKeyRef = React.useRef('');
  const [uploadProgress, setUploadProgress] = React.useState(null);
  const [draggingOverGroup, setDraggingOverGroup] = React.useState(null);
  const sectionKeyRef = React.useRef(2);

  React.useLayoutEffect(() => {
    if (!visible) cancelPendingSelections();
  }, [visible, cancelPendingSelections]);

  React.useEffect(() => {
    if (visible) return undefined;
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => {
      setName('');
      setFolderName('');
      setTimelineOpen(false);
      setImportOpen(false);
      setDescription('');
      setTags([]);
      setStartDate(null);
      setExternalImportUrl('');
      setTimelineEnabled(false);
      setTimelineSections([{ key: 1, name: '', sectionTime: '' }]);
      sectionKeyRef.current = 2;
      setSubmitting(false);
      setCreatedAlbum(null);
      setUnconfirmedSections([]);
      clear();
      setUploadProgress(null);
      setDraggingOverGroup(null);
    }, reducedMotion ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [visible, clear]);

  React.useEffect(() => {
    if (!visible) return;
    createRequest.current = null;
    setUserPermissions(getPermissions());
    setCreationType(initialType);
  }, [visible, initialType]);

  const normalizedTimelineSections = React.useMemo(() => timelineSections
    .map((section, idx) => ({
      sourceKey: section.key,
      name: String(section.name || '').trim(),
      sectionTime: String(section.sectionTime || '').trim() || null,
      sortOrder: idx,
    })).filter(section => section.name), [timelineSections]);

  const stagedUploadGroups = React.useMemo(() => {
    const groups = timelineEnabled ? normalizedTimelineSections.map(section => ({
      key: String(section.sourceKey), sectionId: String(section.sourceKey),
      name: section.name, sectionTime: section.sectionTime, items: [],
    })) : [];
    return groupStagedFiles(staged, groups, {key:'', name:groups.length ? '未归类' : '待上传媒体', sectionTime:'', items:[]});
  }, [staged, timelineEnabled, normalizedTimelineSections]);

  const stagedSectionOptions = React.useMemo(() => stagedUploadGroups.filter(group => group.sectionId), [stagedUploadGroups]);
  const addTimelineSection = React.useCallback(() => {
    const key = sectionKeyRef.current;
    sectionKeyRef.current += 1;
    setTimelineSections((prev) => [...prev, { key, name: '', sectionTime: '' }]);
  }, []);

  const updateTimelineSection = React.useCallback((key, patch) => {
    setTimelineSections((prev) => prev.map((section) => (
      section.key === key ? { ...section, ...patch } : section
    )));
  }, []);

  const removeTimelineSection = React.useCallback((key) => {
    unassignSection(key);
    setTimelineSections((prev) => {
      if (prev.length <= 1) return [{ ...prev[0], name: '', sectionTime: '' }];
      return prev.filter((section) => section.key !== key);
    });
  }, [unassignSection]);

  const isMobileLayout = useMaxWidth(768);

  React.useEffect(() => { if (isMobileLayout) setDraggingOverGroup(null); }, [isMobileLayout]);

  const handleFilesSelected = React.useCallback((files, sectionKey = '') => {
    if (inFlight.current) return;
    const accepted = acceptedUploadFiles(files);
    if (!accepted.length) return;
    setUploadProgress(null);
    void add(accepted, sectionKey);
  }, [add]);

  const openFilePicker = React.useCallback((sectionKey = '') => {
    pendingSectionKeyRef.current = String(sectionKey || '');
    filePickerRef.current?.click();
  }, []);

  async function finishAlbum(album) {
    if (!isCurrentUploadScope(album.scope)) return;
    let project = album.result;
    if (album.projectId != null && album.hasUploads && onCreated) {
      project = await (album.receipts.reconciliation || reconcileCreatedAlbum(album)) || project;
    }
    if (!isCurrentUploadScope(album.scope)) return;
    try {
      if (createProject) await onCreated?.(project, {
        openAlbum:album.openAlbum,
        uploadSummary:project === album.result && album.hasUploads ? albumUploadSummary(album) : null,
      });
    }
    finally { onClose?.(); }
  }

  function readCreatedAlbum(album) {
    return getProjectById(album.projectId, { includeFaces:false, timeoutMs:10000,
      headers:album.scope.headers, signal:album.scope.signal });
  }

  function reconcileCreatedAlbum(album) {
    const reconciliation = readCreatedAlbum(album).then(fresh =>
      isCurrentUploadScope(album.scope) && parseRecordId(fresh?.id) === parseRecordId(album.projectId) ? fresh : null,
    () => null);
    album.receipts.reconciliation = reconciliation;
    return reconciliation;
  }

  async function submitFiles(album) {
    if (!isCurrentUploadScope(album.scope)) return;
    album.receipts.reconciliation = null;
    setUnconfirmedSections([]);
    const groups = stagedFilesBySection(staged, timelineEnabled);
    let destinations = resolveUploadGroups(groups, normalizedTimelineSections, album.result?.timelineSections);
    if (destinations.missing.length) {
      let fresh;
      try { fresh = await readCreatedAlbum(album); }
      catch { /* Retain all files while the album is unavailable. */ }
      if (!isCurrentUploadScope(album.scope)) return;
      if (String(fresh?.id) === String(album.projectId) && Array.isArray(fresh?.timelineSections)) {
        album = {...album, result:fresh};
        destinations = resolveUploadGroups(groups, normalizedTimelineSections, fresh.timelineSections);
      }
      if (destinations.missing.length) {
        setCreatedAlbum(album);
        setUnconfirmedSections(destinations.missing);
        return;
      }
    }
    setUploadProgress(createInitialUploadProgress(stagingFiles));
    const results = await uploadFileGroups(destinations.resolved, {
      projectId:album.projectId,
      uploadScope:album.scope,
      onProgress:event => {
        if (isCurrentUploadScope(album.scope)) setUploadProgress(prev => reduceUploadProgress(prev, event));
      },
      onReceipts:onUploadReceipts && (photos => {
        for (const photo of photos) {
          const id = parseRecordId(photo.id);
          album.receipts.ids.add(id);
          // The existing card falls back to the first photo in album order.
          if (!album.receipts.cover || id < Number(album.receipts.cover.id)) album.receipts.cover = photo;
        }
        onUploadReceipts(albumUploadSummary(album));
      }),
    });
    if (!isCurrentUploadScope(album.scope)) return;
    const remaining = applyResults(results);
    if (remaining) {
      setCreatedAlbum(album);
      if (onUploadReceipts && results.some(result => result.status === 'fulfilled')) {
        const reconciliation = reconcileCreatedAlbum(album);
        void reconciliation.then(fresh => {
          if (fresh && album.receipts.reconciliation === reconciliation && isCurrentUploadScope(album.scope)) {
            onUploadReceipts(albumUploadSummary(album, fresh));
          }
        });
      }
      return;
    }
    Toast.success('已上传所选媒体');
    await finishAlbum(album);
  }

  async function handleSubmit() {
    if (inFlight.current || isCheckingFiles()) return;
    if (isFolder && !folderName.trim()) return Toast.warning('请填写文件夹名称');
    const importUrl = externalImportUrl.trim();
    if (!isFolder && !createdAlbum) {
      if (!name.trim() && !importUrl) return Toast.warning('相册名称为必填项');
      if (timelineEnabled && !normalizedTimelineSections.length) return Toast.warning('开启时间轴后至少需要填写一个环节名称');
      if (timelineEnabled) {
        const named = new Set(normalizedTimelineSections.map(section => String(section.sourceKey)));
        if (staged.some(row => row.sectionId && !named.has(row.sectionId))) return Toast.warning('请先为已分配媒体的环节填写名称');
        const names = normalizedTimelineSections.map(section => section.name);
        if (new Set(names).size !== names.length) return Toast.warning('环节名称重复，请改名后再创建');
      }
      if (importUrl) {
        try { if (new URL(importUrl).protocol !== 'https:') throw new Error(); }
        catch { return Toast.warning('请填写公开的 HTTPS 相册链接'); }
      }
    }
    inFlight.current = true;
    setSubmitting(true);
    let album = createdAlbum;
    const scope = album?.scope || photoUploadScope(uploadLifetime.current?.signal);
    try {
      if (!isCurrentUploadScope(scope)) return;
      if (isFolder) {
        await createFolder({name:folderName.trim()});
        Toast.success('已创建文件夹');
        onClose?.();
        return;
      }
      if (!album) {
        const payload = {
          title:name.trim(), description:description.trim() || undefined, eventDate:startDate || undefined,
          ...(userPermissions.includes('projects.create') && tags.length ? {tags} : {}),
          ...(importUrl ? {externalImportUrl:importUrl} : {}),
          timelineEnabled,
          timelineSections:timelineEnabled ? normalizedTimelineSections.map(({name, sectionTime, sortOrder}) => ({name, sectionTime, sortOrder})) : [],
        };
        createRequest.current ||= createClientRequestId();
        const result = await (createProject || onCreated)({...payload, clientRequestId:createRequest.current},
          {headers:scope.headers, isCurrent:() => isCurrentUploadScope(scope)});
        if (!isCurrentUploadScope(scope)) return;
        album = {result, scope, receipts:{ids:new Set(), cover:null}, projectId:result?.id ?? result?._id ?? result?.projectId, hasUploads:Boolean(staged.length), openAlbum:Boolean(importUrl)};
        Toast.success(importUrl ? '相册已创建，正在后台转存' : '已创建相册');
      }
      if (album.projectId != null && staged.length) {
        await submitFiles(album);
      } else {
        if (staged.length) Toast.warning('已创建相册，但未获取到相册 ID，媒体未自动上传');
        await finishAlbum(album);
      }
    } catch (error) {
      if (!isCurrentUploadScope(scope)) return;
      if (album) setCreatedAlbum(album);
      let message = album ? '媒体上传未完成' : isFolder ? '文件夹创建失败，请重试' : '相册创建失败，请重试';
      if (!album && !isFolder && (!error?.status || error.status >= 500)) message = '尚未收到建册确认，可以重试本次创建';
      const detail = readErrorBody(error);
      if (detail?.error === 'CREATE_REQUEST_CHANGED') message = '上次提交已经创建了相册，请关闭窗口后在小组空间查看';
      else if (typeof detail?.message === 'string') message = serverMessage(detail) || message;
      Toast.error(error?.userMessage || message);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  async function dismiss() {
    if (inFlight.current) return Toast.warning('正在创建或上传，请等待完成');
    if (!createdAlbum || !isCurrentUploadScope(createdAlbum.scope)) { clear(); return onClose?.(); }
    cancelPendingSelections();
    inFlight.current = true;
    setSubmitting(true);
    try { await finishAlbum(createdAlbum); }
    finally { inFlight.current = false; setSubmitting(false); }
  }

  return (
    <AlbumFormModal
      presentation={presentation}
      originRef={originRef}
      title={createdAlbum ? '相册已创建' : createFolder ? '新建' : '新建相册'}
      className={`cam-modal${compact ? ' cam-modal--compact' : ''}`}
      width={compact ? 520 : 680}
      visible={visible}
      onCancel={dismiss}
      onOk={handleSubmit}
      okButtonProps={{ loading: submitting, disabled: checkingFiles || (createdAlbum ? !staged.length : isFolder ? !folderName.trim() : (!name.trim() && !externalImportUrl.trim())) }}
      footer={createdAlbum && !staged.length ? <Button type="primary" loading={submitting} onClick={dismiss}>完成</Button> : undefined}
      cancelText={createdAlbum ? '完成' : '取消'}
      okText={createdAlbum ? (staged.some(row => row.needsReceipt) ? '核对并重试' : `重试 ${staged.length} 个文件`) : isFolder ? '创建文件夹' : externalImportUrl.trim() ? '创建并转存' : '创建'}
      closable={!submitting}
    >
      {createdAlbum ? <div className="cam-form">
        {unconfirmedSections.length > 0 && <section className="upload-summary">
          <p role="alert">尚未确认媒体对应的环节。可以重新读取相册，也可以调整下列文件的去向。</p>
          {unconfirmedSections.map(section => <Button key={section.key} size="small" disabled={submitting}
            onClick={() => {
              unassignSection(section.key);
              setUnconfirmedSections(current => current.filter(item => item.key !== section.key));
            }}>将「{section.name}」的 {section.count} 个文件放入未归类</Button>)}
        </section>}
        {!unconfirmedSections.length && !uploadProgress && staged.length > 0 &&
          <p role="status">已保留 {staged.length} 个待上传文件，重试后按所选环节上传。</p>}
        <UploadProgressSummary progress={uploadProgress} />
        <UploadReceiptNotice count={staged.filter(row => row.needsReceipt).length} />
        <UploadReviewNotice files={review} projectId={createdAlbum.projectId} />
      </div> : <fieldset className="cam-form" disabled={submitting}>
        {parentName && <p className="cam-create-location">创建到 <strong>{parentName}</strong></p>}
        {createFolder && allowAlbum && <SegmentedControl className="cam-type-switch" compact label="新建类型"
          options={[{ value: 'album', label: '相册' }, { value: 'folder', label: '文件夹' }]}
          value={isFolder ? 'folder' : 'album'} onChange={setCreationType} disabled={submitting} />}
        <div className={compact ? 'cam-folder-fields album-title-field' : 'cam-folder-fields'} hidden={!isFolder}>
          <label className="album-field-label" htmlFor="cam-folder-name">文件夹名称 <span className="album-field-required">*</span></label>
          <AlbumTitleInput id="cam-folder-name" value={folderName}
            onChange={setFolderName} placeholder="文件夹名称" maxLength={80} autoComplete="off" />
        </div>
        <div className="cam-album-fields" hidden={isFolder}>
        <AlbumDetailsFields
          compact={compact}
          tools={<>
            <button type="button" title="设置活动环节" aria-expanded={timelineOpen} data-filled={timelineEnabled} onClick={() => setTimelineOpen(value => !value)}><IconTimelineFlow /><span>时间轴</span></button>
            {userPermissions.includes('upload.photo') && <button type="button" title="从外部相册导入" aria-expanded={importOpen} data-filled={Boolean(externalImportUrl.trim())} onClick={() => setImportOpen(value => !value)}><IconDownload /><span>链接导入</span></button>}
          </>}
          title={name}
          onTitleChange={setName}
          titleOptional={Boolean(externalImportUrl.trim())}
          titlePlaceholder={externalImportUrl.trim() ? '从链接自动识别相册名' : compact ? '相册名称' : '输入相册名称'}
          description={description}
          onDescriptionChange={setDescription}
          eventDate={startDate}
          onEventDateChange={(value) => setStartDate(value || '')}
          tags={tags}
          onTagsChange={setTags}
          showTags={userPermissions.includes('projects.create')}
          disabled={submitting}
        />

        <div className="cam-timeline-disclosure" hidden={compact && !timelineOpen}>
        <section className={`cam-timeline-panel${timelineEnabled ? ' is-enabled' : ''}`}>
          <label className="cam-timeline-toggle">
            <input
              type="checkbox"
              checked={timelineEnabled}
              onChange={(e) => setTimelineEnabled(e.target.checked)}
            />
            <span className="cam-timeline-switch" aria-hidden="true" />
            <span className="cam-timeline-toggle-copy"><strong>添加时间轴</strong><em>按活动环节整理照片和视频</em></span>
          </label>

          {timelineEnabled ? (
            <div className="cam-timeline-sections">
              {timelineSections.map((section, idx) => (
                <TimelineSectionRow key={section.key} className="cam-timeline-row" sections={timelineSections}
                  index={idx} onOrder={setTimelineSections} disabled={submitting || Boolean(createdAlbum)}>
                  <input
                    className="cam-timeline-name"
                    value={section.name}
                    onChange={(e) => updateTimelineSection(section.key, { name: e.target.value })}
                    maxLength={100}
                    placeholder={`环节 ${idx + 1}`}
                  />
                  <DateTimePicker
                    className="cam-timeline-time"
                    popoverClassName="album-form-calendar"
                    followScroll
                    value={sectionTimeToInputValue(section.sectionTime)}
                    onChange={(v) => updateTimelineSection(section.key, { sectionTime: inputValueToSectionTime(v) })}
                    placeholder="时间（可选）"
                    clearable
                    title="环节时间（可选）"
                  />
                  <button type="button" className="cam-icon-button" onClick={() => removeTimelineSection(section.key)} aria-label="删除环节" title="删除环节">
                    <IconClose />
                  </button>
                </TimelineSectionRow>
              ))}
              <button type="button" className="cam-add-section" onClick={addTimelineSection} disabled={timelineSections.length >= 50}>
                <IconPlus />{timelineSections.length >= 50 ? '一次建册最多添加 50 个环节' : '添加环节'}
              </button>
            </div>
          ) : null}
        </section>
        </div>

        {userPermissions.includes('upload.photo') ? (
          <div className="cam-link-import" hidden={compact && !importOpen}>
            <label className="album-field-label" htmlFor="cam-external-import-url">相册链接</label>
            <Input
              id="cam-external-import-url"
              className="cam-link-import-input"
              type="url"
              inputMode="url"
              autoComplete="url"
              placeholder="https://"
              value={externalImportUrl}
              onChange={setExternalImportUrl}
              disabled={submitting}
            />
            {externalImportUrl.trim() ? <span className="cam-link-import-note">请仅转存已获授权的照片。</span> : null}
          </div>
        ) : null}

        <section className={`cam-upload-block${isMobileLayout ? ' is-mobile-upload' : ''}`}>
          {!compact && <div className="cam-section-heading"><strong>照片与视频</strong><span>{stagingFiles.length ? `已选 ${stagingFiles.length} 个` : '可选'}</span></div>}
          <input
            ref={filePickerRef}
            type="file"
            accept={isMobileLayout ? MOBILE_MEDIA_ACCEPT : DESKTOP_MEDIA_ACCEPT}
            multiple
            style={{ position: 'fixed', width: 1, height: 1, opacity: 0, pointerEvents: 'none', left: -1, top: -1 }}
            disabled={submitting}
            tabIndex={-1}
            onChange={(e) => {
              handleFilesSelected(e.target.files, pendingSectionKeyRef.current);
              try { e.target.value = ''; } catch (err) {}
            }}
          />
          {checkingFiles && <p role="status">正在检查所选文件…</p>}
          <UploadProgressSummary progress={uploadProgress} />
          <div className="cam-upload-groups">
            {stagedUploadGroups.map((group) => (
              <section
                key={group.key || '__all__'}
                className={`cam-upload-group${compact && !timelineEnabled ? ' cam-upload-group--simple' : ''}${draggingOverGroup === group.key ? ' is-drag-over' : ''}`}
                onDragOver={isMobileLayout ? undefined : (e) => {
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                  setDraggingOverGroup(group.key);
                }}
                onDragLeave={isMobileLayout ? undefined : (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDraggingOverGroup(null); }}
                onDrop={isMobileLayout ? undefined : (e) => {
                  e.preventDefault();
                  setDraggingOverGroup(null);
                  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
                    handleFilesSelected(e.dataTransfer.files, group.key);
                  }
                }}
              >
                {(!compact || timelineEnabled || group.items.length > 0) && <div className="cam-upload-group-head">
                  <div className="cam-upload-group-title">
                    <span>{compact && !timelineEnabled ? `${group.items.length} 个文件` : group.name}</span>
                    {group.sectionTime ? <em>{group.sectionTime}</em> : null}
                  </div>
                  <div className="cam-upload-group-actions">
                    {(!compact || timelineEnabled) && <span className="cam-upload-group-count">{group.items.length} 个</span>}
                    <button type="button" className="cam-file-picker cam-file-picker--sm" disabled={submitting} onClick={() => openFilePicker(group.key)}>
                      <IconPlus /><span>添加</span>
                    </button>
                  </div>
                </div>}
                {group.items.length ? (
                  <div className="cam-preview-row">
                    {group.items.map(item => <StagedMediaPreview key={item.key} item={item} prefix="cam-preview"
                      sections={stagedSectionOptions} unassignedLabel="未归类" disabled={submitting}
                      onRemove={key => { remove(key); setUploadProgress(null); }} onAssign={assign} />)}
                  </div>
                ) : (
                  compact || isMobileLayout ? <AlbumMediaPicker className="cam-media-add" disabled={submitting} onClick={() => openFilePicker(group.key)}>添加照片或视频</AlbumMediaPicker> : <div className="cam-upload-group-empty">未选择照片或视频</div>
                )}
              </section>
            ))}
          </div>
        </section>
        </div>
      </fieldset>}
    </AlbumFormModal>
  );
}
