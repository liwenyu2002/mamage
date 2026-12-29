// All timestamps here are UTC, regardless of the connection's session time zone.
async function write(db, entry) {
  const { finished_at, http_status, outcome, reason, bytes_sent, expected_bytes, sha256 } = entry;
  const finalFields = { finished_at, http_status, outcome, reason, bytes_sent, expected_bytes, sha256 };
  // A download can close while the initial INSERT is still in flight. A late
  // 'started' event must never replace a terminal result.
  await db.query({
    sql: 'INSERT INTO library_transfer_audit SET ? ON DUPLICATE KEY UPDATE ' +
      (finished_at ? '?' : 'request_id=request_id'),
    timeout: 2500,
  }, finished_at ? [entry, finalFields] : [entry]);
}

async function recentDownloads(db, organizationId, photoId) {
  const [rows] = await db.query(
    `SELECT request_id AS requestId, service_name AS serviceName,
            CONCAT(DATE_FORMAT(started_at, '%Y-%m-%dT%H:%i:%s.%f'), 'Z') AS startedAt,
            CONCAT(DATE_FORMAT(finished_at, '%Y-%m-%dT%H:%i:%s.%f'), 'Z') AS finishedAt,
            workspace_id AS workspaceId, album_id AS albumId, photo_id AS photoId,
            http_status AS httpStatus, outcome, bytes_sent AS bytesSent, expected_bytes AS expectedBytes
       FROM library_transfer_audit WHERE organization_id=? AND operation='download'
        AND started_at >= UTC_TIMESTAMP(3) - INTERVAL 90 DAY
        AND started_at < UTC_TIMESTAMP(3)
        ${photoId ? 'AND photo_id=?' : ''}
      ORDER BY started_at DESC, request_id DESC LIMIT 20`, photoId ? [organizationId, photoId] : [organizationId]);
  return rows;
}

function prune(db) {
  return db.query({
    sql: `DELETE FROM library_transfer_audit
           WHERE started_at < UTC_TIMESTAMP(3) - INTERVAL 90 DAY
           ORDER BY started_at LIMIT 500`,
    timeout: 2000,
  });
}

module.exports = { write, recentDownloads, prune };
