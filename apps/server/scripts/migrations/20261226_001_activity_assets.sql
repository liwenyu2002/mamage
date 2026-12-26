-- One occurrence per event, independent of how albums are filed.
CREATE TABLE IF NOT EXISTS activity_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  scope_key VARCHAR(80) NOT NULL,
  name VARCHAR(200) NOT NULL,
  event_date DATE NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_activity_scope (scope_key, event_date, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Keep a removed section's ID. Losing a section must never widen it to a whole album.
CREATE TABLE IF NOT EXISTS activity_albums (
  event_id BIGINT UNSIGNED NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  section_id INT UNSIGNED NULL,
  detached TINYINT UNSIGNED NOT NULL DEFAULT 0,
  detached_by INT UNSIGNED NULL,
  PRIMARY KEY (event_id, project_id),
  KEY ix_activity_album (project_id, detached, event_id),
  CONSTRAINT fk_activity_album_event FOREIGN KEY (event_id) REFERENCES activity_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_activity_album_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activity_assets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  article_id BIGINT UNSIGNED NULL,
  revision_id BIGINT UNSIGNED NULL,
  channel VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  source_url VARCHAR(2048) NOT NULL,
  url_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  published_at DATE NULL,
  summary VARCHAR(1000) NOT NULL DEFAULT '',
  state ENUM('pending','linked','excluded') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_activity_asset_url (event_id, url_hash),
  UNIQUE KEY uq_activity_article (event_id, article_id),
  KEY ix_activity_state (event_id, state, id),
  CONSTRAINT fk_activity_asset_event FOREIGN KEY (event_id) REFERENCES activity_events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activity_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  actor_id INT UNSIGNED NOT NULL,
  project_id INT UNSIGNED NULL,
  section_id INT UNSIGNED NULL,
  asset_id BIGINT UNSIGNED NULL,
  action VARCHAR(24) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_activity_history (event_id, id),
  CONSTRAINT fk_activity_history_event FOREIGN KEY (event_id) REFERENCES activity_events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
