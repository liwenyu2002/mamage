-- Legacy URL caches do not prove what a version contained. Do not backfill them.
-- The bytes follow the reading copy and are deleted with it.
CREATE TABLE IF NOT EXISTS activity_article_archive_images (
  asset_id BIGINT UNSIGNED NOT NULL,
  image_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  content_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  bytes MEDIUMBLOB NOT NULL,
  PRIMARY KEY (asset_id,image_key),
  CONSTRAINT fk_activity_archive_image FOREIGN KEY (asset_id)
    REFERENCES activity_article_archives(asset_id) ON DELETE CASCADE
) ENGINE=InnoDB;
