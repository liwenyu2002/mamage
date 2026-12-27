import React from 'react';
import { Toast } from './ui';
import { getUnsupportedReason, getUploadFileLimitError, FRONTEND_MAX_VIDEO_UPLOAD_TEXT, isNeverBrowserPreviewable, isVideoFile, resetPhotoUploadIntent, photoUploadScope, uploadPhotoFiles } from './services/photoService';
import { getUploadFileKey, getUploadFileMetadataKey } from './utils/uploadProgress';
import { isDuplicateStagedFile } from './utils/stagedFileDedup';

// Extension filters can route a mobile picker away from the photo library.
export { DESKTOP_MEDIA_ACCEPT } from './services/photoService';
export const MOBILE_MEDIA_ACCEPT = 'image/*,video/*';

export function acceptedUploadFiles(files) {
  const accepted = [];
  let oversized = 0, unsupported = 0;
  for (const file of files || []) {
    if (getUnsupportedReason(file)) unsupported++;
    else if (getUploadFileLimitError(file)) oversized++;
    else accepted.push(file);
  }
  if (oversized) Toast.warning(`已跳过 ${oversized} 个超过 ${FRONTEND_MAX_VIDEO_UPLOAD_TEXT} 的视频`);
  if (unsupported) Toast.warning(`已跳过 ${unsupported} 个不支持的文件`);
  return accepted;
}

export function groupStagedFiles(rows, groups, fallback) {
  const bySection = new Map(groups.map(group => [group.sectionId, group]));
  for (const row of rows) {
    (bySection.get(row.sectionId) || fallback).items.push(row);
  }
  return !groups.length || fallback.items.length ? [...groups, fallback] : groups;
}

export function stagedFilesBySection(rows, useSections) {
  const groups = new Map();
  for (const {file, sectionId, recovery} of rows) {
    const key = useSections || recovery ? sectionId : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return groups;
}

export async function uploadFileGroups(groups, { projectId, onProgress, recoveryScope, recoveryRecords, uploadScope = photoUploadScope() }) {
  const results = [];
  const batchRoute = { scope: uploadScope };
  for (const [sectionId, files] of groups) {
    const batch = await uploadPhotoFiles(files, {projectId, timelineSectionId:sectionId || undefined, onProgress, batchRoute, recoveryScope, recoveryRecords});
    results.push(...batch);
  }
  return results;
}

export default function useUploadStaging() {
  const [rows, setRows] = React.useState([]);
  const current = React.useRef(rows);
  const generation = React.useRef(0);
  const actions = React.useMemo(() => {
    function publish(next) {
      current.current = next;
      setRows(next);
    }
    async function add(files, sectionId, newSelection = true, recovery) {
      const started = generation.current;
      const isCurrent = () => started === generation.current;
      while (isCurrent()) {
        const previous = current.current;
        if (recovery && previous.some(row => row.recovery?.id === recovery.id)) return 0;
        const byMetadata = new Map();
        const remember = file => {
          const key = getUploadFileMetadataKey(file);
          const matches = byMetadata.get(key) || [];
          matches.push(file);
          byMetadata.set(key, matches);
        };
        previous.forEach(row => remember(row.file));
        const accepted = [];
        for (const file of files) {
          const matches = byMetadata.get(getUploadFileMetadataKey(file)) || [];
          const duplicate = newSelection && matches.length
            ? await isDuplicateStagedFile(file, matches, isCurrent)
            : matches.includes(file);
          if (!isCurrent()) return 0;
          if (!duplicate) {
            remember(file);
            accepted.push(file);
          }
        }
        if (current.current !== previous) continue;
        const fresh = accepted.map(file => {
          // Returning a failed direct drop to staging keeps its ordinary upload intent.
          if (newSelection) resetPhotoUploadIntent(file);
          const previewable = !isVideoFile(file) && !isNeverBrowserPreviewable(file);
          return { key: getUploadFileKey(file), file, previewable, sectionId: String(sectionId || ''),
            ...(recovery && { recovery, needsReceipt: true }) };
        });
        const skipped = files.length - fresh.length;
        if (newSelection && skipped) Toast.warning(`已跳过 ${skipped} 个重复文件`);
        if (fresh.length) publish([...previous, ...fresh]);
        return fresh.length;
      }
      return 0;
    }
    function remove(keys) {
      const selected = new Set(Array.isArray(keys) ? keys : [keys]);
      const keep = current.current.filter(row => {
        if (!selected.has(row.key) || row.needsReceipt) return true;
        resetPhotoUploadIntent(row.file);
        return false;
      });
      if (keep.length !== current.current.length) publish(keep);
    }
    function assign(key, sectionId) {
      const nextSectionId = String(sectionId || '');
      publish(current.current.map(row => {
        if (row.key !== key || row.sectionId === nextSectionId) return row;
        if (row.needsReceipt) {
          Toast.warning('请先核对原上传，再调整环节');
          return row;
        }
        resetPhotoUploadIntent(row.file);
        return {...row, sectionId:nextSectionId};
      }));
    }
    function unassignSection(sectionId) {
      if (current.current.some(row => row.sectionId === String(sectionId))) {
        publish(current.current.map(row => {
          if (row.sectionId !== String(sectionId) || row.needsReceipt) return row;
          resetPhotoUploadIntent(row.file);
          return {...row, sectionId:''};
        }));
      }
    }
    function applyResults(results) {
      const outcomes = new Map(results.map(result => [result.file, result]));
      const next = [];
      for (const row of current.current) {
        const result = outcomes.get(row.file);
        if (result?.status === 'fulfilled' || result?.error?.uploadRecoveryMismatch) continue;
        if (result?.error?.uploadCompletionUnknown) {
          const needsReceipt = Boolean(result.error.uploadReceiptPending);
          const id = result.error.photoUploadRequestId;
          // ProjectDetail treats a recovery row as assigned even if its original destination was unclassified.
          const recovery = row.recovery || (needsReceipt && !row.sectionId && id ? { id, samePage: true } : undefined);
          next.push({...row, previewable:false, recovery, needsReceipt, needsReview: !needsReceipt});
        } else if (result?.error?.uploadReceiptRejected && row.needsReceipt) {
          next.push({ ...row, needsReceipt: false, recovery: undefined });
        } else next.push(row);
      }
      publish(next);
      return next.length;
    }
    function clear() {
      generation.current++;
      if (!current.current.length) return;
      current.current.forEach(row => resetPhotoUploadIntent(row.file));
      publish([]);
    }
    return { add, remove, assign, unassignSection, applyResults, clear };
  }, []);
  React.useEffect(() => () => {
    generation.current++;
    current.current.forEach(row => resetPhotoUploadIntent(row.file));
    current.current = [];
  }, []);
  const hasPendingReceipt = rows.some(row => row.needsReceipt);
  React.useEffect(() => {
    if (!hasPendingReceipt) return undefined;
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasPendingReceipt]);
  const pending = React.useMemo(() => rows.filter(row => !row.needsReview), [rows]);
  const review = React.useMemo(() => rows.filter(row => row.needsReview), [rows]);
  const files = React.useMemo(() => pending.map(row => row.file), [pending]);
  return { rows:pending, files, review, ...actions };
}
