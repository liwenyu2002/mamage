import { request } from './services/request';

// request attaches the current session and this tab's workspace.
export function activityRequest(path, { method = 'GET', body, signal } = {}) {
  return request('/api/activity-assets' + path, { method, data: body, signal, cache: 'no-store' });
}
