const strings = (value, keys) => Object.fromEntries(keys.flatMap(key =>
  typeof value?.[key] === 'string' ? [[key, value[key]]] : []));
const numbers = (value, keys) => Object.fromEntries(keys.flatMap(key =>
  Number.isFinite(value?.[key]) ? [[key, value[key]]] : []));
const validId = value => (Number.isSafeInteger(value) && value > 0) ||
  (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n);
const ids = (value, keys) => Object.fromEntries(keys.flatMap(key =>
  validId(value?.[key]) ? [[key, value[key]]] : []));

function publicSource(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      /^\/(?:api|uploads)\//.test(url.pathname)) return '';
    const privateParam = /^(?:x-amz-|x-oss-|x-goog-|q-sign-|q-ak$|q-key-time$|q-header-list$|q-url-param-list$|s$|sig$|sign$|signature$|token$|auth$|auth_key$|authorization$|access_token$|refresh_token$|id_token$|xsec_token$|session(?:_id)?$|api[_-]?key$|policy$|key-pair-id$)/i;
    if ([...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some(key => privateParam.test(key))) return '';
    return value;
  } catch { return ''; }
}

function reference(value) {
  if (!['title', 'quote', 'caption', 'manuscript'].includes(value?.kind) || typeof value.text !== 'string') return null;
  const result = {
    ...strings(value, ['kind', 'text', 'original', 'source', 'sourceTitle', 'sourceVersion']),
    ...numbers(value, ['start', 'end', 'sourceStart', 'sourceEnd']),
  };
  if (typeof value.clipped === 'boolean') result.clipped = value.clipped;
  const url = publicSource(value.sourceUrl);
  if (url) result.sourceUrl = url;
  if (value.activity && typeof value.activity === 'object') {
    result.activity = {
      ...ids(value.activity, ['eventId', 'assetId']), ...strings(value.activity, ['version']),
      ...(Array.isArray(value.activity.albums) && { albums: value.activity.albums.map(album => ({
        ...ids(album, ['projectId', 'sectionId']),
        ...((album?.sectionId === null || album?.sectionId === 0) && { sectionId: album.sectionId }),
        ...strings(album, ['title', 'sectionName']),
      })) }),
    };
  }
  return result;
}

function publicationPayload(value) {
  if (typeof value?.body !== 'string' || typeof value.topics !== 'string') return null;
  return {
    ...strings(value, ['title', 'body', 'topics']),
    ...(/^[0-9a-f]{1,16}$/.test(value.reviewedCut?.fingerprint || '') && { reviewedCut: {
      version: Number.isSafeInteger(value.reviewedCut.version) && value.reviewedCut.version > 0 ? value.reviewedCut.version : null,
      fingerprint: value.reviewedCut.fingerprint,
    } }),
    ...(Array.isArray(value.references) && { references: value.references.map(reference).filter(Boolean) }),
  };
}

export function cloudPublicationDraft(value) {
  const payload = publicationPayload(value);
  if (payload && Array.isArray(value.previousVersions)) {
    payload.previousVersions = value.previousVersions.map(publicationPayload).filter(Boolean);
  }
  return payload;
}
