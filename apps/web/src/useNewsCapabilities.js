import React from 'react';
import { getNewsCapabilities } from './services/newsMatrixService';
import { CHANNELS } from './utils/mediaPlatforms';

export default function useNewsCapabilities(headers, selected) {
  const [version, refresh] = React.useReducer(v => v + 1, 0);
  const [state, setState] = React.useState({ refreshing: true });
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState(previous => ({ ...previous, refreshing: true }));
    getNewsCapabilities({ signal, headers }).then(data => {
      if (signal.aborted) return;
      // During a rolling upgrade the previous API may not yet advertise its channels.
      if (!Array.isArray(data?.channels)) { setState(null); return; }
      setState({
        keys: new Set(data.channels.map(item => item.key)),
        generationDisabled: data.generationAvailable === false,
        message: data.generationAvailable === false ? data.reason || '暂未配置 AI 写作' : '',
      });
    }).catch(error => {
      if (signal.aborted) return;
      if (error.status === 404) { setState(null); return; }
      setState({ generationDisabled: true, message: [401, 403].includes(error.status) ? '当前账号没有生成权限' : '暂时无法读取写作渠道' });
    });
    return () => controller.abort();
  }, [version, headers]);
  const unavailable = key => Boolean(state?.keys && !state.keys.has(key));
  const missing = CHANNELS.filter(item => selected.includes(item.key) && unavailable(item.key));
  const message = state?.message || (missing.length ? `${missing.map(item => item.name).join('、')}未启用` : '');
  return { message, unavailable, refresh, generationDisabled: Boolean(state?.generationDisabled), refreshing: Boolean(state?.refreshing) };
}
