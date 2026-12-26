CREATE TABLE IF NOT EXISTS photo_upload_receipts (
  scope_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  lease_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lease_until DATETIME(6) NULL,
  photo_id BIGINT UNSIGNED NULL,
  PRIMARY KEY (scope_key)
) ENGINE=InnoDB;
