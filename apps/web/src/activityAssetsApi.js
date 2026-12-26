import { request } from './services/request';

// request attaches the current session and this tab's workspace.
export function activityRequest(path, { method = 'GET', body, signal, headers } = {}) {
  return request('/api/activity-assets' + path, { method, data: body, signal, headers, cache: 'no-store' });
}
