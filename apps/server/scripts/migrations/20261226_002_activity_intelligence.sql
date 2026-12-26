-- One resumable cursor per subscription and time window. Epoch milliseconds.
CREATE TABLE IF NOT EXISTS activity_intel_windows (
  scope_key VARCHAR(80) NOT NULL,
  feed_key CHAR(64) CHARACTER SET ascii NOT NULL,
  slot VARCHAR(12) NOT NULL,
  from_day DATE NOT NULL,
  to_day DATE NOT NULL,
  page_cursor TEXT NULL,
  completed_day DATE NULL,
  next_run BIGINT UNSIGNED NOT NULL DEFAULT 0,
  failures INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, feed_key, slot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activity_intel_articles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  scope_key VARCHAR(80) NOT NULL,
  feed_key CHAR(64) CHARACTER SET ascii NOT NULL,
  url_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  version CHAR(64) CHARACTER SET ascii NOT NULL,
  channel VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  source_url VARCHAR(2048) NOT NULL,
  published_at DATE NOT NULL,
  summary VARCHAR(1000) NOT NULL,
  plain_text TEXT NOT NULL,
  UNIQUE KEY uq_activity_intel_url (scope_key, feed_key, url_hash),
  KEY ix_activity_intel_date (scope_key, published_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A derived cache, never an association. Zero denotes an unbound album.
CREATE TABLE IF NOT EXISTS activity_intel_matches (
  project_id INT UNSIGNED NOT NULL,
  event_id BIGINT UNSIGNED NOT NULL,
  scope_key VARCHAR(80) NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  from_day DATE NOT NULL,
  to_day DATE NOT NULL,
  suggestions JSON NOT NULL,
  PRIMARY KEY (project_id, event_id),
  KEY ix_activity_match_window (scope_key, to_day),
  CONSTRAINT fk_activity_match_album FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Retain the reviewed snapshot in activity_assets even if the feed is disabled.
CREATE TABLE IF NOT EXISTS activity_intel_reviews (
  asset_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  intel_id BIGINT UNSIGNED NOT NULL,
  version CHAR(64) CHARACTER SET ascii NOT NULL,
  CONSTRAINT fk_activity_review_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
