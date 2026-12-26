-- event_id=0 is an album without an assigned event. All timestamps here are Unix milliseconds.
CREATE TABLE IF NOT EXISTS activity_web_polls (
  scope_key VARCHAR(80) NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  event_id BIGINT UNSIGNED NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  next_run BIGINT UNSIGNED NOT NULL,
  last_success BIGINT UNSIGNED NOT NULL DEFAULT 0,
  last_novel BIGINT UNSIGNED NOT NULL DEFAULT 0,
  last_photo BIGINT UNSIGNED NOT NULL DEFAULT 0,
  round_no INT UNSIGNED NOT NULL DEFAULT 0,
  failures INT UNSIGNED NOT NULL DEFAULT 0,
  quota_day DATE NOT NULL,
  quota_used INT UNSIGNED NOT NULL,
  PRIMARY KEY (scope_key,project_id,event_id),
  KEY ix_web_due (scope_key,next_run),
  CONSTRAINT fk_activity_web_album FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Discovery alone cannot insert an activity asset. Only the existing editor review flow can do so.
CREATE TABLE IF NOT EXISTS activity_web_candidates (
  candidate_key CHAR(64) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  scope_key VARCHAR(80) NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  event_id BIGINT UNSIGNED NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  title VARCHAR(255) NOT NULL,
  source_url VARCHAR(2048) NOT NULL,
  published_at DATE NULL,
  -- An exact excerpt, re-checked when presenting the recommendation.
  reason VARCHAR(255) NOT NULL,
  plain_text MEDIUMTEXT NOT NULL,
  blocks JSON NOT NULL,
  partial TINYINT UNSIGNED NOT NULL,
  discovered_at BIGINT UNSIGNED NOT NULL,
  KEY ix_web_album (scope_key,project_id,event_id,discovered_at),
  CONSTRAINT fk_activity_web_candidate_album FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activity_web_reviews (
  asset_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  candidate_key CHAR(64) CHARACTER SET ascii NOT NULL,
  CONSTRAINT fk_activity_web_review_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE,
  CONSTRAINT fk_activity_web_review_source FOREIGN KEY (candidate_key) REFERENCES activity_web_candidates(candidate_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
