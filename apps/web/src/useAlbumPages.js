import React from 'react';
import { fetchProjectList } from './services/projectService';
import usePagedItems from './usePagedItems';

export default function useAlbumPages(keyword, { enabled = true, pageSize = 24, headers } = {}) {
  const query = keyword.trim();
  const loadPage = React.useCallback((page, signal) =>
    fetchProjectList({ keyword: query, page, pageSize, signal, headers }), [query, pageSize, headers]);
  return usePagedItems(loadPage, { enabled, delay: query ? 250 : 0 });
}
