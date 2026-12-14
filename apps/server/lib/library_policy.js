const { isIPv4 } = require('node:net');
const { peerAddresses, consumerAllowed, id, DIGEST } = require('./college_window_policy');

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
  const clients = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(k =>
      !['name','tokenSha256','peers','workspaces'].includes(k))) return null;
    const { name, tokenSha256, workspaces } = entry;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name) || clients.has(name)
      || typeof tokenSha256 !== 'string' || !DIGEST.test(tokenSha256) || keys.has(tokenSha256)) return null;
    if (workspaces !== '*' && (!Array.isArray(workspaces) || !workspaces.length ||
      !workspaces.every(n => Number.isInteger(n) && id(n) === n))) return null;
    if (typeof entry.peers !== 'string' || !entry.peers.trim()) return null;
    if (!entry.peers.split(',').every(rule => {
      const [address, prefix] = rule.trim().split('/');
      return isIPv4(address) && address.startsWith('10.') && (prefix === undefined || Number(prefix) >= 8);
    })) return null;
    const peers = peerAddresses(entry.peers);
    if (!peers) return null;
    keys.add(tokenSha256);
    clients.set(name, { name, tokenHash:Buffer.from(tokenSha256,'hex'), peers,
      workspaces:workspaces === '*' ? '*' : new Set(workspaces) });
  }
  return { gateway, clients };
}

function libraryClient(config, req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const address = req.get('X-MaMage-Client-IP');
  if (peer !== config.gateway || !isIPv4(address) || !address.startsWith('10.')) return null;
  return [...config.clients.values()].find(client => consumerAllowed(client, address, req.get('Authorization')));
}

module.exports = { libraryConfig, libraryClient };
