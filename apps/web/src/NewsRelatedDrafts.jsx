import React from 'react';
import { FileSearch } from 'lucide-react';
import { Button, Modal } from './ui';
import { CHANNELS } from './utils/mediaPlatforms';
import { localMinute } from './utils/projectCalendar';
import { relatedNewsDrafts } from './utils/relatedNewsDrafts';
import './NewsRelatedDrafts.css';

const channelName = key => CHANNELS.find(item => item.key === key)?.name;

export default function NewsRelatedDrafts({ userId, workspaceId, channel, onOpen, disabled, iconOnly = false }) {
  const [drafts, setDrafts] = React.useState(null);
  const unavailable = disabled || typeof onOpen !== 'function';
  // Never carry an open list across account, workspace or destination changes.
  React.useLayoutEffect(() => { setDrafts(null); }, [userId, workspaceId, channel, unavailable]);

  function findDrafts() {
    if (!unavailable) setDrafts(relatedNewsDrafts({ userId, workspaceId, channel }));
  }

  function resume(sourceKey) {
    if (unavailable) return;
    if (onOpen(sourceKey, channel) !== false) setDrafts(null);
  }

  return <>
    <Button size="small" theme="borderless" className="news-related-trigger" onClick={findDrafts}
      disabled={unavailable} title="查找同批稿件" aria-label="查找同批稿件" aria-haspopup="dialog">
      <FileSearch size={16} aria-hidden="true" />
      {!iconOnly && <span>同批稿件</span>}
    </Button>
    {drafts && <Modal visible lockBackground title="同批稿件" width={480} footer={null} onCancel={() => setDrafts(null)}>
      {drafts.length ? <>
        <p className="news-related-hint">回到发起平台继续编辑{channelName(channel)}，不会复制或覆盖当前稿件。</p>
        <ul className="news-related-list">
          {drafts.map(({ sourceKey, title, savedAt }) => {
            const saved = savedAt && localMinute(savedAt);
            return <li key={sourceKey}>
              <button type="button" disabled={unavailable} onClick={() => resume(sourceKey)}>
                <span className="news-related-info">
                  <strong>{title || '未命名稿件'}</strong>
                  <span>来自{channelName(sourceKey)}</span>
                  <span>{saved ? `${saved} 保存` : '保存时间未知'}</span>
                </span>
                <span className="news-related-action">继续编辑</span>
              </button>
            </li>;
          })}
        </ul>
      </> : <p className="news-related-hint" role="status">本机同一工作空间内，暂无其他平台生成的{channelName(channel)}记录。</p>}
    </Modal>}
  </>;
}
