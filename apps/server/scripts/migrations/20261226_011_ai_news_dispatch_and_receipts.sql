-- Drain all legacy AI workers before applying this migration and starting the new workers.
-- A running legacy job without a persisted result is treated as an uncertain dispatch.
CREATE TABLE IF NOT EXISTS ai_news_job_receipts (
  user_id BIGINT UNSIGNED NOT NULL,
  operation VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  organization_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  job_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, operation, request_key)
) ENGINE=InnoDB;

SET @news011_columns = CONCAT_WS(', ',
  IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
    AND table_name='ai_jobs' AND column_name='dispatch_started_at'), NULL, 'ADD COLUMN dispatch_started_at DATETIME NULL'),
  IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
    AND table_name='ai_jobs' AND column_name='failure_code'), NULL, 'ADD COLUMN failure_code VARCHAR(32) NULL')
);
SET @news011_sql = IF(@news011_columns='', 'DO 0', CONCAT('ALTER TABLE ai_jobs ', @news011_columns));
PREPARE news011_stmt FROM @news011_sql;
EXECUTE news011_stmt;
DEALLOCATE PREPARE news011_stmt;
