import { getToken, tabWorkspaceHeaders } from './sessionToken';

let current;

export function clearDirectMediaUrlCache() {
  current = undefined;
}

function scopeKey(scope) {
  return scope ? JSON.stringify([scope.userId, scope.organizationId, scope.unit]) : null;
}

export function peekDirectMediaCache(scope) {
  const token = getToken();
  return current?.token === token && current?.binding === tabWorkspaceHeaders(token)
    ? current?.scopes.get(scopeKey(scope)) : undefined;
}

export function getDirectMediaCache(scope) {
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  if (!current || current.token !== token || current.binding !== binding) {
    current = { token, binding, scopes: new Map() };
  }
  const key = scopeKey(scope);
  if (!current.scopes.has(key)) {
    current.scopes.set(key, { urls: new Map(), requests: new Map(), status: null, statusRequest: null });
  }
  return current.scopes.get(key);
}
