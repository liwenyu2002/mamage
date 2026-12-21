const { createPublicKey } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { createOidcClient } = require('./oidc_client');

// Only service access tokens use this verifier. It never authenticates browser sessions.
function serviceIssuer(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && /^\/realms\/[\w.-]+\/?$/.test(url.pathname)) return url.href.replace(/\/$/, '');
  } catch { /* missing/invalid issuer */ }
  return null;
}

function createServiceVerifier({ issuer, audience, oidc = createOidcClient(), now = Date.now }) {
  if (!serviceIssuer(issuer) || !audience) throw new Error('INVALID_SERVICE_CONFIG');
  const cfg = { issuer, timeoutMs: 5000, discoveryTtlSeconds: 300 };
  // Share an in-flight discovery/JWKS request. Unknown kids cannot force a refresh per request.
  let pending;
  async function fetchKeys() {
    const document = await oidc.discovery(cfg);
    return oidc.jwks({ ...cfg, discoveryTtlSeconds: 60 }, document.jwks_uri);
  }
  return async function verify(token) {
    if (typeof token !== 'string' || token.length > 16000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    let header;
    try { header = jwt.decode(token, { complete: true })?.header; } catch { return null; }
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 256
      || ['crit','jku','jwk','x5u'].some(field => Object.hasOwn(header, field))) return null;
    pending ??= fetchKeys().finally(() => { pending = undefined; });
    const keys = await pending;
    const key = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && k.use === 'sig'
      && (!k.alg || k.alg === 'RS256'));
    if (!key) return null;
    const clockTimestamp = Math.floor(now() / 1000);
    const publicKey = createPublicKey({ key, format:'jwk' });
    let claims;
    try {
      claims = jwt.verify(token, publicKey, { algorithms:['RS256'], issuer, audience, clockTimestamp });
    } catch { return null; }
    if (claims.typ !== 'Bearer' || !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)
      || claims.iat > clockTimestamp + 30 || claims.exp <= claims.iat
      || typeof claims.sub !== 'string' || !claims.sub.trim() || typeof claims.azp !== 'string' || !claims.azp) return null;
    return { azp:claims.azp, sub:claims.sub };
  };
}

module.exports = { serviceIssuer, createServiceVerifier };
