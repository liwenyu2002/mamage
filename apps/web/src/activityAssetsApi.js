import { request } from './services/request';

// request attaches the current session and this tab's workspace.
export function activityRequest(path, { method = 'GET', body, signal, headers } = {}) {
  return request('/api/activity-assets' + path, { method, data: body, signal, headers, cache: 'no-store' });
}

export function isArticleAccessDenied(error) {
  return [401, 403, 404].includes(error.status) || error.code === 'AUTH_SESSION_CHANGED';
}
