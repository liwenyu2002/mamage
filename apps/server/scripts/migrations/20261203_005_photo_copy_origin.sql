-- Copies keep their logical origin after the source record is removed.
-- An interrupted ALTER may already be committed without its migration receipt.
SET @ddl = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'photos' AND extra = ''
      AND column_name = 'copy_origin_id' AND column_type = 'int unsigned' AND is_nullable = 'YES' AND column_default IS NULL) = 1,
  'SELECT 1',
  'ALTER TABLE photos ADD COLUMN copy_origin_id INT UNSIGNED NULL'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
