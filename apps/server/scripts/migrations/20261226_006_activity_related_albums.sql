-- One renewable scan lease per album and confirmed article. Result rows contain
-- identifiers and evidence fingerprints only, never article images or media URLs.
CREATE TABLE IF NOT EXISTS activity_album_scans (
  asset_id BIGINT UNSIGNED NOT NULL,
  source_project_id INT UNSIGNED NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  scan_key CHAR(36) CHARACTER SET ascii NOT NULL,
  next_run BIGINT UNSIGNED NOT NULL,
  matches JSON NULL,
  PRIMARY KEY (asset_id,source_project_id),
  CONSTRAINT fk_activity_scan_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE,
  CONSTRAINT fk_activity_scan_source FOREIGN KEY (source_project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
