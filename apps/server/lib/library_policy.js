const { isIPv4 } = require('node:net');
const { peerAddresses, consumerAllowed, id, DIGEST } = require('./college_window_policy');
const { serviceIssuer } = require('./keycloak_service');

// Trust the caller address only when the campus proxy was the direct peer.
// Never fall back to a user's session, forwarded-for chain, or a default unit.
function libraryConfig(env) {
  if (!env.MAMAGE_LIBRARY_SERVICES && !env.MAMAGE_LIBRARY_GATEWAY) return null;
  const gateway = env.MAMAGE_LIBRARY_GATEWAY;
  if (!isIPv4(gateway) || !/^(10|127)\./.test(gateway)) return null;
  let entries;
  try { entries = JSON.parse(env.MAMAGE_LIBRARY_SERVICES); } catch { return null; }
  if (!Array.isArray(entries) || !entries.length || entries.length > 100) return null;
  const keys = new Set();
  const azps = new Set();
  const subjects = new Set();
  const issuer = serviceIssuer(env.OIDC_ISSUER);
  const accountAzp = env.MAMAGE_LIBRARY_ACCOUNT_AZP;
  let accountCaller;
  const clients = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(k =>
      !['name','tokenSha256','keycloak','peers','workspaces'].includes(k))) return null;
    const { name, tokenSha256, keycloak, workspaces } = entry;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name) || clients.has(name)
      || Object.hasOwn(entry,'tokenSha256') === Object.hasOwn(entry,'keycloak')) return null;
    if (Object.hasOwn(entry,'keycloak')) {
      if (!issuer || !keycloak || typeof keycloak !== 'object' || Object.keys(keycloak).length !== 2
        || typeof keycloak.azp !== 'string' || !/^[\w.-]{1,128}$/.test(keycloak.azp) || azps.has(keycloak.azp)
        || typeof keycloak.sub !== 'string' || !/^[\w.:-]{1,255}$/.test(keycloak.sub) || subjects.has(keycloak.sub)) return null;
      azps.add(keycloak.azp);
      subjects.add(keycloak.sub);
    } else {
      if (typeof tokenSha256 !== 'string' || !DIGEST.test(tokenSha256) || keys.has(tokenSha256)) return null;
      keys.add(tokenSha256);
    }
    if (workspaces !== '*' && (!Array.isArray(workspaces) || !workspaces.length ||
      !workspaces.every(n => Number.isInteger(n) && id(n) === n))) return null;
    if (typeof entry.peers !== 'string' || !entry.peers.trim()) return null;
    if (accountAzp && keycloak?.azp === accountAzp) {
      if (!isIPv4(entry.peers)) return null;
      accountCaller = keycloak;
    }
    if (!entry.peers.split(',').every(rule => {
      const [address, prefix] = rule.trim().split('/');
      return isIPv4(address) && address.startsWith('10.') && (prefix === undefined || Number(prefix) >= 8);
    })) return null;
    const peers = peerAddresses(entry.peers);
    if (!peers) return null;
    clients.set(name, { name, keycloak, tokenHash:keycloak ? null : Buffer.from(tokenSha256,'hex'), peers,
      workspaces:workspaces === '*' ? '*' : new Set(workspaces) });
  }
  if (accountAzp && !accountCaller) return null;
  return { gateway, clients, issuer:azps.size ? issuer : null, accountCaller };
}

function libraryPeer(config, req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const address = req.get('X-MaMage-Client-IP');
  return peer === config.gateway && isIPv4(address) && address.startsWith('10.') ? address : null;
}

async function libraryClient(config, req, verify, report) {
  const address = libraryPeer(config, req);
  if (!address) {
    report?.('gateway');
    return null;
  }
  const authorization = req.get('Authorization') || '';
  const clients = [...config.clients.values()];
  if (!authorization.includes('.')) return clients.find(client => consumerAllowed(client, address, authorization));
  const candidates = clients.filter(client => client.keycloak && client.peers.check(address,'ipv4'));
  if (!candidates.length) { report?.('peer'); return null; }
  if (!/^Bearer /i.test(authorization)) return null;
  const identity = await verify(authorization.slice(7), report);
  if (!identity) return null;
  const client = candidates.find(({keycloak}) => keycloak.azp === identity.azp);
  if (!client) { report?.('client'); return null; }
  if (client.keycloak.sub !== identity.sub) { report?.('subject'); return null; }
  return client;
}

module.exports = { libraryConfig, libraryClient, libraryPeer };
