// Public URLs only, scoped to a workspace. No credentials or responses are retained.
const HOUR = 3600000;
const restrictedCodes = new Set(['SOURCE_VERIFICATION_REQUIRED', 'SOURCE_ACCESS_DENIED', 'SOURCE_RATE_LIMITED', 'SOURCE_RESTRICTED']);
const restrictedStatus = new Set([401, 402, 403, 429, 451]);

function isRestricted(error) {
  return restrictedCodes.has(error?.code) || restrictedStatus.has(error?.httpStatus ?? error?.status);
}

function createSourceBackoff({ limit = 512 } = {}) {
  const entries = new Map();
  const key = (scope, url) => JSON.stringify([scope, url]);
  function prune(now) {
    for (const [id, until] of entries) if (until <= now) entries.delete(id);
  }
  return {
    prune,
    pending: (scope, url, now) => (entries.get(key(scope, url)) || 0) > now,
    defer(scope, url, error, now) {
      if (!isRestricted(error) || limit < 1) return false;
      const id = key(scope, url);
      entries.delete(id);
      if (entries.size >= limit) prune(now);
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      const delay = Math.min(24 * HOUR, Math.max(18 * HOUR, Number(error.retryAfter) || 0));
      entries.set(id, now + delay);
      return true;
    },
  };
}

module.exports = { createSourceBackoff, isRestricted };
