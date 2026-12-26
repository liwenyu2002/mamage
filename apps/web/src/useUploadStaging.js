import React from 'react';
import { Toast } from './ui';
import { getUnsupportedReason, getUploadFileLimitError, FRONTEND_MAX_VIDEO_UPLOAD_TEXT, isNeverBrowserPreviewable, isVideoFile, resetPhotoUploadIntent, uploadPhotoFiles } from './services/photoService';
import { getUploadFileKey } from './utils/uploadProgress';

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
  for (const {file, sectionId} of rows) {
    const key = useSections ? sectionId : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return groups;
}

export async function uploadFileGroups(groups, { projectId, onProgress }) {
  const results = [];
  const batchRoute = {};
  for (const [sectionId, files] of groups) {
    const batch = await uploadPhotoFiles(files, {projectId, timelineSectionId:sectionId || undefined, onProgress, batchRoute});
    results.push(...batch);
  }
  return results;
}

function release(row) {
  if (row.preview) URL.revokeObjectURL(row.preview);
}

function discard(row) {
  resetPhotoUploadIntent(row.file);
  release(row);
}

export default function useUploadStaging() {
  const [rows, setRows] = React.useState([]);
  const current = React.useRef(rows);
  const actions = React.useMemo(() => {
    function publish(next) {
      current.current = next;
      setRows(next);
    }
    function add(files, sectionId, newSelection = true) {
      const seen = new Set(current.current.map(row => row.key));
      const fresh = [];
      for (const file of files) {
        const key = getUploadFileKey(file);
        if (seen.has(key)) continue;
        seen.add(key);
        // Returning a failed direct drop to staging keeps its ordinary upload intent.
        if (newSelection) resetPhotoUploadIntent(file);
        let preview = '';
        if (!isVideoFile(file) && !isNeverBrowserPreviewable(file)) {
          try { preview = URL.createObjectURL(file); } catch { /* The file can still be uploaded without a preview. */ }
        }
        fresh.push({ key, file, preview, sectionId: String(sectionId || '') });
      }
      const skipped = files.length - fresh.length;
      if (newSelection && skipped) Toast.warning(`已跳过 ${skipped} 个重复文件`);
      if (fresh.length) publish([...current.current, ...fresh]);
    }
    function remove(keys) {
      const selected = new Set(Array.isArray(keys) ? keys : [keys]);
      const keep = current.current.filter(row => {
        if (!selected.has(row.key)) return true;
        discard(row);
        return false;
      });
      if (keep.length !== current.current.length) publish(keep);
    }
    function assign(key, sectionId) {
      const nextSectionId = String(sectionId || '');
      publish(current.current.map(row => {
        if (row.key !== key || row.sectionId === nextSectionId) return row;
        resetPhotoUploadIntent(row.file);
        return {...row, sectionId:nextSectionId};
      }));
    }
    function unassignSection(sectionId) {
      if (current.current.some(row => row.sectionId === String(sectionId))) {
        publish(current.current.map(row => {
          if (row.sectionId !== String(sectionId)) return row;
          resetPhotoUploadIntent(row.file);
          return {...row, sectionId:''};
        }));
      }
    }
    function previewFailed(url) {
      const row = current.current.find(item => item.preview === url);
      if (!url || !row) return;
      release(row);
      publish(current.current.map(item => item === row ? {...item, preview:''} : item));
    }
    function applyResults(results) {
      const completed = new Set();
      const review = new Set();
      for (const {file, status, error} of results) {
        if (status === 'fulfilled') completed.add(getUploadFileKey(file));
        else if (error?.uploadCompletionUnknown) review.add(getUploadFileKey(file));
      }
      const next = [];
      for (const row of current.current) {
        if (completed.has(row.key)) release(row);
        else if (review.has(row.key)) {
          release(row);
          next.push({...row, preview:'', needsReview:true});
        } else next.push(row);
      }
      publish(next);
      return next.length;
    }
    function clear() {
      if (!current.current.length) return;
      current.current.forEach(discard);
      publish([]);
    }
    return { add, remove, assign, unassignSection, previewFailed, applyResults, clear };
  }, []);
  React.useEffect(() => () => { current.current.forEach(discard); current.current = []; }, []);
  const pending = React.useMemo(() => rows.filter(row => !row.needsReview), [rows]);
  const review = React.useMemo(() => rows.filter(row => row.needsReview), [rows]);
  const files = React.useMemo(() => pending.map(row => row.file), [pending]);
  return { rows:pending, files, review, ...actions };
}
