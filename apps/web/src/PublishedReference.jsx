import React from 'react';
import { BookOpen } from 'lucide-react';
import { Button, Toast } from './ui';
import deferredDialog from './ui/deferredDialog';
import { PublicationHandoff } from './PublicationHandoff';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';

const ReferenceDialog = deferredDialog(
  () => import(/* webpackChunkName: "published-reference" */ './PublishedReferenceDialog'), '参考已发稿');

// Mount the library and capture the tab's workspace only after the user asks.
// Changing accounts, documents or platforms must also discard unfinished input.
export default function PublishedReference({ userId, workspaceId, disabled, channel, receive, ...props }) {
  const handoff = React.useContext(PublicationHandoff);
  const initialId = receive ? handoff?.id : null;
  const [scope, setScope] = React.useState(null);
  const close = React.useCallback(() => {
    setScope(null);
    if (initialId) handoff.dismiss();
  }, [handoff, initialId]);
  React.useLayoutEffect(() => setScope(null), [userId, workspaceId, channel, disabled]);
  React.useLayoutEffect(() => scope || initialId ? subscribeSessionChange(close) : undefined, [scope, initialId, close]);
  if (!userId || workspaceId === undefined) return null;
  const headers = initialId ? tabWorkspaceHeaders(getToken()) : scope;
  const inWorkspace = value => value?.['x-mamage-unit-id'] === String(workspaceId ?? 'legacy');
  const open = () => {
    const active = tabWorkspaceHeaders(getToken());
    if (!inWorkspace(active)) {
      Toast.warning('工作空间已变化，请重新打开编辑台');
      return;
    }
    setScope(active);
  };
  return <>
    <Button size="small" theme="borderless" className="news-published-trigger" disabled={disabled}
      onClick={open} aria-haspopup="dialog" aria-label="参考已发稿" aria-expanded={!!headers}>
      <BookOpen size={16} aria-hidden="true" /><span><span className="news-action-detail">参考</span>已发稿</span>
    </Button>
    {inWorkspace(headers) && !disabled && <ReferenceDialog key={initialId || 'manual'} {...props}
      initialId={initialId} handoff={handoff} headers={headers} onClose={close} />}
  </>;
}
