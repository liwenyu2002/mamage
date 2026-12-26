-- One reading copy per reviewed asset. Only the server sees image source URLs.
CREATE TABLE IF NOT EXISTS activity_article_archives (
  asset_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  blocks JSON NOT NULL,
  plain_text MEDIUMTEXT NOT NULL,
  partial TINYINT UNSIGNED NOT NULL DEFAULT 0,
  saved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_activity_archive_asset FOREIGN KEY (asset_id) REFERENCES activity_assets(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The existing short, localized excerpt stays small for candidate ranking.
SET @ddl := IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='activity_intel_articles' AND COLUMN_NAME='original_text'),
  'SELECT 1',
  'ALTER TABLE activity_intel_articles ADD COLUMN original_text MEDIUMTEXT NULL'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
