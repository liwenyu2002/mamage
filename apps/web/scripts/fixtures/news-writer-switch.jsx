import React from 'react';
import { createRoot } from 'react-dom/client';
import AiNewsWriter from '../../src/AiNewsWriter';
import '../../src/global.css';

// Match the editing desk's shared component and workspace key across writer channels.
function Fixture() {
  const [channel, setChannel] = React.useState('press_release');
  return <>
    <nav>
      <button onClick={() => setChannel('press_release')}>打开新闻稿</button>
      <button onClick={() => setChannel('report_brief')}>打开工作简报</button>
      <button onClick={() => setChannel(null)}>离开写稿</button>
    </nav>
    {channel && <AiNewsWriter key="71:82" currentUser={{ id: 71 }} workspaceId={82} initialChannelKey={channel} />}
  </>;
}

window.__MAMAGE_API_BASE__ = window.location.origin;
createRoot(document.getElementById('root')).render(<Fixture />);
