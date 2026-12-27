import React from 'react';
import { recordNewsEdit } from './utils/newsWriterState';
import { recordArticlePhotoReplacement } from './utils/newsArticlePlacement';

// Undo can restore both the article and its source selection. Commit them
// together so a late photo response cannot replace half of a newer draft.
export default function useNewsContent(empty) {
  const [state, setState] = React.useState({ selectedPhotos: [], channelContent: {}, pendingResults: {}, processedJobIds: [] });
  const setResults = React.useCallback(update => setState(prev => {
    const next = typeof update === 'function' ? update(prev) : update;
    return next === prev ? prev : { ...next, selectedPhotos: prev.selectedPhotos };
  }), []);
  const setSelectedPhotos = React.useCallback(update => setState(prev => {
    const selectedPhotos = typeof update === 'function' ? update(prev.selectedPhotos) : update;
    return selectedPhotos === prev.selectedPhotos ? prev : { ...prev, selectedPhotos };
  }), []);
  const updateChannelContent = React.useCallback((channelKey, patch, options) => {
    if (!channelKey) return;
    setState(prev => {
      if (options?.expectedSelection && prev.selectedPhotos !== options.expectedSelection) return prev;
      const base = prev.channelContent[channelKey] || options?.initialContent || empty;
      const next = typeof patch === 'function' ? patch(base) : { ...base, ...patch };
      if (next === base) return prev;
      if (options?.photoReplacement) {
        const { content, selectedPhotos } = recordArticlePhotoReplacement(base, next, prev.selectedPhotos, options);
        return { ...prev, selectedPhotos, channelContent: { ...prev.channelContent, [channelKey]: content } };
      }
      return { ...prev, selectedPhotos: options?.selection ?? prev.selectedPhotos, channelContent: { ...prev.channelContent,
        [channelKey]: options?.restore ? next : recordNewsEdit(base, next, options) } };
    });
  }, [empty]);

  return { ...state, setResults, setSelectedPhotos, updateChannelContent };
}
