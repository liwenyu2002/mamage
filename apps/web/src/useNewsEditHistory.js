import React from 'react';
import { Toast } from './ui';
import { readableStationPhotos } from './services/newsStationPhotos';
import { getPhotoId } from './utils/photoMedia';
import { restoreManuscriptCaptions } from './utils/manuscriptHandoff';
import { stepNewsEdit } from './utils/newsWriterState';
import { historyMarkdownPlacements, rebindHistoryMarkdown } from './utils/newsHistoryPhotos';
import { newsPhotoUrls } from './utils/newsPhotoSelection';
import { isSocialChannel } from './utils/mediaPlatforms';

function currentPhotos(photos) {
  const records = new Map();
  for (const photo of photos) {
    const id = getPhotoId(photo);
    if (id && newsPhotoUrls([photo]).has(String(id))) records.set(id, photo);
  }
  return records;
}

function replacePhotos(list, checked, ids) {
  const available = list.flatMap(photo => {
    const id = getPhotoId(photo);
    if (!ids.has(id)) return [photo];
    const current = checked.get(id);
    return current ? [current] : [];
  });
  return restoreManuscriptCaptions(available, list);
}

function deliveryOrder(version) {
  const order = version.extra?.deliveryPhotoIds;
  if (Array.isArray(order)) return order;
  return Array.isArray(version.photos) ? version.photos.map(getPhotoId) : [];
}

// A restored draft can contain valid-looking URLs for a revoked cover.
// Recheck a changed publication order, but keep text-only undo synchronous.
export default function useNewsEditHistory({ channel, content, selectedPhotos, workspaceId,
  disabled, updateChannelContent, setEditSelection }) {
  const pending = React.useRef(null);
  const verified = React.useRef(null);
  const [checking, setChecking] = React.useState(false);
  React.useLayoutEffect(() => {
    if (verified.current?.workspaceId !== workspaceId || verified.current?.channel !== channel) verified.current = null;
    setChecking(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [channel, content, selectedPhotos, workspaceId, disabled]);

  const step = async direction => {
    const entry = (direction === 'undo' ? content.history : content.redoHistory)?.[0];
    if (disabled || !entry || pending.current) return;
    const output = Array.isArray(entry.photos) ? entry.photos : [];
    const source = Array.isArray(entry.restorePhotos) ? entry.restorePhotos : null;
    const live = currentPhotos(Array.isArray(content.photos) ? content.photos : []);
    const article = !isSocialChannel(channel);
    const reordered = !article && output.length && deliveryOrder(entry).join(',') !== deliveryOrder(content).join(',');
    const confirmed = verified.current?.photos;
    const checkOutput = output.some(photo => {
      const id = getPhotoId(photo);
      const record = live.get(id);
      if (!record || !reordered) return !record;
      // A manual move normalizes the live photos but keeps the original objects
      // in the undo entry. Never infer verification from a saved URL alone.
      const checked = confirmed?.get(id);
      return checked !== record && (checked !== photo || photo.url !== record.url);
    });
    const candidates = [...(checkOutput ? output : []), ...(source || [])];
    let next = stepNewsEdit(content, direction, Date.now(), selectedPhotos);
    let selection = source;
    if (output.length && !checkOutput) {
      const records = reordered ? confirmed : live;
      next = { ...next, photos: replacePhotos(output, records, records) };
    }
    const previous = [...output, ...(source || [])];
    const placements = article ? historyMarkdownPlacements(entry.markdownText, previous) : [];
    if (placements.length) {
      const current = currentPhotos(selectedPhotos);
      const recorded = new Set(previous.map(getPhotoId));
      const photos = [...(next.photos || [])];
      for (const id of new Set(placements.map(photo => photo.id))) {
        if (recorded.has(id)) continue;
        // Only a live record or a verified response may enter the restored draft.
        const record = current.get(id) || live.get(id) || { id };
        if (!current.has(id) && !live.has(id)) candidates.push(record);
        photos.push(record);
      }
      next = { ...next, photos };
    }
    if (candidates.length) {
      const controller = new AbortController();
      pending.current = controller;
      setChecking(true);
      try {
        const rows = await readableStationPhotos(candidates, {
          workspaceId, signal: controller.signal, requireScopedProjection: true,
        });
        if (controller.signal.aborted) return;
        const checked = new Map(rows.map(photo => [getPhotoId(photo), photo]));
        const ids = new Set(candidates.map(getPhotoId).filter(Boolean));
        next = { ...next, photos: replacePhotos(next.photos || [], checked, ids) };
        // An old reference photo must not fill a revoked publication slot.
        if (source || selectedPhotos.some(photo => ids.has(getPhotoId(photo)))) {
          selection = replacePhotos(source || selectedPhotos, checked, ids);
        }
        if (!article && checkOutput) verified.current = { workspaceId, channel, photos: currentPhotos(next.photos) };
        if (checked.size < ids.size) {
          // The new reverse snapshot may lose the only record tying a bare URL
          // to its ID. Keep a placeholder so the reverse step checks it again.
          const reverse = direction === 'undo' ? next.redoHistory : next.history;
          const snapshot = reverse[0];
          if (article && snapshot.markdownText) {
            const revoked = [...candidates, ...selectedPhotos].filter(photo => {
              const id = getPhotoId(photo);
              return ids.has(id) && !checked.has(id);
            });
            const markdownText = rebindHistoryMarkdown(snapshot.markdownText, revoked, [], []);
            if (markdownText === null) {
              Toast.warning('历史配图无法与原文对应，当前稿件已保留');
              return;
            }
            if (markdownText !== snapshot.markdownText) reverse[0] = { ...snapshot, markdownText, generatedHtml: '' };
          }
          Toast.warning('部分配图已不可用，请核对配图顺序');
        }
      } catch {
        if (!controller.signal.aborted) Toast.warning('暂时无法核对历史配图，当前稿件已保留，请重试');
        return;
      } finally {
        if (pending.current === controller) {
          pending.current = null;
          setChecking(false);
        }
      }
    }
    if (article && (previous.length || placements.length)) {
      const markdownText = rebindHistoryMarkdown(next.markdownText, previous,
        [...(next.photos || []), ...(selection || [])], placements);
      if (markdownText === null) {
        Toast.warning('历史配图无法与原文对应，当前稿件已保留');
        return;
      }
      if (markdownText !== next.markdownText) next = { ...next, markdownText, generatedHtml: '' };
    }
    updateChannelContent(channel, base => base === content ? next : base,
      { restore: true, expectedSelection: selectedPhotos, selection });
    setEditSelection(null);
  };
  return { step, checking };
}
