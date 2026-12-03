import { readErrorBody } from '../services/httpError.mjs';
export function createClientRequestId() {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  // getRandomValues is available on intranet HTTP pages as well.
  if (crypto?.getRandomValues) {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return 'request-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

// A changed create retry carries the original revision for a conditional update.
export function changedCreationReceipt(error) {
  if (error?.status !== 409) return null;
  const body = readErrorBody(error);
  return body?.error === 'CREATE_REQUEST_CHANGED' && /^[1-9]\d*$/.test(String(body.receipt?.id)) ? body.receipt : null;
}
