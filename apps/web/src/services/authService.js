import { assertCurrentSession, getToken, setToken, sessionHeaders } from './sessionToken';
import { signOutStation } from './transferStore';
// src/services/authService.js
import { setPermissions, clearPermissions } from '../permissions/permissionStore';
import { markExplicitLogout, clearExplicitLogout } from './logoutHold';

const API_PREFIX = '/api/users';
export { TOKEN_KEY, getToken } from './sessionToken';

async function requestJson(url, opts = {}) {
  const token = getToken();
  const headers = sessionHeaders(token, opts.headers, url === API_PREFIX + '/me');
  if (!headers['Content-Type'] && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...opts, headers });
  const text = await res.text();
  assertCurrentSession(token);
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status === 401 && token) {
    setToken(null);
    clearPermissions();
  }
  return { ok: res.ok, data, status: res.status };
}

export async function me({ signal } = {}) {
  const r = await requestJson(`${API_PREFIX}/me`, { method: 'GET', signal });
  signal?.throwIfAborted();
  if (!r.ok) return null;
  // Backend now returns: { id, username, role, permissions, ... }
  const perms = Array.isArray(r.data?.permissions) ? r.data.permissions : [];
  setPermissions(perms);
  return r.data;
}

export async function login(email, password) {
  const payload = { password };
  if (email) payload.email = email;
  const r = await requestJson(`${API_PREFIX}/login`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error((r.data && (r.data.message || r.data.error)) || '登录失败');
  if (r.data && r.data.token) { setToken(r.data.token); clearExplicitLogout(); }
  // The active workspace changes effective permissions, so use the fresh /me view.
  return await me();
}

export async function register({ name, password, email, student_no, emailCode, organizationCode }) {
  const payload = { name, password };
  if (email) payload.email = email;
  if (student_no) payload.student_no = student_no;
  if (emailCode) payload.emailCode = emailCode;
  if (organizationCode) payload.organizationCode = organizationCode;
  const r = await requestJson(`${API_PREFIX}/register`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!r.ok) {
    const err = new Error((r.data && r.data.message) || '注册失败');
    if (r.data && r.data.error) err.code = r.data.error;
    throw err;
  }
  // If backend returns a token, save it and return current user info.
  if (r.data && r.data.token) {
    setToken(r.data.token);
    clearExplicitLogout();
    return await me();
  }
  // Registration succeeded but no token returned (backend may require separate login).
  // Return the raw response so caller can decide next step.
  return r.data || { registered: true };
}

export async function updateMe(payload) {
  const r = await requestJson(`${API_PREFIX}/me`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  if (!r.ok) {
    const err = new Error((r.data && r.data.message) || '更新失败');
    if (r.data && r.data.error) err.code = r.data.error;
    throw err;
  }
  return r.data;
}

export async function logout() {
  signOutStation();
  if (typeof window !== 'undefined') delete window.__MAMAGE_POST_LOGS;
  markExplicitLogout();
  try { window.sessionStorage.removeItem('mamage_iam_qr_pending'); } catch { /* Storage may be unavailable. */ }
  setToken(null);
  clearPermissions();
}

export default { me, login, register, logout, updateMe, getToken };


// ---- 登录相关（原先是 AuthPage / CampusLoginQr 里手写 fetch，这里统一收口）----
const jsonHeaders = { 'Content-Type': 'application/json' };

async function rawAuth(path, { method = 'GET', body, signal, keepalive } = {}) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    signal,
    keepalive,
    headers: body ? jsonHeaders : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { ok: response.ok, status: response.status, data };
}

export const getProviders = (signal) => rawAuth('/api/auth/providers', { signal });
export const loginWithPassword = (payloadOrEmail, password) => rawAuth('/api/users/login', {
  method: 'POST',
  body: typeof payloadOrEmail === 'string' ? { email: payloadOrEmail, password } : payloadOrEmail,
});
export const sendEmailCode = (email) => rawAuth('/api/users/email-code', { method: 'POST', body: { email } });
export const registerAccount = (payload) => rawAuth('/api/users/register', { method: 'POST', body: payload });
export const cancelIamQr = (id) => rawAuth(`/api/auth/iam/qr/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {}, keepalive: true });
