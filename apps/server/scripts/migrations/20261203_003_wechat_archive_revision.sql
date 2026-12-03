-- An interrupted ALTER may already be committed without its migration receipt.
SET @ddl = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'wechat_compositions' AND extra = ''
      AND ((column_name = 'edit_revision' AND column_type = 'int unsigned' AND is_nullable = 'NO' AND column_default = '1')
       OR (column_name = 'preview_meta' AND column_type = 'json' AND is_nullable = 'YES' AND column_default IS NULL)
       OR (column_name = 'is_backup' AND column_type = 'tinyint(1)' AND is_nullable = 'YES' AND column_default IS NULL))) = 3,
  'SELECT 1',
  'ALTER TABLE wechat_compositions
  ADD COLUMN edit_revision INT UNSIGNED NOT NULL DEFAULT 1,
  ADD COLUMN preview_meta JSON NULL,
  ADD COLUMN is_backup BOOLEAN NULL'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
