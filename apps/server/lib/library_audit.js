const { randomUUID, createHash } = require('node:crypto');
const { id } = require('./college_window_policy');
const dao = require('./queries/library_audit');

const utc = () => new Date().toISOString().slice(0, 23).replace('T', ' ');

// Only registered routes, validated IDs, and verified service identities enter
// this record. Never serialize requests, storage keys, tokens or error objects.
function createLibraryAudit(db) {
  let nextPrune = 0;
  async function save(entry) {
    try {
      await dao.write(db, entry);
    } catch {
      // Keep the transfer trace available for operators during DB failures.
      console.error('[library-audit] write failed', JSON.stringify({
        ...entry, sha256:entry.sha256?.toString('hex') || null,
      }));
    }
    if (entry.finished_at && Date.now() >= nextPrune) {
      nextPrune = Date.now() + 60000;
      try { await dao.prune(db); }
      catch { console.warn('[library-audit] cleanup failed'); }
    }
  }

  return function track(req, res, peer, operation) {
    const entry = {
      request_id:randomUUID(), started_at:utc(), finished_at:null, operation,
      peer_ip:peer, service_name:null, client_id:null, organization_id:null,
      workspace_id:id(req.params.workspaceId), photo_id:id(req.params.photoId),
      album_id:id(req.params.albumId), http_status:null, outcome:'started',
      reason:null, bytes_sent:0, expected_bytes:null, sha256:null,
    };
    res.set('X-MaMage-Request-Id', entry.request_id);
    let hash;
    let upstreamFailed = false;
    function finish() {
      res.off('finish', finish);
      res.off('close', finish);
      entry.finished_at = utc();
      entry.http_status = res.headersSent ? res.statusCode : null;
      const socket = req.socket;
      if (upstreamFailed || res.statusCode >= 500) {
        entry.outcome = 'failed';
        entry.reason ||= upstreamFailed ? 'upstream' : 'unavailable';
      } else if (!res.writableFinished || socket?.errored || (socket?.destroyed && !socket.writableFinished)) {
        // Node can emit 'finish' after dropping queued writes on a silent disconnect.
        // res.socket may already be detached, so check the request socket.
        entry.outcome = 'interrupted';
        entry.reason = 'disconnected';
      } else if (res.statusCode >= 400) {
        entry.outcome = 'denied';
        entry.reason ||= ({401:'unauthorized',404:'not-found',429:'rate-limit'})[res.statusCode] || 'invalid';
      } else {
        entry.outcome = 'completed';
        if (hash) entry.sha256 = hash.digest();
      }
      void save({ ...entry });
    }
    res.once('finish', finish);
    res.once('close', finish);
    return {
      identify(client) {
        entry.service_name = client.name;
        entry.client_id = client.keycloak?.azp || null;
      },
      reject(reason) { entry.reason = reason; },
      upstreamFailure() { upstreamFailed = true; },
      scope(workspace, albumId) {
        entry.organization_id = workspace.organizationId;
        if (albumId) entry.album_id = albumId;
      },
      // Record intent before opening the object. A pod crash leaves an
      // unresolved 'started' row instead of a false successful download.
      startDownload() { return save({ ...entry }); },
      expectBytes(length) {
        if (length != null && Number.isSafeInteger(Number(length)) && Number(length) >= 0) {
          entry.expected_bytes = Number(length);
        }
      },
      observe(body) {
        hash = createHash('sha256');
        body.once('error', () => { upstreamFailed = true; });
        body.on('data', chunk => {
          entry.bytes_sent += chunk.length;
          hash.update(chunk);
        });
      },
    };
  };
}

module.exports = { createLibraryAudit };
