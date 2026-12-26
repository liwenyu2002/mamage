import React from 'react';
import useNavigation from './useNavigation';
import { navigate } from './utils/navigation';
import { IconListView, IconSimilarStack } from './ui/icons';
import './WechatWorkspaceTabs.css';

const Writing = React.lazy(() => import(/* webpackChunkName: "wechat-writing" */ './WechatWorkspaceWriting'));
const Monitor = React.lazy(() => import(/* webpackChunkName: "wechat-monitor" */ './WechatMonitor'));

export default function WechatWorkspace(props) {
  const { currentUser, workspaceId } = props;
  return <Workspace key={JSON.stringify([currentUser?.id, workspaceId === undefined ? 'pending' : workspaceId])} {...props} />;
}

function Workspace(props) {
  const { workspaceId, incoming, activityIntent } = props;
  const route = useNavigation();
  const view = new URL(route.url, window.location.origin).searchParams.get('view') === 'monitor' ? 'monitor' : 'writing';
  const showMonitor = view === 'monitor' && !incoming;
  const mountWriting = view === 'writing' || Boolean(incoming || activityIntent);
  const [writingOpened, setWritingOpened] = React.useState(false);
  const [monitorOpened, setMonitorOpened] = React.useState(false);
  React.useLayoutEffect(() => {
    if (mountWriting) setWritingOpened(true);
    if (showMonitor) setMonitorOpened(true);
  }, [mountWriting, showMonitor]);

  return <>
    <nav className="wechat-view-tabs" role="tablist" aria-label="公众号工作区" hidden={Boolean(incoming)}>
      {[['writing', '内容创作', IconListView], ['monitor', '推文观察', IconSimilarStack]].map(([key, label, Icon]) =>
        <button key={key} type="button" role="tab" aria-selected={view === key} onClick={() => {
          const url = new URL(location.href);
          if (key === 'monitor') url.searchParams.set('view', 'monitor');
          else url.searchParams.delete('view');
          navigate(url);
        }}><Icon />{label}</button>)}
    </nav>
    {(monitorOpened || showMonitor) && <div hidden={!showMonitor}>
      <React.Suspense fallback={<p role="status">正在加载推文观察…</p>}>
        <Monitor workspaceId={workspaceId} active={showMonitor} />
      </React.Suspense>
    </div>}
    {(writingOpened || mountWriting) && <React.Suspense fallback={!showMonitor && <p role="status">正在加载内容创作…</p>}>
      <Writing {...props} view={view} />
    </React.Suspense>}
  </>;
}
