-- An interrupted ALTER may already be committed without its migration receipt.
SET @ddl = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'photos' AND extra = ''
      AND column_name IN ('description_source','tags_source')
      AND CAST(column_type AS BINARY) = 'enum(''ai'',''editor'')' AND is_nullable = 'YES' AND column_default IS NULL) = 2,
  'SELECT 1',
  'ALTER TABLE photos
  ADD COLUMN description_source ENUM(''ai'', ''editor'') NULL,
  ADD COLUMN tags_source ENUM(''ai'', ''editor'') NULL'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
