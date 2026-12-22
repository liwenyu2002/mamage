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

// Only emit fixed categories. JWT errors may include claims or expected identifiers.
function failureReason(error) {
  if (error.name === 'TokenExpiredError') return 'expired';
  if (error.name === 'NotBeforeError') return 'not-yet-valid';
  if (error.message?.startsWith('jwt audience invalid')) return 'audience';
  if (error.message?.startsWith('jwt issuer invalid')) return 'issuer';
  return error.message === 'invalid signature' ? 'signature' : 'invalid-token';
}

function createServiceVerifier({ issuer, audience, accountCaller, oidc = createOidcClient(), now = Date.now }) {
  if (!serviceIssuer(issuer) || !audience || (accountCaller && (!accountCaller.azp || !accountCaller.sub))) {
    throw new Error('INVALID_SERVICE_CONFIG');
  }
  const audiences = accountCaller ? [audience, 'account'] : audience;
  const cfg = { issuer, timeoutMs: 5000, discoveryTtlSeconds: 300 };
  // Share an in-flight discovery/JWKS request. Unknown kids cannot force a refresh per request.
  let pending;
  async function fetchKeys() {
    const document = await oidc.discovery(cfg);
    return oidc.jwks({ ...cfg, discoveryTtlSeconds: 60 }, document.jwks_uri);
  }
  return async function verify(token, report) {
    if (typeof token !== 'string' || token.length > 16000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    let header;
    try { header = jwt.decode(token, { complete: true })?.header; } catch { return null; }
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 256
      || ['crit','jku','jwk','x5u'].some(field => Object.hasOwn(header, field))) return null;
    pending ??= fetchKeys().finally(() => { pending = undefined; });
    const keys = await pending;
    const key = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && k.use === 'sig'
      && (!k.alg || k.alg === 'RS256'));
    if (!key) { report?.('signing-key'); return null; }
    const clockTimestamp = Math.floor(now() / 1000);
    const publicKey = createPublicKey({ key, format:'jwk' });
    let claims;
    try {
      claims = jwt.verify(token, publicKey, { algorithms:['RS256'], issuer, audience:audiences, clockTimestamp });
    } catch (error) { report?.(failureReason(error)); return null; }
    if (claims.typ !== 'Bearer' || !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)
      || claims.iat > clockTimestamp + 30 || claims.exp <= claims.iat
      || typeof claims.sub !== 'string' || !claims.sub.trim() || typeof claims.azp !== 'string' || !claims.azp) return null;
    // Keycloak's default audience is shared across clients. Only allow it by itself
    // for the explicitly bound service principal, never as a wildcard for other APIs.
    if (accountCaller) {
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(audience)) {
        if (aud.length !== 1 || aud[0] !== 'account') { report?.('audience'); return null; }
        if (claims.azp !== accountCaller.azp) { report?.('client'); return null; }
        if (claims.sub !== accountCaller.sub) { report?.('subject'); return null; }
      }
    }
    return { azp:claims.azp, sub:claims.sub };
  };
}

module.exports = { serviceIssuer, createServiceVerifier };
