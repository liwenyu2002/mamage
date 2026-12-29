-- UTC timestamps. No foreign keys: a transfer must survive deletion of the source photo.
CREATE TABLE IF NOT EXISTS library_transfer_audit (
  request_id CHAR(36) NOT NULL PRIMARY KEY,
  started_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  service_name VARCHAR(64) NULL,
  client_id VARCHAR(128) NULL,
  peer_ip VARCHAR(15) NULL,
  operation VARCHAR(24) NOT NULL,
  organization_id INT UNSIGNED NULL,
  workspace_id INT UNSIGNED NULL,
  album_id INT UNSIGNED NULL,
  photo_id INT UNSIGNED NULL,
  http_status SMALLINT UNSIGNED NULL,
  outcome VARCHAR(16) NOT NULL,
  reason VARCHAR(32) NULL,
  bytes_sent INT UNSIGNED NOT NULL,
  expected_bytes BIGINT UNSIGNED NULL,
  sha256 BINARY(32) NULL,
  KEY ix_library_recent (started_at),
  KEY ix_library_photo (photo_id, started_at),
  KEY ix_library_service (service_name, started_at),
  KEY ix_library_org (organization_id, operation, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
