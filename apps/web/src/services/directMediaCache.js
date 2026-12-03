import { getToken, tabWorkspaceHeaders } from './sessionToken';

let current;

export function clearDirectMediaUrlCache() {
  current = undefined;
}

export function getDirectMediaCache() {
  const token = getToken();
  const unit = tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
  if (!current || current.token !== token || current.unit !== unit) {
    current = { token, unit, urls: new Map(), requests: new Map(), status: null, statusRequest: null };
  }
  return current;
}
