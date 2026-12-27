import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getProjectGallery, PROJECT_GALLERY_TIMEOUT_MS } from './services/projectService';
import { rawAccountRequest } from './services/accountService';
import { getToken, tabWorkspaceHeaders } from './services/sessionToken';
import { resolveAssetUrl } from './services/request';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { getPhotoRecordId, getMediaKind as getMediaTypeFromItem } from './utils/photoMedia';
import { isAlbumReviewImage } from './utils/albumRecommendationReview';
import { Toast } from './ui';
import usePhotoSearchResults from './usePhotoSearchResults';

const PHOTOGRAPHER_LOOKUP_DELAY_MS = 200;
const EMPTY_ROWS = { metas: [], images: [] };

function rowsFromMetas(metas, previous = EMPTY_ROWS) {
  if (metas === previous.metas) return previous;
  const images = metas.map(meta => meta.thumbSrc);
  return { metas, images: images.length === previous.images.length &&
    images.every((src, index) => src === previous.images[index]) ? previous.images : images };
}

function updateRows(current, update) {
  let metas, images;
  for (const [index, meta] of current.metas.entries()) {
    const revised = update(meta);
    if (revised !== meta) {
      metas ??= current.metas.slice(0, index);
      if (!revised || revised.thumbSrc !== meta.thumbSrc) images ??= current.images.slice(0, index);
    }
    if (metas && revised) metas.push(revised);
    if (images && revised) images.push(revised.thumbSrc);
  }
  return metas ? { metas, images: images ?? current.images } : current;
}

function waitForGalleryVisibility(signal) {
  if (signal.aborted || typeof document === 'undefined' || document.visibilityState !== 'hidden') return;
  return new Promise(resolve => {
    const done = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') done();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    signal.addEventListener('abort', done, { once: true });
  });
}

function deferPhotographerLookup(signal) {
  if (signal.aborted || typeof window === 'undefined') return;
  return new Promise(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, PHOTOGRAPHER_LOOKUP_DELAY_MS);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function isVideoMeta(meta) {
  return getMediaTypeFromItem(meta) === 'video';
}

export function getVideoUploadState(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const raw = String(meta.uploadState || meta.upload_state || meta.processingStatus || meta.processing_status || '').toLowerCase();
  if (raw === 'failed' || raw === 'error') return 'failed';
  if (raw === 'video-processing' || raw === 'transcoding' || raw === 'processing' || raw === 'queued') return 'processing';
  // 无显式状态时不能把"视频且无 playback"判为 processing——
  // 存量视频没有 playback_url 时应回退播放原始文件，否则永久卡在"转码中"。
  return '';
}

export function getPhotoThumbCandidate(item) {
  if (!item) return '';
  if (typeof item === 'string') return item;
  if (getMediaTypeFromItem(item) === 'video') return item.thumbSrc || item.thumbUrl || item.posterUrl || item.poster || item.thumbnail || item.url || item.originalSrc || item.originalUrl || item.fullUrl || item.src || item.fileUrl || '';
  return item.thumbSrc || item.thumbUrl || item.thumbnail || item.thumb || item.url || item.imageUrl || item.src || item.fileUrl || item.originalSrc || item.originalUrl || item.original || item.fullUrl || item.full || item.large || '';
}

export function getPhotoOriginalCandidate(item) {
  if (!item) return '';
  if (typeof item === 'string') return item;
  return item.originalSrc || item.originalUrl || item.original || item.fullUrl || item.full || item.large || item.url || item.imageUrl || item.src || item.fileUrl || item.thumbSrc || item.thumbUrl || item.thumbnail || item.thumb || '';
}

export function getVideoPlaybackCandidate(item) {
  if (!item || typeof item !== 'object') return '';
  return item.playbackSrc || item.playbackUrl || item.playback_url || item.playback || item.webPlaybackUrl || item.web_playback_url || '';
}

export function normalizeProjectImageMeta(item) {
  const meta = typeof item === 'string' ? { url: item } : item;
  return {
    ...meta,
    mediaType: getMediaTypeFromItem(meta),
    albumReviewImage: isAlbumReviewImage(meta),
    thumbSrc: meta?.thumbSrc || resolveAssetUrl(getPhotoThumbCandidate(meta)),
    originalSrc: meta?.originalSrc || resolveAssetUrl(getPhotoOriginalCandidate(meta)),
    playbackSrc: meta?.playbackSrc || resolveAssetUrl(getVideoPlaybackCandidate(meta)) || undefined
  };
}

export function albumPhotographerName(photo) {
  return [photo?.photographerName, photo?.photographer_name, photo?.photographer]
    .find(value => typeof value === 'string' && value.trim())?.trim();
}

// Owns one mounted album scope. Search can replace the visible rows while the
// authorized album snapshot is still loading or being refreshed.
export default function useProjectDetailGallery({
  projectId, galleryUnitId, readOnly, reviewingTransfer, searchKeywordTrimmed, galleryOpening,
  rememberAlbumPhotos, beforePublish, beforeReadSettles, prioritizeFirstThumbnails,
}) {
  const [galleryPhase, setGalleryPhase] = useState('loading');
  const galleryPhaseRef = useRef('loading');
  const setGalleryStatus = useCallback(phase => {
    galleryPhaseRef.current = phase;
    setGalleryPhase(phase);
  }, []);
  const gallerySettled = galleryPhase === 'ready';
  const albumReady = gallerySettled || galleryPhase === 'refreshing';
  const accessLost = galleryPhase === 'denied';
  const isAlbumReady = useCallback(() => ['ready', 'refreshing'].includes(galleryPhaseRef.current), []);
  const albumSearchOptions = useMemo(() => !accessLost && searchKeywordTrimmed && projectId
    ? { q: searchKeywordTrimmed, projectId, pageSize: 200, demo: readOnly,
      headers: readOnly ? undefined : workspaceHeaders(galleryUnitId) } : null,
    [accessLost, searchKeywordTrimmed, projectId, readOnly, galleryUnitId]);
  const albumSearch = usePhotoSearchResults(albumSearchOptions);
  // A completed upload or edit refreshes whichever query is on screen at that moment.
  const activeAlbumSearch = useRef(null);
  useLayoutEffect(() => {
    activeAlbumSearch.current = albumSearchOptions ? albumSearch.refresh : null;
    return () => { activeAlbumSearch.current = null; };
  }, [albumSearchOptions, albumSearch.refresh]);
  const [project, setProject] = useState(null);
  const [rows, setRows] = useState(EMPTY_ROWS);
  const displayedRows = useRef(EMPTY_ROWS);
  const { metas: photoMetas, images } = rows;
  const [galleryError, setGalleryError] = useState(null);
  const [galleryChangesSaved, setGalleryChangesSaved] = useState(false);
  const canBrowse = Boolean(project && !accessLost);
  const loading = !canBrowse && galleryPhase === 'loading';
  const error = canBrowse ? null : galleryError;
  const gallerySnapshot = useRef(null);
  const galleryRequest = useRef(null);
  const pendingReadEdits = useRef(null);
  const galleryMounted = useRef(false);
  const displayingSearch = useRef(false);
  const isGalleryDenied = useCallback(() => galleryPhaseRef.current === 'denied', []);
  const hasAlbumSearch = useCallback(() => Boolean(activeAlbumSearch.current), []);
  const refreshAlbumSearch = useCallback(options => activeAlbumSearch.current?.(options), []);

  // helper: construct aligned images (src strings) and metas (original objects) from project detail
  const buildImagesAndMetas = useCallback((detail) => {
    if (!detail) return { images: [], metas: [] };
    const items = [detail.images, detail.photos, detail.gallery].find(rows => Array.isArray(rows) && rows.length) || [];
    const photoIds = Array.isArray(detail.photo_ids) ? detail.photo_ids : Array.isArray(detail.photoIds) ? detail.photoIds : null;
    const records = new Map();
    if (items !== detail.photos && Array.isArray(detail.photos)) {
      for (const photo of detail.photos) {
        const id = getPhotoRecordId(photo);
        if (id) records.set(id, photo);
      }
    }
    const metas = [];
    items.forEach((item, index) => {
      if (!item) return;
      const id = getPhotoRecordId(item) || photoIds?.[index];
      const record = records.get(String(id));
      const source = record ? { ...(typeof item === 'string' ? { url: item } : item), ...record } : item;
      const meta = normalizeProjectImageMeta(source);
      if (!meta.thumbSrc) return;
      meta.id = meta.id || id;
      metas.push(meta);
    });
    return rowsFromMetas(metas);
  }, []);

  const commitRows = useCallback(next => {
    if (next === displayedRows.current) return;
    displayedRows.current = next;
    setRows(next);
  }, []);

  const publishGallery = useCallback((built, { preserveScroll = false } = {}) => {
    beforePublish(built.metas, displayedRows.current.metas, preserveScroll);
    commitRows(built);
  }, [beforePublish, commitRows]);

  const editGalleryRows = useCallback(edit => {
    if (isGalleryDenied()) return;
    const current = displayedRows.current;
    const next = rowsFromMetas(edit(current.metas), current);
    if (!displayingSearch.current && gallerySnapshot.current) gallerySnapshot.current = next;
    commitRows(next);
  }, [commitRows, isGalleryDenied]);

  const reconcileViews = useCallback(update => {
    const current = displayedRows.current;
    const next = updateRows(current, update);
    if (gallerySnapshot.current) {
      const snapshot = gallerySnapshot.current;
      gallerySnapshot.current = snapshot === current ? next : updateRows(snapshot, update);
    }
    commitRows(next);
  }, [commitRows]);

  // An in-flight read can replace metadata, but only its authorized rows can be
  // reconciled. Index pending edits by ID to replay them in one pass over the album.
  const reconcileGalleryRows = useCallback((ids, update) => {
    if (isGalleryDenied()) return;
    const targets = new Set(Array.from(ids, String));
    const pending = pendingReadEdits.current;
    if (pending) {
      for (const id of targets) {
        if (!pending.has(id)) pending.set(id, []);
        pending.get(id).push(update);
      }
    }
    reconcileViews(meta => targets.has(getPhotoRecordId(meta)) ? update(meta) : meta);
  }, [isGalleryDenied, reconcileViews]);

  const appendImportedPhotos = useCallback(photos => {
    if (isGalleryDenied() || hasAlbumSearch() || !photos?.length) return;
    const current = displayedRows.current.metas;
    const ids = new Set(current.map(getPhotoRecordId));
    const fresh = photos.filter(photo => {
      const id = getPhotoRecordId(photo);
      if (!id || ids.has(id)) return false;
      ids.add(id);
      return true;
    });
    if (!fresh.length) return;
    const imported = buildImagesAndMetas({ images: fresh }).metas;
    rememberAlbumPhotos(imported);
    editGalleryRows(rows => [...rows, ...imported]);
    setProject(previous => previous ? { ...previous, photos: [...(previous.photos || []), ...fresh],
      photoCount: current.length + imported.length } : previous);
  }, [buildImagesAndMetas, editGalleryRows, hasAlbumSearch, isGalleryDenied, rememberAlbumPhotos]);

  const mergeUploadReceipts = useCallback((photos, insertedIds) => {
    // An authoritative read in flight will be followed by the batch's final
    // reconciliation. Avoid briefly publishing inserts that read could replace.
    const snapshot = gallerySnapshot.current;
    if (galleryPhaseRef.current !== 'ready' || !snapshot) return;
    const existingIds = new Set(snapshot.metas.map(getPhotoRecordId));
    const fresh = buildImagesAndMetas({ photos }).metas.filter(meta => !existingIds.has(getPhotoRecordId(meta)));
    if (!fresh.length) return;

    const existing = [], uploaded = [];
    for (const meta of snapshot.metas) {
      (insertedIds.has(getPhotoRecordId(meta)) ? uploaded : existing).push(meta);
    }
    for (const meta of fresh) insertedIds.add(getPhotoRecordId(meta));
    // Receipts can arrive out of order. Leave preexisting photos in their
    // gallery order and keep the new suffix in insert order until reconciliation.
    const appended = [...uploaded, ...fresh].sort((a, b) => Number(a.id) - Number(b.id));
    const next = rowsFromMetas([...existing, ...appended], snapshot);
    rememberAlbumPhotos(fresh);
    gallerySnapshot.current = next;
    if (!hasAlbumSearch() && !displayingSearch.current) {
      if (snapshot.metas.some((meta, index) => meta !== next.metas[index])) {
        publishGallery(next, { preserveScroll:true });
      } else {
        commitRows(next);
      }
    }
    setProject(previous => {
      if (!previous) return previous;
      const count = previous.photoCount ?? previous.count ?? snapshot.metas.filter(meta => !meta.uploadPlaceholder).length;
      return { ...previous, photoCount:Number(count) + fresh.length };
    });
  }, [buildImagesAndMetas, commitRows, hasAlbumSearch, publishGallery, rememberAlbumPhotos]);

  const fillPhotographerNames = useCallback(async (metas, signal) => {
    const token = getToken();
    const unit = tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
    const currentScope = () => !signal.aborted && getToken() === token &&
      tabWorkspaceHeaders(token)?.['x-mamage-unit-id'] === unit;
    // Publish the album before optional directory work competes with its thumbnails.
    await waitForGalleryVisibility(signal);
    if (!currentScope()) return;
    await deferPhotographerLookup(signal);
    await waitForGalleryVisibility(signal);
    if (!currentScope()) return;
    const ownerId = meta => String(meta.photographerId || meta.photographer_id || meta.userId || meta.ownerId || '');
    const missing = [...new Set(metas.filter(meta => !albumPhotographerName(meta)).map(ownerId).filter(Boolean))];
    const names = new Map();
    for (let start = 0; start < missing.length; start += 4) {
      await waitForGalleryVisibility(signal);
      if (!currentScope()) return;
      await Promise.all(missing.slice(start, start + 4).map(async id => {
        try {
          const result = await rawAccountRequest(`/api/users/${encodeURIComponent(id)}`, { signal });
          const user = result.ok && result.data;
          const name = user && (user.name || user.username || user.displayName || user.display_name || user.realName);
          if (name) names.set(id, name);
        } catch { /* The photo remains usable without the directory entry. */ }
      }));
    }
    if (!currentScope() || !names.size) return;
    reconcileViews(meta => {
      const name = names.get(ownerId(meta));
      return !name || albumPhotographerName(meta) ? meta : { ...meta, photographerName: name };
    });
  }, [reconcileViews]);

  const revokeGallery = useCallback(message => {
    galleryRequest.current?.abort();
    gallerySnapshot.current = null;
    pendingReadEdits.current = null;
    displayingSearch.current = false;
    setGalleryStatus('denied');
    setGalleryError(message);
    setGalleryChangesSaved(false);
    setProject(null);
    publishGallery(EMPTY_ROWS);
  }, [setGalleryStatus, publishGallery]);

  const reloadGalleryFromServer = useCallback(async ({ retry = false } = {}) => {
    if (!galleryMounted.current || galleryPhaseRef.current === 'denied') return;
    galleryRequest.current?.abort();
    const controller = new AbortController();
    galleryRequest.current = controller;
    const edits = new Map();
    pendingReadEdits.current = edits;
    const { signal } = controller;
    const current = () => galleryMounted.current && galleryRequest.current === controller && !signal.aborted;
    // A refresh can keep using an already complete snapshot until the new read fails or supersedes it.
    setGalleryStatus(isAlbumReady() ? 'refreshing' : gallerySnapshot.current ? 'partial' : 'loading');
    if (!retry) setGalleryError(null);
    const headers = readOnly ? undefined : workspaceHeaders(galleryUnitId);
    const accept = (detail, complete) => {
      if (detail?.id != null && String(detail.id) !== String(projectId)) {
        throw new Error('相册返回的数据与当前相册不一致，请重试');
      }
      const previous = gallerySnapshot.current;
      const built = buildImagesAndMetas(Array.isArray(detail?.photos) && detail?.photoPage
        ? { photos: detail.photos } : detail);
      const normalized = !built.metas.length && !Array.isArray(detail?.photos) && Array.isArray(detail?.previewImages)
        ? buildImagesAndMetas({ images: detail.previewImages }) : built;
      let metas = normalized.metas;
      if (complete && previous) {
        let byId;
        let reconciled;
        for (const [index, meta] of metas.entries()) {
          if (!isVideoMeta(meta) || getVideoPlaybackCandidate(meta)
            || meta.processingStatus !== undefined || meta.processing_status !== undefined) continue;
          byId ??= new Map(previous.metas.map(row => [getPhotoRecordId(row), row]));
          const old = byId.get(getPhotoRecordId(meta));
          if (!getVideoUploadState(old)) continue;
          reconciled ??= metas.slice();
          reconciled[index] = { ...meta, processingStatus: old.processingStatus || old.processing_status || null,
            uploadState: old.uploadState || old.upload_state || null };
        }
        if (reconciled) metas = reconciled;
      }
      const reconciled = metas === normalized.metas ? normalized : { ...normalized, metas };
      const next = !edits.size ? reconciled : updateRows(reconciled, meta => {
        for (const edit of edits.get(getPhotoRecordId(meta)) || []) {
          meta = edit(meta);
          if (!meta) break;
        }
        return meta;
      });
      rememberAlbumPhotos(next.metas);
      gallerySnapshot.current = next;
      setProject({ ...detail, id: detail?.id ?? projectId });
      if (!activeAlbumSearch.current) publishGallery(next, { preserveScroll: Boolean(previous) });
      setGalleryStatus(complete ? 'ready' : 'partial');
      return next;
    };
    let giveFirstPageHeadStart = false;
    try {
      const detail = await getProjectGallery(projectId, {
        demo: readOnly, includeFaces: false, timeoutMs: PROJECT_GALLERY_TIMEOUT_MS, signal, headers,
        opening: !retry && !reviewingTransfer && !gallerySnapshot.current ? galleryOpening?.current : undefined,
        cache: reviewingTransfer ? 'no-store' : undefined,
        beforeContinuation: async continuationSignal => {
          await waitForGalleryVisibility(continuationSignal);
          if (giveFirstPageHeadStart && !continuationSignal.aborted) {
            giveFirstPageHeadStart = false;
            await prioritizeFirstThumbnails?.(continuationSignal);
            await waitForGalleryVisibility(continuationSignal);
          }
        },
        onFirstPage: first => {
          if (current() && !gallerySnapshot.current) {
            accept(first, false);
            giveFirstPageHeadStart = !activeAlbumSearch.current;
          }
        },
      });
      if (!current()) return;
      if (retry) beforeReadSettles('retried');
      setGalleryError(null);
      setGalleryChangesSaved(false);
      const firstPublication = !gallerySnapshot.current && !activeAlbumSearch.current;
      const next = accept(detail, true);
      if (firstPublication) void Promise.resolve(waitForGalleryVisibility(signal)).then(() => {
        if (current()) return prioritizeFirstThumbnails?.(signal);
      });
      void fillPhotographerNames(next.metas, signal);
    } catch (cause) {
      if (!current()) return;
      const scopeChanged = cause?.name === 'AbortError' || cause?.code === 'AUTH_SESSION_CHANGED';
      if ([401, 403, 404].includes(Number(cause?.status)) || scopeChanged) {
        revokeGallery(scopeChanged ? '账号或工作空间已切换，请重新打开相册。' :
          reviewingTransfer ? '目标相册已删除或你已无权查看。' :
          cause?.status === 401 ? '登录已过期，请重新登录。' : '相册已移除或你已无权查看。');
      } else {
        beforeReadSettles('failed');
        setGalleryError(cause?.message || '获取相册失败');
        setGalleryStatus('failed');
      }
      throw cause;
    } finally {
      if (pendingReadEdits.current === edits) pendingReadEdits.current = null;
    }
  }, [projectId, readOnly, galleryUnitId, reviewingTransfer, galleryOpening, buildImagesAndMetas,
    publishGallery, setGalleryStatus, fillPhotographerNames, revokeGallery, isAlbumReady, beforeReadSettles, prioritizeFirstThumbnails, rememberAlbumPhotos]);

  useLayoutEffect(() => {
    galleryMounted.current = true;
    return () => {
      galleryMounted.current = false;
      galleryRequest.current?.abort();
    };
  }, []);
  useEffect(() => {
    void reloadGalleryFromServer().catch(() => {});
  }, [reloadGalleryFromServer]);

  const refreshAfterAlbumEdit = useCallback(async ({ quiet = false } = {}) => {
    refreshAlbumSearch();
    try {
      await reloadGalleryFromServer();
      return true;
    } catch {
      if (galleryPhaseRef.current === 'failed') {
        if (quiet) setGalleryChangesSaved(true);
        else Toast.warning('修改已保存，相册信息暂未刷新');
      }
      return false;
    }
  }, [refreshAlbumSearch, reloadGalleryFromServer]);

  const retryGallery = useCallback(() => {
    if (galleryPhaseRef.current === 'failed') void reloadGalleryFromServer({ retry: true }).catch(() => {});
  }, [reloadGalleryFromServer]);

  useLayoutEffect(() => {
    if (galleryPhaseRef.current === 'denied' || !canBrowse) return;
    if (albumSearchOptions) {
      displayingSearch.current = true;
      const results = buildImagesAndMetas({ photos: albumSearch.list });
      rememberAlbumPhotos(results.metas);
      publishGallery(results);
    } else if (displayingSearch.current) {
      displayingSearch.current = false;
      if (gallerySnapshot.current) publishGallery(gallerySnapshot.current);
    }
  }, [albumSearchOptions, albumSearch.list, buildImagesAndMetas, canBrowse, publishGallery, rememberAlbumPhotos]);

  useEffect(() => {
    if (albumSearch.error?.scopeChanged) revokeGallery(albumSearch.error.message);
  }, [albumSearch.error, revokeGallery]);

  return {
    project, setProject, images, photoMetas,
    galleryPhase, gallerySettled, albumReady, accessLost, canBrowse, loading, error,
    galleryError, galleryChangesSaved, isAlbumReady, isGalleryDenied, retryGallery,
    reloadGalleryFromServer, refreshAfterAlbumEdit, editGalleryRows, reconcileGalleryRows, appendImportedPhotos, mergeUploadReceipts,
    albumSearchOptions, albumSearch, hasAlbumSearch, refreshAlbumSearch,
    importCursorRows: albumSearchOptions || displayingSearch.current ? gallerySnapshot.current?.metas : photoMetas,
  };
}
