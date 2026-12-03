import { redeemLoginCode } from './loginSession.js';

// 兼容 IAM 里按站点根登记的回调：把 /?code=…&state=… 原样交给后端回调路由处理。
export function forwardIamRootCallback(location = window.location) {
  try {
    const params = new URLSearchParams(location.search || '');
    if (!params.has('code') || !params.has('state')) return false;
    if (!['/', '/login', '/demo'].includes(location.pathname)) return false;
    location.replace('/api/auth/iam/callback' + location.search + (location.hash || ''));
    return true;
  } catch { return false; }
}

export function hasIamHandoff(location) {
  return /(?:^#|&)iam_(?:code|error)=/.test(location.hash || '');
}
export function campusLoginUrl(providers, location) {
  if (providers.iam) return '/api/auth/iam/login?returnTo=' + encodeURIComponent(location.pathname + location.search);
  return providers.dingtalk ? '/api/auth/dingtalk/login' : null;
}
export function autoStartCampusLogin({ providers, location, userAgent, storage, now = Date.now() }) {
  const url = campusLoginUrl(providers, location);
  if (!url || !/DingTalk/i.test(userAgent || '') || /(?:iam|dingtalk)_(?:error|code|token)=/.test(location.hash || '')) return false;
  const params = new URLSearchParams(location.search);
  if (['invite', 'invite_code', 'inviteCode'].some(key => params.has(key))) return false;
  try {
    const previous = Number(storage.getItem('mamage_campus_login_attempt'));
    if (previous > 0 && now - previous < 120000) return false;
    storage.setItem('mamage_campus_login_attempt', String(now));
  } catch { return false; }
  location.replace(url);
  return true;
}
export async function finishIamLogin({ location = window.location, history = window.history, storage = window.localStorage, request = fetch } = {}) {
  const match = String(location.hash || '').match(/(?:^#|&)iam_code=([^&]*)/);
  if (!match && !hasIamHandoff(location)) return;
  if (match) history.replaceState({}, '', location.pathname + location.search);
  try {
    storage.removeItem('mamage_jwt_token');
    if (!match) return;
    const session = await redeemLoginCode(match[1], '/api/auth/iam/session', {location, storage, request});
    try { window.sessionStorage.removeItem('mamage_iam_qr_pending'); } catch {}
    if (session.returnTo !== location.pathname + location.search) location.replace(session.returnTo);
  } catch {
    history.replaceState({}, '', location.pathname + location.search + '#iam_error=IAM_LOGIN_UNAVAILABLE');
  }
}
