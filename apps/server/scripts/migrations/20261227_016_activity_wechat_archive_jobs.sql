-- State belongs to one approval. A newly approved edition gets a fresh attempt.
CREATE TABLE IF NOT EXISTS activity_wechat_archive_jobs (
  asset_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  approval_id BIGINT UNSIGNED NOT NULL,
  attempts INT UNSIGNED NOT NULL,
  state VARCHAR(16) NOT NULL,
  last_code VARCHAR(48) NOT NULL,
  next_run BIGINT UNSIGNED NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_wechat_archive_backoff (state,next_run),
  CONSTRAINT fk_wechat_archive_job FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
