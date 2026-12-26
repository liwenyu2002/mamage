import { shareStatusLabel } from './utils/sharingStatus';
import React from 'react';
import { Copy, Link2, X } from 'lucide-react';
import { Button, Input, Modal, MotionModal, SegmentedControl, Toast } from './ui';
import GlassSelect from './ui/GlassSelect';
import { IconChevronRight, IconShare } from './ui/icons';
import {
  listWorkspaceAlbums,
  getInternalShare, createInternalShare,
  retryInternalCopy,
  revokeInternalShare, listUnitMembers, searchUnitCandidates, listRecipients,
  setUnitMember, removeUnitMember, listFaceGrants, grantFaceSearch, revokeFaceSearch,
  createPublicShare, revokePublicShare, listPendingPublicPhotos, approvePublicPhotos,
  getAiWorkspaceStats,
  createFolderShare, revokeFolderShare, retryFolderCopy,
} from './services/workspaceService';
import { publicEntryUrl } from './services/networkService';
import useShareLink from './useShareLink';
import {
  publicRecords, receivedRecords, sentAlbumRecords, sentFolderRecords, sentRecords, ShareRecordStatus, useShareRecords,
} from './ShareRecords';
import { copyText } from './utils/clipboard';
import { buildAlbumUploadUrl } from './utils/albumUploadLink';
import { navigate } from './utils/navigation';
import { memberRoleLabel } from './utils/accessRoles';
import './WorkspacePanel.css';
import MembershipRequestsPanel from './MembershipRequestsPanel';

const MODES = [
  { value: 'read', label: '只读', detail: '实时同步，可查看和下载原片' },
  { value: 'copy', label: '可复制', detail: '生成独立副本，之后不随源相册变化' },
  { value: 'collaborate', label: '共同编辑', detail: '可继续上传和修改，最长 90 天' },
];
const TIMED_EXPIRY_OPTIONS = [
  { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' },
];
const INTERNAL_EXPIRY_OPTIONS = [...TIMED_EXPIRY_OPTIONS, { value: 'permanent', label: '永久' }];

function WorkspaceSelect({ children, disabled, ...props }) {
  return <span className={`workspace-select${disabled ? ' is-disabled' : ''}`}>
    <select {...props} className="mamage-input-wrapper" disabled={disabled}>{children}</select>
    <IconChevronRight className="workspace-select-chevron" />
  </span>;
}

function parseCopyResult(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_) { return null; }
}

function shortDate(value) {
  if (!value) return '永久有效';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '未知' : date.toLocaleDateString('zh-CN');
}

function expiryLabel(value) {
  return value ? `${shortDate(value)}到期` : '永久有效';
}

export default function WorkspacePanel({ visible, onClose, workspaceInfo, initialProjectId, initialTab,
  initialPhotoIds = [], albumShareProject = null, folderShareFolder = null, onOpenProject }) {
  const activeUnitId = workspaceInfo?.activeUnitId;
  const activeUnit = workspaceInfo?.units?.find((unit) => Number(unit.id) === Number(activeUnitId));
  const albumShareProjectId = Number(albumShareProject?.id) || null;
  const folderShareFolderId = folderShareFolder?.id || null;
  const itemShare = Boolean(albumShareProjectId || folderShareFolderId);
  const modes = MODES;
  const canManage = workspaceInfo?.access?.canManageMembers ?? Boolean(workspaceInfo?.collegeAdmin || activeUnit?.role === 'manager');
  const canManageAccounts = workspaceInfo?.access?.canManageAccounts === true;
  const canShare = workspaceInfo?.access?.canShare ?? Boolean(workspaceInfo?.collegeAdmin || ['editor', 'manager'].includes(activeUnit?.role));
  const openingTab = itemShare ? (canShare ? 'create' : 'sent')
    : initialTab === 'members' && canManage ? 'members'
      : initialPhotoIds.length || initialProjectId ? 'create' : 'received';
  const [tab, setTab] = React.useState(openingTab);
  const sentSource = folderShareFolderId ? sentFolderRecords : albumShareProjectId ? sentAlbumRecords : sentRecords;
  const sources = { received: receivedRecords, sent: sentSource, public: publicRecords };
  const publicFilter = React.useMemo(() => folderShareFolderId ? { folderId: folderShareFolderId }
    : albumShareProjectId ? { projectId: albumShareProjectId } : null, [folderShareFolderId, albumShareProjectId]);
  const [records, refreshLists] = useShareRecords(visible && activeUnitId ? sources[tab] : null, activeUnitId,
    tab === 'public' ? publicFilter : null);
  const { copyShareLink, shareLinkDialog } = useShareLink();
  const [projects, setProjects] = React.useState([]);
  const [members, setMembers] = React.useState([]);
  const [faceGrants, setFaceGrants] = React.useState([]);
  const [aiStats, setAiStats] = React.useState([]);
  const [detail, setDetail] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [targetUnitId, setTargetUnitId] = React.useState('');
  const [targetUserId, setTargetUserId] = React.useState('');
  const [recipients, setRecipients] = React.useState([]);
  const [projectId, setProjectId] = React.useState('');
  const [mode, setMode] = React.useState('read');
  const [expiry, setExpiry] = React.useState('30');
  const [candidateQuery, setCandidateQuery] = React.useState('');
  const [candidates, setCandidates] = React.useState([]);
  const [candidateId, setCandidateId] = React.useState('');
  const [candidateRole, setCandidateRole] = React.useState('editor');
  const [publicSync, setPublicSync] = React.useState('approval');
  const [publicExpiry, setPublicExpiry] = React.useState('30');
  const [pendingCode, setPendingCode] = React.useState('');
  const [pendingPhotos, setPendingPhotos] = React.useState([]);
  const [pendingIds, setPendingIds] = React.useState([]);
  const pendingSession = React.useRef(null);
  const closePending = React.useCallback(() => {
    pendingSession.current = null;
    setPendingCode('');
    setPendingPhotos([]);
    setPendingIds([]);
  }, []);
  const [closing, setClosing] = React.useState(false);
  const closeTimer = React.useRef(null);
  const uploadLinkInput = React.useRef(null);
  const uploadLink = albumShareProjectId ? buildAlbumUploadUrl(albumShareProjectId, activeUnitId, publicEntryUrl()) : '';
  const expiryOptions = mode === 'collaborate' ? TIMED_EXPIRY_OPTIONS : INTERNAL_EXPIRY_OPTIONS;
  const shareTargets = (workspaceInfo?.shareTargets || [])
    .filter((unit) => Number(unit.id) !== Number(activeUnitId));
  const targetNameCounts = new Map();
  if (albumShareProjectId) {
    for (const { name } of shareTargets) targetNameCounts.set(name, (targetNameCounts.get(name) || 0) + 1);
  }

  const changeMode = (next) => {
    setMode(next);
    if (next === 'collaborate' && expiry === 'permanent') setExpiry('30');
  };

  React.useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const handleCancel = () => {
    if (!itemShare) return onClose();
    if (closing) return;
    setClosing(true);
    closeTimer.current = window.setTimeout(onClose, 220);
  };

  React.useEffect(() => {
    setTab(openingTab);
    setProjectId(String(albumShareProjectId || initialProjectId || ''));
    setDetail(null);
    closePending();
  }, [activeUnitId, albumShareProjectId, folderShareFolderId, initialProjectId, openingTab, closePending]);
  React.useEffect(() => {
    if (!visible || tab !== 'public') closePending();
  }, [visible, tab, closePending]);

  const needsProjects = !itemShare && (tab === 'public' || (tab === 'create' && !initialPhotoIds.length));
  const needsMembers = !itemShare && canManage && tab === 'members';
  React.useEffect(() => {
    if (!visible || !activeUnitId || (!needsProjects && !needsMembers)) return;
    let live = true;
    Promise.all([
      needsProjects && listWorkspaceAlbums().then(rows => { if (live) setProjects(rows || []); }),
      needsMembers && listUnitMembers(activeUnitId).then(rows => { if (live) setMembers(rows || []); }),
      needsMembers && getAiWorkspaceStats().then(data => { if (live) setAiStats(data.rows || []); }),
      needsMembers && workspaceInfo?.collegeAdmin && listFaceGrants().then(rows => { if (live) setFaceGrants(rows || []); }),
    ]).catch(err => { if (live) Toast.error(err.message || '工作空间加载失败'); });
    return () => { live = false; };
  }, [visible, activeUnitId, needsProjects, needsMembers, workspaceInfo?.collegeAdmin]);

  const received = React.useMemo(() => tab === 'received' && records ? [...records.albums, ...records.folders] : [], [records, tab]);
  const sent = tab === 'sent' && records ? [...records.albums, ...records.folders] : [];
  const publicShares = records?.links || [];
  const visibleSent = folderShareFolderId ? sent.filter(share => share.folderId === folderShareFolderId && share.mode !== 'public') : albumShareProjectId
    ? sent.filter((share) => share.shareType === 'album' && Number(share.projectId) === albumShareProjectId)
    : sent.filter(share => share.mode !== 'public');
  const visiblePublicShares = folderShareFolderId ? publicShares.filter(share => share.folderId === folderShareFolderId) : albumShareProjectId
    ? publicShares.filter((share) => Number(share.projectId) === albumShareProjectId)
    : publicShares;

  React.useEffect(() => {
    if (!visible || !targetUnitId) { setRecipients([]); return undefined; }
    let live = true;
    listRecipients(targetUnitId).then((rows) => { if (live) setRecipients(rows || []); })
      .catch(() => { if (live) setRecipients([]); });
    return () => { live = false; };
  }, [visible, targetUnitId]);

  React.useEffect(() => {
    if (!visible || !canManageAccounts || candidateQuery.trim().length < 2) {
      setCandidates([]);
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      searchUnitCandidates(activeUnitId, candidateQuery.trim())
        .then((rows) => { if (live) setCandidates(rows || []); })
        .catch(() => { if (live) setCandidates([]); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [visible, canManageAccounts, activeUnitId, candidateQuery]);

  React.useEffect(() => {
    if (!visible || !received.some((share) => share.mode === 'copy' && !['ready', 'failed'].includes(share.copyStatus))) {
      return undefined;
    }
    const timer = setTimeout(refreshLists, 3000);
    return () => clearTimeout(timer);
  }, [visible, received, refreshLists]);

  const openReceivedFolder = share => {
    const target = share.copyFolderId ? { folder: share.copyFolderId } : { sharedFolder: share.id };
    navigate('/?' + new URLSearchParams(target));
    onClose();
  };

  const openDetail = async (share) => {
    setBusy(true);
    try {
      const data = await getInternalShare(share.id);
      setDetail(data);
    } catch (err) { Toast.error(err.message || '分享已失效'); }
    finally { setBusy(false); }
  };

  const loadMoreDetail = async () => {
    if (!detail?.hasMore || busy) return;
    setBusy(true);
    try {
      const next = await getInternalShare(detail.id, detail.photos.length);
      setDetail((current) => current?.id === detail.id
        ? { ...next, photos: [...current.photos, ...(next.photos || [])] } : current);
    } catch (err) { Toast.error(err.message || '更多照片加载失败'); }
    finally { setBusy(false); }
  };

  const refreshAfterShareChange = async () => {
    if (!await refreshLists()) Toast.warning('分享已保存，记录列表未能刷新');
  };

  const submitShare = async () => {
    const selectedProjectId = albumShareProjectId || Number(projectId);
    if (!targetUnitId) return Toast.warning('请选择接收部门');
    if (!folderShareFolderId && !initialPhotoIds.length && !selectedProjectId) return Toast.warning('请选择相册');
    setBusy(true);
    try {
      const body = {
        shareType: initialPhotoIds.length ? 'collection' : 'album',
        ...(initialPhotoIds.length ? { photoIds: initialPhotoIds } : { projectId: selectedProjectId }),
        targetUnitId: Number(targetUnitId), targetUserId: targetUserId ? Number(targetUserId) : null,
        mode,
        ...(expiry === 'permanent' ? { permanent: true } : { expiresInDays: Number(expiry) }),
      };
      if (folderShareFolderId) await createFolderShare({ ...body, shareType: 'folder', folderId: folderShareFolderId });
      else await createInternalShare(body);
      setTab('sent');
      Toast.success(mode === 'copy' ? '已开始生成独立副本' : '分享已创建');
    } catch (err) { Toast.error(err.message || '创建分享失败'); }
    finally { setBusy(false); }
  };

  const revokeShare = (share, isPublic = false) => Modal.confirm({
    title: isPublic ? '撤销公开链接' : '撤销部门分享',
    content: isPublic ? '撤销后，原链接将无法继续访问。' : '撤销后，接收方将不能继续访问此分享。',
    okText: '撤销分享',
    okButtonProps: { type: 'danger' },
    onOk: async () => {
      setBusy(true);
      try {
        if (isPublic) {
          await (share.folderShareId ? revokeFolderShare(share.folderShareId) : revokePublicShare(share.code));
          if (pendingSession.current?.code === share.code) closePending();
        } else await (share.shareType === 'folder' ? revokeFolderShare(share.id) : revokeInternalShare(share.id));
        await refreshAfterShareChange();
        Toast.success(isPublic ? '链接已撤销' : '分享已撤销');
      } catch (err) { Toast.error(err.message || '撤销失败'); }
      finally { setBusy(false); }
    },
  });

  const retryCopy = async (share) => {
    setBusy(true);
    try {
      if (share.shareType === 'folder') await retryFolderCopy(share.id);
      else await retryInternalCopy(share.id);
      await refreshAfterShareChange();
      Toast.success('已重新开始复制');
    } catch (err) { Toast.error(err.message || '重试失败'); }
    finally { setBusy(false); }
  };

  const addMember = async () => {
    if (!candidateId) return Toast.warning('请选择用户');
    setBusy(true);
    try {
      await setUnitMember(activeUnitId, candidateId, candidateRole);
      setMembers(await listUnitMembers(activeUnitId));
      setCandidateId('');
      setCandidateQuery('');
      Toast.success('成员已更新');
    } catch (err) { Toast.error(err.message || '更新成员失败'); }
    finally { setBusy(false); }
  };

  const changeMemberRole = async (member, role) => {
    setBusy(true);
    try {
      await setUnitMember(activeUnitId, member.id, role);
      setMembers(current => current.map(person => person.id === member.id ? { ...person, role } : person));
      Toast.success('组内角色已更新');
    } catch (err) { Toast.error(err.message || '更新成员失败'); }
    finally { setBusy(false); }
  };

  const submitPublicShare = async () => {
    const selectedProjectId = albumShareProjectId || Number(projectId);
    if (!folderShareFolderId && !selectedProjectId) return Toast.warning('请选择相册');
    setBusy(true);
    try {
      const options = {
        shareType: 'project', projectId: selectedProjectId,
        syncMode: canManage ? publicSync : 'approval',
        expiresInSeconds: Number(publicExpiry) * 86400,
      };
      const created = folderShareFolderId ? await createFolderShare({ folderId: folderShareFolderId,
        mode: 'public', syncMode: options.syncMode, expiresInDays: Number(publicExpiry) }) : await createPublicShare(options);
      await copyShareLink(created, '公开链接已创建并复制');
      await refreshAfterShareChange();
    } catch (err) { Toast.error(err.message || '创建公开链接失败'); }
    finally { setBusy(false); }
  };

  const openPending = async (code) => {
    closePending();
    const session = { code };
    pendingSession.current = session;
    setBusy(true);
    try {
      const result = await listPendingPublicPhotos(code);
      if (pendingSession.current !== session) return;
      setPendingCode(code);
      setPendingPhotos(result.photos || []);
    } catch (err) { Toast.error(err.message || '待确认照片加载失败'); }
    finally { setBusy(false); }
  };

  const approvePending = async () => {
    if (!pendingIds.length) return Toast.warning('请选择照片');
    const session = pendingSession.current;
    if (!session || busy) return;
    const submitted = new Set(pendingIds);
    setBusy(true);
    try {
      await approvePublicPhotos(session.code, pendingIds);
      if (pendingSession.current === session) {
        setPendingPhotos(current => current.filter(photo => !submitted.has(photo.id)));
        setPendingIds(current => current.filter(id => !submitted.has(id)));
      }
      await Promise.all([
        refreshAfterShareChange(),
        pendingSession.current === session && listPendingPublicPhotos(session.code).then(result => {
          if (pendingSession.current !== session) return;
          const photos = result.photos || [];
          const remaining = new Set(photos.map(photo => photo.id));
          setPendingPhotos(photos);
          setPendingIds(current => current.filter(id => remaining.has(id)));
        }).catch(() => {
          if (pendingSession.current === session) Toast.warning('已确认照片，待确认列表未能刷新');
        }),
      ]);
      Toast.success('已同步到公开链接');
    } catch (err) { Toast.error(err.message || '确认失败'); }
    finally { setBusy(false); }
  };

  const changeFaceGrant = async (userId, granted, canManage = false) => {
    const previous = faceGrants;
    setFaceGrants(current => [...current.filter(grant => Number(grant.userId) !== Number(userId)),
      ...(granted ? [{ userId: Number(userId), collegeWide: 1, canManage }] : [])]);
    setBusy(true);
    try {
      if (granted) await grantFaceSearch(userId, canManage);
      else await revokeFaceSearch(userId);
      setFaceGrants(await listFaceGrants());
      Toast.success(granted ? '人物权限已更新' : '人物权限已取消');
    } catch (err) {
      try { setFaceGrants(await listFaceGrants()); } catch (_) { setFaceGrants(previous); }
      Toast.error(err.message === 'COLLEGE_ADMIN_REQUIRED' ? '只有学院管理员可以调整人物权限'
        : err.message && !/^[A-Z0-9_]+$/.test(err.message) ? err.message : '权限更新失败，请刷新后重试');
    }
    finally { setBusy(false); }
  };

  const copyUploadLink = async () => {
    try {
      await copyText(uploadLink);
      Toast.success('上传链接已复制');
    } catch {
      uploadLinkInput.current?.focus(); uploadLinkInput.current?.select();
      Toast.warning('请长按或选中上方链接复制');
    }
  };

  const Dialog = itemShare ? MotionModal : Modal;
  const createAction = <Button type="primary" icon={<IconShare />} loading={busy}
    disabled={!targetUnitId} onClick={submitShare}>分享给部门</Button>;
  const publicAction = <Button type="primary" icon={<Link2 />} loading={busy}
    disabled={!(itemShare || projectId)} onClick={submitPublicShare}>创建外链</Button>;
  const currentAction = !activeUnitId || !itemShare || !canShare ? null
    : tab === 'create' ? createAction
      : tab === 'public' ? publicAction
        : tab === 'upload' && albumShareProjectId
          ? <Button type="primary" icon={<Copy />} onClick={copyUploadLink}>复制上传链接</Button>
          : null;
  const tabs = itemShare ? (canShare ? [
    ['create', '部门分享'], ['public', '公开分享'], ...(!folderShareFolderId ? [['upload', '邀请上传']] : []), ['sent', '部门记录'],
  ] : [['sent', '部门记录']]) : [
    ['received', '与我共享'], ['sent', '已发分享'],
    ...(canShare ? [['create', '创建分享'], ['public', '公开分享']] : []),
    ...(canManage ? [['members', '成员']] : []),
  ];

  return (
    <>
    <Dialog visible={visible && !closing} onCancel={handleCancel} title={folderShareFolderId ? '分享文件夹' : albumShareProjectId ? '分享相册' : (activeUnit?.name || '工作空间')}
      className={`workspace-dialog${itemShare ? ' is-album-share' : ''}`}
      width={itemShare ? 560 : 920}
      footer={currentAction ? <><Button type="tertiary" onClick={handleCancel}>取消</Button>{currentAction}</> : null}>
      {!activeUnitId ? <div className="workspace-empty">历史相册暂不支持部门分享，请先切换到一个部门。</div> : <>
        {itemShare ? (
          <div className="workspace-album-summary">
            <span>{folderShareFolderId ? '当前文件夹' : '当前相册'}</span>
            <strong title={folderShareFolder?.title || albumShareProject?.title}>{folderShareFolder?.title || albumShareProject?.title || '未命名'}</strong>
            <span>{activeUnit?.name}</span>
          </div>
        ) : null}
        <SegmentedControl className={itemShare ? 'workspace-album-tabs' : undefined} kind="tabs"
          label={folderShareFolderId ? '文件夹分享方式' : albumShareProjectId ? '相册分享方式' : '工作空间'}
          value={tab} onChange={(next) => { setTab(next); setDetail(null); }}
          options={tabs.map(([value, label]) => ({ value, label }))} />

        {tab === 'upload' && albumShareProjectId && canShare ? <div className="workspace-section">
          <label className="workspace-field">
            <span className="workspace-field-label">相册上传链接</span>
            <input ref={uploadLinkInput} className="mamage-input-wrapper" aria-label="相册上传链接" value={uploadLink} readOnly onFocus={event => event.target.select()} />
          </label>
          <p className="workspace-mode-help">需要登录 · 沿用相册权限</p>
        </div> : null}

        {tab === 'received' && <div className="workspace-section">
          <ShareRecordStatus records={records} onRetry={refreshLists} emptyText={!received.length && '暂无收到的分享'} />
          {received.map((share) => {
            const copy = parseCopyResult(share.copyResult);
            const origin = [share.sourceOrganizationName, share.sourceUnitName].filter(Boolean).join(' / ');
            return <div className="workspace-row" key={`${share.shareType}-${share.id}`}>
              <div className="workspace-row-main">
                <strong>{share.albumName || (share.shareType === 'collection' ? '照片集合' : '相册')}</strong>
                {origin ? <span className="workspace-share-origin">来自 {origin}</span> : null}
                <span className="workspace-row-meta">
                  {share.sharedByName ? <span>{share.sharedByName} 分享</span> : null}
                  <span className={`workspace-status${share.copyStatus === 'failed' ? ' is-error' : ''}`}>{shareStatusLabel(share)}</span>
                  <span>{expiryLabel(share.expiresAt)}</span>
                </span>
              </div>
              {share.shareType === 'folder' && share.mode === 'copy' &&
                <Button size="small" onClick={() => openReceivedFolder(share)}>打开副本文件夹</Button>}
              {copy?.projectId ? <Button size="small" onClick={() => { onOpenProject(copy.projectId); onClose(); }}>打开副本</Button>
                : share.mode === 'copy' && share.copyStatus === 'failed'
                  ? <Button size="small" disabled={busy} onClick={() => retryCopy(share)}>重试</Button>
                  : share.mode !== 'copy' ? <Button size="small" disabled={busy} onClick={() => {
                    if (share.shareType === 'folder') openReceivedFolder(share);
                    else if (share.shareType === 'album' && share.projectId) { onOpenProject(share.projectId); onClose(); }
                    else openDetail(share);
                  }}>查看</Button> : null}
            </div>;
          })}
          {detail && <div className="workspace-share-detail">
            <div className="workspace-detail-head">
              <strong>{detail.albumName || '共享照片'}</strong>
              <Button size="small" type="tertiary" icon={<X />} onClick={() => setDetail(null)} aria-label="关闭分享预览" title="关闭分享预览" />
            </div>
            <div className="workspace-share-context">
              来自 {[detail.sourceOrganizationName, detail.sourceUnitName].filter(Boolean).join(' / ')}
              {detail.sharedByName ? ` · ${detail.sharedByName} 分享` : ''}
              {detail.createdAt ? ` · ${shortDate(detail.createdAt)}` : ''}
            </div>
            {detail.mode !== 'copy' && detail.projectId &&
              <Button size="small" onClick={() => { onOpenProject(detail.projectId); onClose(); }}>打开相册</Button>}
            <div className="workspace-photo-grid">
              {(detail.photos || []).map((photo) => <a key={photo.id} href={photo.url} target="_blank" rel="noreferrer"
                title={photo.title || '打开原片'}>
                <img src={photo.thumbUrl || photo.url} alt={photo.title || '共享照片'} loading="lazy" />
                <span>{photo.title || (photo.type === 'video' ? '视频' : '照片')}</span>
              </a>)}
            </div>
            {detail.hasMore && <Button size="small" loading={busy} onClick={loadMoreDetail}>
              加载更多（{detail.photos.length}/{detail.total}）
            </Button>}
          </div>}
        </div>}

        {tab === 'sent' && <div className="workspace-section">
          <ShareRecordStatus records={records} onRetry={refreshLists} emptyText={!visibleSent.length && '还没有发出的部门分享'} />
          {visibleSent.map((share) =>
            <div className="workspace-row" key={`${share.shareType}-${share.id}`}>
              <div className="workspace-row-main">
                <strong>{share.albumName || '照片集合'}</strong>
                <span className="workspace-row-meta">
                  <span>发给 {share.targetUserName || share.targetUnitName}</span>
                  <span className={`workspace-status${share.copyStatus === 'failed' ? ' is-error' : ''}`}>{shareStatusLabel(share)}</span>
                  <span>{expiryLabel(share.expiresAt)}</span>
                </span>
              </div>
              {!share.revokedAt && <Button size="small" disabled={busy} onClick={() => revokeShare(share)}>撤销</Button>}
              {!share.revokedAt && share.mode === 'copy' && share.copyStatus === 'failed' && <Button size="small" disabled={busy} onClick={() => retryCopy(share)}>重试</Button>}
            </div>)}
        </div>}

        {tab === 'create' && canShare && (itemShare ? <div className="workspace-album-form">
          <div className="workspace-album-fields">
            <GlassSelect label="接收部门" value={targetUnitId} placeholder="选择部门"
              className={albumShareProjectId ? 'workspace-album-department' : undefined}
              options={shareTargets.map(({ id, name }) => ({
                value: String(id),
                label: targetNameCounts.get(name) > 1 ? `${name} · 部门编号 ${id}` : name,
              }))}
              onChange={(next) => { setTargetUnitId(String(next)); setTargetUserId(''); }} />
            <GlassSelect label="接收人" value={targetUserId} disabled={!targetUnitId}
              options={targetUnitId ? [
                { value: '', label: '部门所有成员' },
                ...recipients.map((person) => ({ value: String(person.id), label: person.name || person.email })),
              ] : [{ value: '', label: '先选择部门' }]}
              onChange={(next) => setTargetUserId(String(next))} />
          </div>
          <div className="workspace-album-mode">
            <span className="mamage-field-label">分享方式</span>
            <SegmentedControl label="分享方式" options={modes} value={mode} onChange={changeMode} />
            <p className="workspace-mode-help" key={mode}>{MODES.find((option) => option.value === mode)?.detail.replace('源相册', folderShareFolderId ? '源文件夹' : '源相册')}</p>
            {folderShareFolderId && <p className="workspace-mode-help">{mode === 'copy' ? '复制当前文件夹层级和本组非私密相册，之后独立保存。' : '包含本组文件夹及子文件夹中的非私密相册；新增、移入、移出实时同步。文件夹结构由来源部门维护。'}</p>}
          </div>
          <div className="workspace-album-fields">
            <GlassSelect label="有效期" value={expiry} upward
              options={expiryOptions} onChange={(next) => setExpiry(String(next))} />
          </div>
        </div> : <div className="workspace-form">
          {!albumShareProjectId ? <label className="workspace-field"><span className="workspace-field-label">分享素材</span>
            {initialPhotoIds.length ? <span className="workspace-selected-count">{initialPhotoIds.length} 项选中素材</span> :
              <WorkspaceSelect value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">选择相册</option>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name || project.title}</option>)}
              </WorkspaceSelect>}
          </label> : null}
          <label className="workspace-field"><span className="workspace-field-label">接收部门</span>
            <WorkspaceSelect value={targetUnitId} onChange={(event) => { setTargetUnitId(event.target.value); setTargetUserId(''); }}>
              <option value="">选择部门</option>
              {shareTargets.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
            </WorkspaceSelect>
          </label>
          <label className="workspace-field"><span className="workspace-field-label">接收人</span>
            <WorkspaceSelect value={targetUserId} disabled={!targetUnitId} onChange={(event) => setTargetUserId(event.target.value)}>
              <option value="">部门所有成员</option>
              {recipients.map((person) => <option key={person.id} value={person.id}>{person.name || person.email}</option>)}
            </WorkspaceSelect>
          </label>
          <div className="workspace-mode-field">
            <span className="workspace-field-label">分享方式</span>
            <div className="workspace-mode-list" role="radiogroup" aria-label="分享方式">
              {MODES.map((option) => <label key={option.value} className={mode === option.value ? 'is-selected' : ''}>
                <input type="radio" name="workspace-share-mode" value={option.value} checked={mode === option.value}
                  onChange={() => changeMode(option.value)} />
                <strong>{option.label}</strong>
              </label>)}
            </div>
            <p className="workspace-mode-help">{MODES.find((option) => option.value === mode)?.detail}</p>
          </div>
          <label className="workspace-field"><span className="workspace-field-label">有效期</span>
            <WorkspaceSelect value={expiry} onChange={(event) => setExpiry(event.target.value)}>
              {expiryOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </WorkspaceSelect>
          </label>
          <div className="workspace-form-actions">
            {createAction}
          </div>
        </div>)}

        {tab === 'public' && canShare && <div className="workspace-section">
          {itemShare ? <div className="workspace-album-public-form">
            <div className="workspace-album-fields">
              <GlassSelect label="新增照片" value={publicSync} disabled={!canManage}
                options={[
                  { value: 'approval', label: '新增照片需负责人确认' },
                  ...(canManage ? [{ value: 'automatic', label: '新增照片自动同步' }] : []),
                ]} onChange={(next) => setPublicSync(String(next))} />
              <GlassSelect label="有效期" value={publicExpiry}
                options={[{ value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }]}
                onChange={(next) => setPublicExpiry(String(next))} />
            </div>
            <p className="workspace-mode-help">持链接者可在有效期内查看、逐张下载。</p>
          </div> : <div className="workspace-public-create">
            {!albumShareProjectId ? <label className="workspace-field"><span className="workspace-field-label">相册</span><WorkspaceSelect value={projectId} onChange={(event) => setProjectId(event.target.value)} aria-label="选择公开分享相册">
              <option value="">选择相册</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name || project.title}</option>)}
            </WorkspaceSelect></label> : null}
            <label className="workspace-field"><span className="workspace-field-label">新增照片</span><WorkspaceSelect value={publicSync} disabled={!canManage}
              onChange={(event) => setPublicSync(event.target.value)} aria-label="新增照片同步方式">
              <option value="approval">新增照片需负责人确认</option>
              {canManage && <option value="automatic">新增照片自动同步</option>}
            </WorkspaceSelect></label>
            <label className="workspace-field"><span className="workspace-field-label">有效期</span><WorkspaceSelect value={publicExpiry} onChange={(event) => setPublicExpiry(event.target.value)} aria-label="公开链接有效期">
              <option value="7">7 天</option><option value="30">30 天</option><option value="90">90 天</option>
            </WorkspaceSelect></label>
            {publicAction}
          </div>}
          <ShareRecordStatus records={records} onRetry={refreshLists} />
          {visiblePublicShares.map((share) => <div className="workspace-row" key={share.code}>
            <div className="workspace-row-main">
              <strong>{share.albumName || share.title || '照片集合'}</strong>
              <span>{share.syncMode === 'automatic' ? '自动同步' : '人工确认'} · {expiryLabel(share.expiresAt)}
                {Number(share.pendingCount) > 0 ? ` · ${share.pendingCount} 张待确认` : ''}</span>
            </div>
            <Button size="small" icon={<Copy />} onClick={() => copyShareLink(share, '链接已复制')}>复制链接</Button>
            {canManage && Number(share.pendingCount) > 0 && <Button size="small" disabled={busy}
              onClick={() => openPending(share.code)}>确认照片</Button>}
            <Button size="small" disabled={busy} onClick={() => revokeShare(share, true)}>撤销</Button>
          </div>)}
          {pendingCode && <div className="workspace-share-detail">
            <div className="workspace-detail-head"><strong>待确认照片</strong>
              <Button size="small" type="tertiary" icon={<X />} onClick={closePending} aria-label="关闭待确认照片" title="关闭待确认照片" /></div>
            <div className="workspace-photo-grid">
              {pendingPhotos.map((photo) => <label className="workspace-pending-photo" key={photo.id}>
                <img src={photo.thumbUrl} alt={photo.title || '待确认照片'} loading="lazy" />
                <span className="workspace-pending-photo-caption"><input type="checkbox" className="mamage-photo-check-input"
                  checked={pendingIds.includes(photo.id)} onChange={(event) =>
                  setPendingIds((ids) => event.target.checked ? [...ids, photo.id] : ids.filter((id) => id !== photo.id))} />
                  <span className="mamage-photo-checkmark" aria-hidden="true" />
                  <span className="workspace-pending-photo-title">{photo.title || '照片'}</span></span>
              </label>)}
            </div>
            <Button type="primary" loading={busy} disabled={busy || !pendingIds.length} onClick={approvePending}>确认选中照片</Button>
          </div>}
        </div>}

        {tab === 'members' && canManage && <div className="workspace-section">
          <MembershipRequestsPanel unitId={activeUnitId} onUpdated={() => {
            listUnitMembers(activeUnitId).then(setMembers).catch(() => {});
          }} />
          {aiStats.length > 0 && <div className="workspace-stats">
            <strong>近 30 天 AI 使用</strong>
            {aiStats.map((item) => <span key={item.unitId || 'legacy'}>
              {item.unitName || '历史'}：{item.jobCount} 次 · {item.tokensUsed} tokens
            </span>)}
          </div>}
          {canManageAccounts && <div className="workspace-member-add">
            <Input value={candidateQuery} onChange={(value) => { setCandidateQuery(value); setCandidateId(''); }}
              placeholder="搜索姓名或邮箱" aria-label="搜索学院成员" />
            <WorkspaceSelect value={candidateId} onChange={(event) => setCandidateId(event.target.value)} aria-label="选择成员">
              <option value="">选择用户</option>
              {candidates.map((person) => <option key={person.id} value={person.id}>{person.name} · {person.email}</option>)}
            </WorkspaceSelect>
            <WorkspaceSelect value={candidateRole} onChange={(event) => setCandidateRole(event.target.value)} aria-label="部门角色">
              <option value="viewer">只读成员</option><option value="editor">协作者</option>
              {workspaceInfo?.collegeAdmin && <option value="manager">小组管理员</option>}
            </WorkspaceSelect>
            <Button type="primary" disabled={busy || !candidateId} onClick={addMember}>添加</Button>
            {workspaceInfo?.collegeAdmin && candidateId && <Button disabled={busy}
              onClick={() => changeFaceGrant(candidateId, true,
                faceGrants.some(grant => Number(grant.userId) === Number(candidateId) && Boolean(grant.canManage)))}>授权人物检索</Button>}
          </div>}
          {members.map((member) => <div className="workspace-row" key={member.id}>
            <div className="workspace-row-main"><strong>{member.name}</strong><span>{member.email} · {memberRoleLabel(member.role)}</span></div>
            {member.canChangeRole && <WorkspaceSelect
              value={member.role === 'manager' || member.role === 'viewer' ? member.role : 'editor'}
              aria-label={`${member.name}的小组角色`} disabled={busy}
              onChange={event => changeMemberRole(member, event.target.value)}>
              <option value="viewer">只读成员</option><option value="editor">协作者</option>
              {canManageAccounts && <option value="manager">小组管理员</option>}
            </WorkspaceSelect>}
            {workspaceInfo?.collegeAdmin && <div className="workspace-face-permissions">
              <label><input type="checkbox" disabled={busy}
                aria-label={`人物检索 ${member.name}`}
                checked={faceGrants.some(grant => Number(grant.userId) === Number(member.id))}
                onChange={event => changeFaceGrant(member.id, event.target.checked, false)} />人物检索</label>
              <label><input type="checkbox"
                aria-label={`人物档案维护 ${member.name}`}
                disabled={busy || !faceGrants.some(grant => Number(grant.userId) === Number(member.id))}
                checked={faceGrants.some(grant => Number(grant.userId) === Number(member.id) && Boolean(grant.canManage))}
                onChange={event => changeFaceGrant(member.id, true, event.target.checked)} />人物档案维护</label>
            </div>}
            {member.canRemove && <Button size="small" disabled={busy}
              onClick={() => Modal.confirm({
                title: '移除成员',
                content: `移除「${member.name}」后，该成员将无法再使用此部门的权限。`,
                okText: '移除成员',
                okButtonProps: { type: 'danger' },
                onOk: async () => {
                  setBusy(true);
                  try { await removeUnitMember(activeUnitId, member.id); setMembers(await listUnitMembers(activeUnitId)); Toast.success('已移除成员'); }
                  catch (err) { Toast.error(err.message || '移除失败'); }
                  finally { setBusy(false); }
                },
              })}>移除</Button>}
          </div>)}
        </div>}
      </>}
    </Dialog>
    {visible && shareLinkDialog}
    </>
  );
}
