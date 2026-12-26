import React from 'react';
import { AlbumMediaPicker } from './AlbumFormModal';
import StagedMediaPreview from './StagedMediaPreview';
import UploadProgressSummary, { UploadReviewNotice } from './UploadProgressSummary';
import { isExternalFileDrag } from './utils/photoDrag';

export default function DetailUploadBody({
  isMobile, sections, selectedId, onSelect, staging, uploading, progress, projectId, onPick, onFiles, onRemove,
}) {
  const { rows, review, assign, previewFailed } = staging;
  const [dropTarget, setDropTarget] = React.useState(null);
  const selectedRow = React.useRef(null);
  const selected = sections.find(section => section.id && section.id === selectedId);
  const dropSection = dropTarget && sections.find(section => section.id === dropTarget);
  const options = React.useMemo(() => sections.filter(section => section.id)
    .map(({ id, name }) => ({ sectionId: id, name })), [sections]);
  const counts = React.useMemo(() => {
    const result = new Map();
    for (const { sectionId } of rows) result.set(sectionId, (result.get(sectionId) || 0) + 1);
    return result;
  }, [rows]);

  // A new count or a narrower viewport can wrap the selected name onto another line.
  // Scroll just the list, leaving the dialog and the preview grid in place.
  React.useEffect(() => {
    const row = selectedRow.current;
    if (!row) return undefined;
    const list = row.parentElement;
    const observer = new ResizeObserver(() => {
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < list.scrollTop || row.offsetHeight > list.clientHeight) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    });
    observer.observe(row);
    observer.observe(list);
    return () => observer.disconnect();
  }, [selectedId]);

  // The main pane stages files. Only a drop on a named destination requests upload.
  function dropProps(sectionId = '') {
    if (isMobile || uploading) return {};
    return {
      onDragOver(event) {
        if (!isExternalFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (dropTarget !== sectionId) setDropTarget(sectionId);
      },
      onDragLeave(event) {
        if (!event.currentTarget.contains(event.relatedTarget)) setDropTarget(null);
      },
      onDrop(event) {
        event.preventDefault();
        setDropTarget(null);
        if (isExternalFileDrag(event.dataTransfer)) onFiles(event.dataTransfer.files, sectionId);
      },
    };
  }

  const pickerText = rows.length ? `继续添加（已选 ${rows.length} 个）` :
    isMobile ? '添加照片或视频' : '选择或拖入照片、视频';

  return (
    <div className={`detail-upload-body${isMobile ? ' is-mobile-upload' : ''}${sections.length ? ' has-sections' : ''}`}>
      {sections.length > 0 && (
        <div className="detail-upload-timeline" role="radiogroup" aria-label="上传环节">
          {sections.map(section => {
            const { id, name, sectionTime } = section;
            const active = selected === section;
            const count = id && counts.get(id);
            return (
              <label key={section.key} ref={active ? selectedRow : null}
                className={`detail-upload-timeline-node${id && dropTarget === id ? ' is-drag-over' : ''}`}
                title={sectionTime ? `${name} · ${sectionTime}` : name} {...(id && dropProps(id))}>
                <input type="radio" name="detail-upload-section" value={id} aria-label={name}
                  aria-description={count ? `已选 ${count} 个` : undefined}
                  checked={active} disabled={uploading || !id} onChange={() => onSelect(id)} />
                <span className="detail-upload-node-label">{name}</span>
                {count > 0 && <span className="detail-upload-node-count">{count}</span>}
              </label>
            );
          })}
        </div>
      )}

      <div className="detail-upload-main" {...dropProps()}>
        <UploadProgressSummary progress={progress} />
        <UploadReviewNotice files={review} projectId={projectId} />
        {!uploading && (
          <div className={`detail-upload-action${dropTarget === '' ? ' is-drag-over' : ''}`}>
            {selected && !isMobile && (
              <div className="detail-upload-destination">
                <strong>{selected.name}</strong>
                {selected.sectionTime && <span>{selected.sectionTime}</span>}
              </div>
            )}
            <AlbumMediaPicker className={isMobile ? 'detail-upload-picker' : 'detail-upload-dropzone'}
              disabled={sections.length > 0 && !selected} onClick={onPick}>
              {dropTarget === '' ? '松开暂存' : pickerText}
            </AlbumMediaPicker>
            {dropSection && (
              <div className="detail-upload-destination is-drop-target" role="status">
                <strong>{dropSection.name}</strong>
                <span>{counts.has('') ? '松开暂存' : rows.length ? '松开上传全部' : '松开直接上传'}</span>
              </div>
            )}
          </div>
        )}

        {rows.length > 0 && (
          <div className="detail-upload-preview-grid">
            {rows.map(item => (
              <StagedMediaPreview key={item.key} item={item} prefix="detail-upload-preview"
                sections={options} unassignedLabel="未选择环节" disabled={uploading}
                progress={progress?.items?.[item.key]} onRemove={onRemove} onAssign={assign} onPreviewError={previewFailed} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
