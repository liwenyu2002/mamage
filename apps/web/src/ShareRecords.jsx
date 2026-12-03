import React from 'react';
import { Button } from './ui';
import {
  listReceivedFolderShares, listReceivedShares, listSentFolderShares, listSentShares, listPublicShares,
} from './services/workspaceService';

export const receivedRecords = { albums: listReceivedShares, folders: listReceivedFolderShares };
export const sentAlbumRecords = { albums: listSentShares };
export const sentFolderRecords = { folders: listSentFolderShares };
export const sentRecords = { ...sentAlbumRecords, ...sentFolderRecords };
export const publicRecords = { links: listPublicShares };

const labels = { albums: '相册', folders: '文件夹', links: '公开链接' };

export function useShareRecords(sources, scope, filter = null) {
  const [snapshot, setSnapshot] = React.useState(null);
  const currentRead = React.useRef(null);
  React.useEffect(() => {
    setSnapshot(null);
    if (!sources) return;
    let controller;
    const read = async () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const entries = Object.entries(sources);
      const results = await Promise.allSettled(entries.map(([, list]) => list({ signal, data: filter })));
      if (signal.aborted) return true;
      const records = { albums: [], folders: [], links: [], failed: [] };
      results.forEach((result, i) => {
        const [key] = entries[i];
        if (result.status === 'fulfilled' && Array.isArray(result.value)) records[key] = result.value;
        else records.failed.push(labels[key]);
      });
      setSnapshot({ sources, scope, filter, records });
      return records.failed.length === 0;
    };
    currentRead.current = read;
    void read();
    return () => {
      controller.abort();
      currentRead.current = null;
    };
  }, [sources, scope, filter]);

  const refresh = React.useCallback(() => currentRead.current?.() ?? Promise.resolve(true), []);
  return [sources && snapshot?.sources === sources && snapshot.scope === scope && snapshot.filter === filter ? snapshot.records : null, refresh];
}

export function ShareRecordStatus({ records, onRetry, emptyText, desktop = false }) {
  const emptyClass = desktop ? 'acp-empty' : 'workspace-empty';
  if (!records) return <p className={emptyClass} role="status">正在读取分享记录…</p>;
  if (records.failed.length) {
    const message = records.failed[0] === labels.links ? '公开链接记录加载失败' : records.failed.join('和') + '分享记录加载失败';
    return <div className={desktop ? 'desktop-save-error' : 'workspace-row'} role="alert">
      <span>{message}</span><Button size="small" onClick={onRetry}>重试</Button>
    </div>;
  }
  return emptyText ? <p className={emptyClass}>{emptyText}</p> : null;
}
