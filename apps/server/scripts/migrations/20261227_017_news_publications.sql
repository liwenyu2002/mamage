CREATE TABLE IF NOT EXISTS news_publications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  organization_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  created_by INT UNSIGNED NOT NULL,
  -- NULL in a unique key would let duplicate personal snapshots through.
  unit_scope_id INT UNSIGNED GENERATED ALWAYS AS (COALESCE(unit_id, 0)) STORED,
  personal_scope_id INT UNSIGNED GENERATED ALWAYS AS (CASE WHEN unit_id IS NULL THEN created_by ELSE 0 END) STORED,
  platform VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  title VARCHAR(160) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  url VARCHAR(2048) NOT NULL DEFAULT '',
  published_on DATE NULL,
  content_hash BINARY(32) NOT NULL,
  url_hash BINARY(32) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_news_publication_content (organization_id, unit_scope_id, personal_scope_id, content_hash),
  UNIQUE KEY uq_news_publication_url (organization_id, unit_scope_id, personal_scope_id, url_hash),
  KEY ix_news_publication_recent (organization_id, unit_scope_id, personal_scope_id, id),
  KEY ix_news_publication_platform (organization_id, unit_scope_id, personal_scope_id, platform, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
