export function isMediaResponse(response, allowPartial = false) {
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  return response.ok && (response.status === 200 || (allowPartial && response.status === 206))
    && (type.startsWith('image/') || !/(?:\/html|[+/]json|[+/]xml)$/.test(type));
}
