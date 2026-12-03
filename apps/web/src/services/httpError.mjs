// First-party API errors can come from fetch, XHR or a client with an already parsed body.
export function readErrorBody(error) {
  let body = error?.details ?? error?.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return null; }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

export function serverMessage(body) {
  const message = body?.message || body?.error;
  return typeof message === 'string' && !/<[^>]*>|<!doctype/i.test(message) ? message.trim().slice(0, 300) : '';
}
