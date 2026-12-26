import React from 'react';
import { createRoot } from 'react-dom/client';
import AiNewsWriter from '../../src/AiNewsWriter';
import '../../src/global.css';

// Match the editing desk's shared component and workspace key across writer channels.
const user = { id: 71, permissions: ['ai.generate'] };
const activityIntent = new URLSearchParams(location.search).has('activity')
  ? { eventId: 17, assetId: 19, name: '离线活动报道' } : undefined;

function Fixture() {
  const [channel, setChannel] = React.useState('press_release');
  return <>
    <nav>
      <button onClick={() => setChannel('press_release')}>打开新闻稿</button>
      <button onClick={() => setChannel('report_brief')}>打开工作简报</button>
      <button onClick={() => setChannel(null)}>离开写稿</button>
    </nav>
    {channel && <AiNewsWriter key="71:82" currentUser={user} workspaceId={82} initialChannelKey={channel}
      activityIntent={channel === 'press_release' ? activityIntent : undefined} />}
  </>;
}

window.__MAMAGE_API_BASE__ = window.location.origin;
createRoot(document.getElementById('root')).render(<Fixture />);
