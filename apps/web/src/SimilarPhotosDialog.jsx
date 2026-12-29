import React from 'react';
import SimilarPhotoCard from './SimilarPhotoCard';
import PermButton from './permissions/PermButton';
import { Button, Empty, Modal, Spin, Typography } from './ui';
import { rankSimilarPhotos } from './utils/photoQuality';

export default function SimilarPhotosDialog({
  projectId, title, workspaceId, showStationAction, readOnly, isMobile,
  canDeletePhotos, ownPhotosOnly, canDeleteItem, groups, photos, loading, error,
  onRetry, deleting, onDelete, onClose, onOpen,
}) {
  // Only this dialog owns the selection. Closing via Escape, backdrop or a
  // thumbnail always starts the next review with an empty selection.
  const [selecting, setSelecting] = React.useState(false);
  const [selected, setSelected] = React.useState(() => new Set());
  const ranked = React.useMemo(() => (groups || []).map(ids => {
    // Batch previews don't carry scores or quality labels.
    const members = ids.some(id => photos[id]?.previewOnly) ? [] : ids;
    return { ids, ...rankSimilarPhotos(members, photos) };
  }), [groups, photos]);

  function toggle(ids, keep) {
    setSelected(previous => {
      const next = new Set(previous);
      const allSelected = ids.every(id => previous.has(String(id)));
      for (const id of ids) {
        const key = String(id);
        if (canDeleteItem(photos[id]) && (keep ? keep.has(key) : !allSelected)) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  function confirmDelete(ids, name) {
    if (deleting || !canDeletePhotos || !ids.length || ids.some(id => !canDeleteItem(photos[id]))) return;
    const batch = name === undefined;
    Modal.confirm({
      title: batch ? '确认删除所选照片' : '确认删除照片',
      okText: batch ? '删除所选照片' : '删除照片',
      okButtonProps: { type: 'danger' },
      content: batch ? `删除后不可恢复，确定要删除 ${ids.length} 张照片吗？`
        : `删除后不可恢复，确定要删除「${name}」吗？`,
      onOk: async () => {
        const removed = await onDelete(ids);
        if (!removed) return false;
        setSelected(previous => {
          const next = new Set(previous);
          removed.forEach(id => next.delete(String(id)));
          return next;
        });
        if (batch) setSelecting(false);
        return true;
      },
    });
  }

  return <Modal visible title="相似照片分组" className="detail-sim-modal" onCancel={onClose}
    footer={null} size="large" width={isMobile ? 'calc(100vw - 16px)' : undefined}
    bodyStyle={isMobile ? { maxHeight: '72vh', overflowY: 'auto', padding: '10px 12px 12px' } : undefined}>
    <div className="similarity-modal-body">
      {canDeletePhotos && <div className="similarity-toolbar">
        {selecting ? <>
          <Button type="tertiary" onClick={() => { setSelecting(false); setSelected(new Set()); }}>取消选择</Button>
          <PermButton perms={['photos.delete']} type="danger" loading={deleting}
            disabled={deleting || !selected.size || [...selected].some(id => !canDeleteItem(photos[id]))}
            onClick={() => confirmDelete([...selected])}>
            {ownPhotosOnly ? '删除我的' : '删除'} ({selected.size})
          </PermButton>
        </> : <Button type="tertiary" onClick={() => setSelecting(true)}>批量选择</Button>}
      </div>}
      {loading ? <div className="similarity-state"><Spin tip="正在加载相似照片" /></div>
        : error ? <div className="similarity-state">
          <Typography.Text type="danger">{error}</Typography.Text>
          <Button onClick={onRetry}>重试</Button>
        </div>
        : ranked.length ? <div className="similarity-list">
          {ranked.map(({ ids, topIds, lowerIds }, index) => {
            const eligible = canDeletePhotos && selecting ? ids.filter(id => canDeleteItem(photos[id])) : [];
            return <div key={index} className="similarity-group">
              <div className="similarity-group-head">
                <span>相似组 {index + 1}</span>
                <span className="similarity-group-head-side">
                  <span className="similarity-group-count">{ids.length} 张照片</span>
                  {eligible.some(id => lowerIds.has(String(id))) &&
                    <button type="button" className="similarity-group-selectall similarity-group-keepbest"
                      title="选择本组中评分较低、尚未加推荐标记且有权删除的照片"
                      onClick={() => toggle(ids, lowerIds)}>选择较低分</button>}
                  {eligible.length > 0 && <button type="button" className="similarity-group-selectall"
                    onClick={() => toggle(eligible)}>
                    {eligible.every(id => selected.has(String(id))) ? '取消全选' : ownPhotosOnly ? '全选我的' : '全选本组'}
                  </button>}
                </span>
              </div>
              <div className="similarity-group-images">
                {ids.map(id => <SimilarPhotoCard key={id} id={id} photo={photos[id]}
                  projectId={projectId} projectTitle={title} workspaceId={workspaceId}
                  showStationAction={showStationAction} demo={readOnly}
                  best={topIds.has(String(id))} tied={topIds.size > 1}
                  selectable={canDeletePhotos && canDeleteItem(photos[id])} selecting={selecting}
                  selected={selected.has(String(id))} deleting={deleting}
                  onToggle={id => toggle([id])} onDelete={(id, name) => confirmDelete([String(id)], name || `#${id}`)}
                  onOpen={event => onOpen(event, id)} />)}
              </div>
            </div>;
          })}
        </div> : <div className="similarity-state"><Empty description="未发现相似分组" /></div>}
    </div>
  </Modal>;
}
