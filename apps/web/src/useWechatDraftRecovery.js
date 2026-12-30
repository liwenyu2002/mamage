import { readErrorBody } from './services/httpError.mjs';
import React from 'react';
import { Modal, Toast } from './ui';
import { discardRecoverableWechatDraft, getBatch, listRecoverableWechatDrafts } from './services/newsMatrixService';
import { getToken } from './services/sessionToken';
import { loadRecoveryPhotos, recheckDraftPhotos, recoveryPhotoReferences } from './services/wechatRecoveryPhotosService';
import { contentSignature } from './utils/newsArticle';
import { articlePhotoSet } from './utils/newsPhotoSelection';
import { hasNewsDraft, newsDraftKey } from './utils/newsWriterState';
import { redactWechatActivityMaterial } from './utils/wechatRecoveryMaterial';
import { articleKey, readDraftSnapshot, removeDraftSnapshot, resolveWechatDraftLayout, wechatAiDraftKey, workflowKey } from './utils/wechatDraftState';

import { readWechatDraftSnapshots, useWechatDraftSnapshots } from './useWechatDraftSnapshots';

const WECHAT = 'wechat_article';
const EMPTY_MANUSCRIPTS = [];
const statusLabels = { pending: '等待生成', running: '生成中', failed: '生成失败' };

function isWechatContentDraft({ draft }) {
  // A failed photo check leaves a photo-only draft with just its retry references.
  if (!hasNewsDraft(draft) && !recoveryPhotoReferences(draft?.photoRecovery?.retry).length) return false;
  // Keep other channels out of the WeChat library and its delete actions.
  const channel = draft.selectedChannels?.[0] || draft.activeChannelKey;
  return channel ? channel === WECHAT : !Object.keys(draft.channelContent || {}).length || !!draft.channelContent?.[WECHAT];
}

function localDraftStatus(draft, layoutKey, stateKey) {
  const content = draft.channelContent?.[WECHAT];
  const fallback = content ? '内容稿' : '草稿';
  if (!layoutKey) return fallback;
  const workflow = readDraftSnapshot(stateKey).draft;
  const { styled, layoutBlocked } = resolveWechatDraftLayout(workflow, readDraftSnapshot(layoutKey).draft);
  if (!Array.isArray(styled?.doc) || !styled.doc.length) return fallback;
  const pending = workflow?.pendingContent;
  const restoring = pending?.article && pending.restoreId !== content?.extra?.workspaceRestoreId
    && Object.hasOwn(pending, 'baseRevision') && pending.baseRevision === draft.localDraftRevision;
  const article = restoring ? pending.article : { title: content?.title, markdown: content?.markdownText,
    photos: articlePhotoSet(draft.selectedPhotos, content?.photos) };
  // Confirming new content can replace workflow.confirmed without replacing the old layout.
  const source = styled.sourceDocument;
  if (layoutBlocked || !source?.markdown || !article.markdown) return '排版待更新';
  try { return contentSignature(source) === contentSignature(article) ? '有排版稿' : '排版待更新'; }
  catch { return '排版待更新'; }
}

function useLocalDraftStatuses(draftKey, local) {
  const [updates, setUpdates] = React.useState(null);
  const { initial, readers } = React.useMemo(() => {
    const initial = new Map(), readers = new Map();
    const [, user, workspace] = (draftKey || '').split(':');
    const scoped = user && workspace && draftKey === newsDraftKey(user, workspace);
    for (const snapshot of local) {
      // The pre-recovery copy opens as a new article, never as the unnumbered original.
      const current = scoped && snapshot.key === articleKey(draftKey, snapshot.id);
      const layout = current && articleKey(wechatAiDraftKey(user, workspace), snapshot.id);
      const state = current && articleKey(workflowKey(user, workspace), snapshot.id);
      const { key, draft } = snapshot;
      const reader = { key, read: () => localDraftStatus(draft, layout, state) };
      initial.set(key, reader.read());
      if (current) { readers.set(layout, reader); readers.set(state, reader); }
    }
    return { initial, readers };
  }, [draftKey, local]);
  React.useEffect(() => {
    if (!readers.size) return undefined;
    // Other tabs autosave the canvas independently. Refresh only those articles.
    const pending = new Set();
    let statuses = initial;
    let timer;
    const changed = event => {
      const reader = readers.get(event.key);
      if (!reader) return;
      pending.add(reader);
      timer ??= setTimeout(() => {
        timer = null;
        let next;
        for (const { key, read } of pending) {
          const label = read();
          if (label === statuses.get(key)) continue;
          next ??= new Map(statuses);
          next.set(key, label);
        }
        pending.clear();
        if (next) { statuses = next; setUpdates({ initial, statuses }); }
      }, 100);
    };
    window.addEventListener('storage', changed);
    return () => { clearTimeout(timer); window.removeEventListener('storage', changed); };
  }, [initial, readers]);
  return updates?.initial === initial ? updates.statuses : initial;
}

const sameBatch = (a, b) => Boolean(a && b) && String(a) === String(b);

function recoveryJobs(jobs) {
  return Object.fromEntries(jobs.map(({ channelKey, jobId, status, error, errorCode, retryable, retryCount, sourceKind, startedAt, finishedAt }) =>
    [channelKey, { jobId, status, error: error || null, errorCode, retryable, retryCount, sourceKind, startedAt, finishedAt }]));
}

function withoutPendingJobs(draft, jobIds) {
  const removed = new Set();
  const pendingResults = Object.fromEntries(Object.entries(draft.pendingResults || {}).filter(([, offer]) => {
    const id = String(offer?.jobId);
    if (!jobIds.has(id)) return true;
    removed.add(id);
    return false;
  }));
  return { ...draft, pendingResults, processedJobIds: (draft.processedJobIds || []).filter(id => !removed.has(String(id))) };
}

function withCheckedPhotos(draft, references, { photos, moved, unavailable, retry }) {
  // Preserve the manuscript and its captions. Remove old gallery projections
  // for the checked IDs, including copies attached to the current channel.
  const checked = new Set(references.map(({ id }) => String(id)));
  const current = new Map(photos.map(photo => [String(photo.id), photo]));
  const channelContent = Object.fromEntries(Object.entries(draft.channelContent || {}).map(([key, content]) => [
    key, Array.isArray(content?.photos) ? { ...content, photos: content.photos.flatMap(photo => {
      const id = String(photo?.id);
      if (!checked.has(id)) return [photo];
      const fresh = current.get(id);
      return fresh ? [{ ...fresh, ...(typeof photo.alt === 'string' && { alt: photo.alt }),
        ...(typeof photo.caption === 'string' && { caption: photo.caption }) }] : [];
    }) } : content,
  ]));
  const notice = draft.photoRecovery || {};
  const previousMoves = notice.moved || [];
  const needsNewSelection = Boolean(notice.batchNeedsNewSelection || moved.length || unavailable.length);
  const blockedBatchId = needsNewSelection || retry.length ? notice.blockedBatchId || draft.batchId : null;
  const photoRecovery = {
    moved: [...new Map([...previousMoves, ...moved].map(photo => [photo.id, photo])).values()],
    unavailable: [...new Set([...(notice.unavailable || []), ...unavailable])],
    retry, batchNeedsNewSelection: needsNewSelection, blockedBatchId,
  };
  const blocked = photoRecovery.blockedBatchId && sameBatch(photoRecovery.blockedBatchId, draft.batchId);
  const next = { ...draft, selectedPhotos: photos, channelContent, photoRecovery };
  return blocked ? withoutPendingJobs(next, new Set(Object.values(draft.pendingResults || {}).map(offer => String(offer?.jobId)))) : next;
}

export default function useWechatDraftRecovery(draftKey, onOpen, onRemove, headers) {
  const scope = React.useMemo(() => ({ draftKey, headers }), [draftKey, headers]);
  const [list, setList] = React.useState(null);
  const items = list?.scope === scope ? list.items : [];
  const [attempt, reload] = React.useReducer(value => value + 1, 0);
  const [busy, setBusy] = React.useState(null);
  const operationRef = React.useRef(null);
  const lifecycleRef = React.useRef(null);
  const listRef = React.useRef(null);
  const previousKey = draftKey && draftKey + ':before-recovery';
  const { snapshots: local, refresh: refreshLocal } = useWechatDraftSnapshots(draftKey, previousKey);
  const manuscripts = React.useMemo(() => local.length ? local.filter(isWechatContentDraft) : EMPTY_MANUSCRIPTS, [local]);
  const localStatuses = useLocalDraftStatuses(draftKey, manuscripts);

  React.useEffect(() => {
    if (!draftKey) return undefined;
    const controller = new AbortController();
    listRef.current = controller;
    setList(previous => ({ scope, items: previous?.scope === scope ? previous.items : [], loading: true, failed: false }));
    listRecoverableWechatDrafts(controller.signal, headers).then(data => {
      if (!controller.signal.aborted) setList({ scope, items: Array.isArray(data.items) ? data.items : [], loading: false, failed: false });
    }).catch(() => {
      if (!controller.signal.aborted) setList(previous => ({ ...previous, scope, loading: false, failed: true }));
    });
    return () => controller.abort();
  }, [scope, draftKey, attempt, headers]);
  React.useLayoutEffect(() => {
    lifecycleRef.current = scope;
    return () => {
      lifecycleRef.current = null;
      listRef.current?.abort();
      operationRef.current?.controller?.abort();
      operationRef.current = null;
    };
  }, [scope]);

  const open = async item => {
    if (lifecycleRef.current !== scope || operationRef.current) return;
    const localStillCurrent = () => {
      if (!item.local || readDraftSnapshot(item.local.key).raw === item.local.raw) return true;
      refreshLocal();
      Toast.info('草稿已更新，请重新打开');
      return false;
    };
    if (!localStillCurrent()) return;
    const localDraft = item.local?.draft;
    const references = localDraft ? recoveryPhotoReferences([
      ...(localDraft.selectedPhotos || []), ...(localDraft.photoRecovery?.retry || []),
    ]) : [];
    if (item.local && !item.batchId && !references.length) {
      if (item.local.key === previousKey) onOpen(localDraft);
      else onOpen(null, item.local.id || '');
      return;
    }
    const token = getToken();
    const controller = new AbortController();
    const operation = { key: item.key, action: 'open', controller, scope };
    operationRef.current = operation;
    setBusy(operation);
    const isCurrent = () => !controller.signal.aborted && operationRef.current === operation && lifecycleRef.current === scope &&
      getToken() === token;
    const openLocal = draft => {
      const { key, raw, id } = item.local;
      if (key === previousKey) return onOpen(draft);
      // Carry the checked version across lazy loading without putting it in the saved JSON.
      return onOpen({ ...draft, [Symbol.for('mamage.wechatRecovery')]: { key, raw } }, id || '');
    };
    const checkLocalPhotos = async draft => {
      if (!references.length) return draft;
      let checked;
      try { checked = { ...await recheckDraftPhotos(references, controller.signal, headers), retry: [] }; }
      catch (error) {
        if (controller.signal.aborted || error.code === 'AUTH_SESSION_CHANGED') throw error;
        checked = { photos: [], moved: [], unavailable: [], retry: references };
      }
      return withCheckedPhotos(draft, references, checked);
    };
    let verified = false;
    try {
      if (item.local && !item.batchId) {
        const draft = await checkLocalPhotos(localDraft);
        if (isCurrent() && localStillCurrent()) openLocal(draft);
        return;
      }
      const batch = await getBatch(item.batchId, { recover: true, signal: controller.signal, headers });
      if (!isCurrent()) return;
      const recovery = batch.recovery;
      if (!sameBatch(batch.batchId, item.batchId) || !recovery || !batch.jobs?.some(job => job.channelKey === WECHAT)) {
        throw Error('未找到可恢复的稿件');
      }
      verified = true;
      const blocked = recovery.sourceStatus === 'unavailable';
      const channelJobs = recoveryJobs(batch.jobs);
      const sourceState = { sourceStatus: recovery.sourceStatus, sourceMessage: recovery.sourceMessage,
        sourceKind: recovery.sourceKind, revalidateNewsSources: false };
      if (item.local) {
        if (!localStillCurrent()) return;
        const affected = new Set(batch.jobs.filter(job => blocked || job.errorCode === 'ACTIVITY_SOURCE_UNAVAILABLE').map(job => String(job.jobId)));
        let draft = withoutPendingJobs(item.local.draft, affected);
        if (blocked && recovery.form?.sourceMaterial === '' && recovery.form.activitySources?.length === 0) {
          draft = redactWechatActivityMaterial(draft);
        }
        const restored = { ...draft, ...sourceState, channelJobs, batchStatus: batch.status || draft.batchStatus,
          selectedPhotos: blocked ? [] : draft.selectedPhotos };
        const checked = !blocked && references.length ? await checkLocalPhotos(restored)
          : blocked && recovery.sourceKind === 'gallery' && references.length ? withCheckedPhotos(restored, references, {
            photos: [], moved: [], unavailable: references.map(photo => photo.id), retry: [],
          }) : restored;
        if (!isCurrent() || !localStillCurrent()) return;
        const opened = openLocal(checked);
        if (opened !== false && blocked) Toast.warning(recovery.sourceMessage || '部分写作材料已不可用，本机手改稿已保留');
        return;
      }
      const photos = blocked ? [] : await loadRecoveryPhotos(recovery.selectedPhotoIds, controller.signal, headers);
      if (!isCurrent()) return;
      const opened = onOpen({
        ...sourceState,
        formValues: recovery.form, channelSettings: recovery.channelSettings,
        selectedPhotos: photos, interviewText: recovery.interviewText,
        advancedPrompt: recovery.writingRequirements, participantChips: recovery.participantChips,
        selectedChannels: batch.jobs.map(job => job.channelKey), activeChannelKey: WECHAT,
        batchId: batch.batchId, batchStatus: batch.status || 'pending', generationStartedAt: new Date(batch.createdAt).getTime() || Date.now(),
        channelJobs,
        savedAt: Date.now(),
      });
      if (opened === false) return;
      if (blocked) Toast.warning(recovery.sourceMessage || '部分写作材料已不可用，请重新选材');
      else if (photos.length < (recovery.selectedPhotoIds?.length || 0)) Toast.info('部分照片暂不可读，稿件文字仍可恢复');
    } catch (error) {
      if (!isCurrent() || error.code === 'AUTH_SESSION_CHANGED') return;
      if (item.local && !verified) {
        if (!localStillCurrent()) return;
        const draft = item.local.draft;
        const affected = new Set(Object.values(draft.pendingResults || {}).map(offer => String(offer?.jobId)));
        const message = '暂时无法核验原批次来源，已打开本机手改稿';
        const fallback = { ...withoutPendingJobs(draft, affected), sourceStatus: 'unverified', sourceMessage: message,
          revalidateNewsSources: true };
        const opened = openLocal(references.length ? withCheckedPhotos(fallback, references, {
          photos: [], moved: [], unavailable: [], retry: references,
        }) : fallback);
        if (opened !== false) Toast.warning(message);
      } else Toast.error('暂时无法恢复稿件，请重试');
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null;
        setBusy(null);
      }
    }
  };

  const discard = item => {
    const lifecycle = lifecycleRef.current;
    if (lifecycle !== scope) return;
    let localRemoval;
    try { if (item.local?.id) localRemoval = onRemove?.(item.local); }
    catch { Toast.error('暂时无法核对本机草稿和备份'); return; }
    const matchesLocal = () => !item.local || (localRemoval
      ? localRemoval.matches() : localStorage.getItem(item.local.key) === item.local.raw);
    const reportChange = () => {
      refreshLocal();
      Toast.info('此稿件或本机备份已在另一个页面更新，未删除本机稿件');
    };
    Modal.confirm({
      title: '删除草稿',
      content: `确定删除「${item.name}」及同一稿件的本机排版和备份？已保存的推文不受影响。`,
      okText: '删除',
      cancelText: '取消',
      onOk: async () => {
        if (lifecycleRef.current !== lifecycle || operationRef.current) return;
        const snapshots = readWechatDraftSnapshots(draftKey, previousKey).filter(isWechatContentDraft);
        const operation = { key: item.key, action: 'delete', scope };
        operationRef.current = operation;
        setBusy(operation);
        try {
          if (!matchesLocal()) { reportChange(); return; }
          if (item.batchId && !snapshots.some(snapshot => snapshot.key !== item.local?.key && sameBatch(snapshot.draft.batchId, item.batchId))) {
            try { await discardRecoverableWechatDraft(item.batchId, headers); }
            catch (error) {
              // A local copy may outlive its batch; it can still be discarded.
              if (!item.local || error.status !== 404 || readErrorBody(error)?.code !== 4041) throw error;
            }
            if (operationRef.current !== operation) return;
            listRef.current?.abort();
            setList(previous => previous?.scope === scope
              ? { ...previous, items: previous.items.filter(row => !sameBatch(row.batchId, item.batchId)) } : previous);
            reload();
          }
          if (item.local && !(localRemoval ? localRemoval.remove() : removeDraftSnapshot(item.local))) {
            reportChange();
            return;
          }
          Toast.success('草稿已删除');
        } catch (_) {
          if (operationRef.current === operation) Toast.error('删除草稿失败，请稍后重试');
        } finally {
          if (operationRef.current === operation) {
            operationRef.current = null;
            setBusy(null);
            refreshLocal();
          }
        }
      },
    });
  };

  const drafts = [];
  if (draftKey) {
    for (const snapshot of manuscripts) {
      const { draft } = snapshot;
      if (!snapshot.id && drafts.some(item => item.local.raw === snapshot.raw)) continue;
      const online = items.find(item => sameBatch(item.batchId, draft.batchId));
      drafts.push({ key: snapshot.key, local: snapshot, batchId: draft.batchId,
        name: String(draft.channelContent?.[WECHAT]?.title || online?.title || draft.formValues?.eventName
          || String(draft.formValues?.sourceMaterial || '').trim().split('\n')[0].slice(0, 80) || '无标题推文').trim() || '无标题推文',
        updatedAt: draft.savedAt || online?.createdAt,
        status: statusLabels[online?.status || draft.batchStatus] || localStatuses.get(snapshot.key) });
    }
    for (const item of items) {
      if (drafts.some(draft => sameBatch(draft.batchId, item.batchId))) continue;
      drafts.push({ key: 'batch:' + item.batchId, batchId: item.batchId,
        name: String(item.title || '').trim() || '无标题推文', updatedAt: item.createdAt, status: statusLabels[item.status] || '草稿' });
    }
  }
  const currentList = list?.scope === scope ? list : null;
  return { drafts, loading: !!draftKey && (!currentList || currentList.loading), failed: !!currentList?.failed,
    reload, busy: busy?.scope === scope ? busy : null, open, discard };
}
