import { request } from './request';

const base = '/api/users/workspace-join';
export const MEMBERSHIP_EVENT = 'mamage:membership-changed';
export const membershipChanged = () => window.dispatchEvent(new Event(MEMBERSHIP_EVENT));
export const getMyMembershipRequests = signal => request(base + '/me', { signal });
// Finish a stalled read before the next 30-second polling cycle.
const pollTimeoutMs = 20000;
export const getMembershipSummary = signal => request(base + '/summary', { signal, timeoutMs: pollTimeoutMs });
export const getMembershipInbox = (options, signal) => request(base + '/inbox', { data: options, signal, timeoutMs: pollTimeoutMs });
const post = async (path, data = {}) => {
  const result = await request(base + path, { method: 'POST', data });
  membershipChanged();
  return result;
};
export const skipOrganizationChoice = () => post('/skip');
export const applyToOrganization = data => post('/requests', data);
export const withdrawOrganizationRequest = id => post(`/requests/${id}/withdraw`);
export const reviewOrganizationRequest = (id, data) => post(`/requests/${id}/review`, data);
export const readMembershipNotifications = notifications => post('/read', { notifications });

// Browsers fire both events when a tab regains focus. A membership change,
// unlike a focus notification, must always invalidate the previous read.
export function watchMembership(refresh) {
  let lastRefresh = -Infinity;
  function update(event) {
    if (document.hidden) return;
    const now = performance.now();
    if (event?.type !== MEMBERSHIP_EVENT && now - lastRefresh < 250) return;
    lastRefresh = now;
    refresh();
  }
  const timer = setInterval(update, 30000);
  window.addEventListener('focus', update);
  window.addEventListener(MEMBERSHIP_EVENT, update);
  document.addEventListener('visibilitychange', update);
  return () => {
    clearInterval(timer);
    window.removeEventListener('focus', update);
    window.removeEventListener(MEMBERSHIP_EVENT, update);
    document.removeEventListener('visibilitychange', update);
  };
}
