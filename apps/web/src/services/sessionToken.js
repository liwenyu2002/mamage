export const TOKEN_KEY = 'mamage_jwt_token';

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function assertCurrentSession(token) {
  if (getToken() !== token) throw Object.assign(new Error('登录账号已切换'), { code: 'AUTH_SESSION_CHANGED' });
}

// Memory belongs to this browser tab. Capturing the session prevents reuse after signing in as someone else.
let tabWorkspace;
export function bindTabWorkspace(headers) {
  const binding = { token: getToken(), headers };
  tabWorkspace = binding;
  return () => { if (tabWorkspace === binding) tabWorkspace = undefined; };
}

export function tabWorkspaceHeaders(token) {
  return token && token === tabWorkspace?.token ? tabWorkspace.headers : undefined;
}

// Used only for the application's authenticated API. Signed object-storage requests own their headers.
export function sessionHeaders(token, extra = {}, useWorkspace = true) {
  const headers = { ...extra };
  if (!token) return headers;
  const names = Object.keys(headers).map(name => name.toLowerCase());
  if (names.includes('authorization')) return headers;
  headers.Authorization = `Bearer ${token}`;
  if (useWorkspace && !names.includes('x-mamage-unit-id')) Object.assign(headers, tabWorkspaceHeaders(token));
  return headers;
}

const listeners = new Set();

export function subscribeSessionChange(listener) {
  listeners.add(listener);
  const onStorage = event => {
    if (event.storageArea === window.localStorage && (event.key === TOKEN_KEY || event.key === null)) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function setToken(token) {
  const previous = getToken();
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  if (getToken() !== previous) {
    tabWorkspace = undefined;
    listeners.forEach(listener => listener());
  }
}
