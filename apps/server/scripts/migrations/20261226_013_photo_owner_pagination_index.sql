-- Keep the existing album-order indexes for callers without a photographer filter.
-- Reuse a visible equivalent prefix, including a wider index with the same leading
-- columns. The three equality columns can appear in any order before the cursor keys.
SELECT COUNT(*), COALESCE(MAX(index_name = 'idx_photos_org_project_photographer_created_id'), 0)
INTO @photo_page_013_compatible, @photo_page_013_named
FROM (
  SELECT index_name
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'photos'
    AND seq_in_index <= 5 AND index_type = 'BTREE' AND is_visible = 'YES'
    AND sub_part IS NULL AND collation = 'A'
  GROUP BY index_name
  HAVING COUNT(DISTINCT CASE WHEN seq_in_index <= 3
           AND column_name IN ('organization_id', 'project_id', 'photographer_id') THEN column_name END) = 3
    AND SUM((seq_in_index = 4 AND column_name = 'created_at') OR
            (seq_in_index = 5 AND column_name = 'id')) = 2
) AS compatible_indexes;

SET @photo_page_013_ddl = CASE
  WHEN @photo_page_013_named = 0 AND EXISTS (
    SELECT 1 FROM information_schema.statistics
    WHERE table_schema = DATABASE() AND table_name = 'photos'
      AND index_name = 'idx_photos_org_project_photographer_created_id'
  ) THEN 'SELECT `013_incompatible_photo_owner_pagination_index`'
  WHEN @photo_page_013_compatible > 0 THEN 'DO 0'
  ELSE 'ALTER TABLE photos ADD INDEX idx_photos_org_project_photographer_created_id (organization_id, project_id, photographer_id, created_at, id), ALGORITHM=INPLACE, LOCK=NONE'
END;

-- InnoDB can build a secondary index while allowing reads and writes. Fail rather
-- than wait long for the metadata lock or fall back to a blocking table copy.
SET @photo_page_013_lock_wait = @@SESSION.lock_wait_timeout;
SET SESSION lock_wait_timeout = CAST(LEAST(@photo_page_013_lock_wait, 5) AS UNSIGNED);
PREPARE photo_page_013_stmt FROM @photo_page_013_ddl;
EXECUTE photo_page_013_stmt;
DEALLOCATE PREPARE photo_page_013_stmt;
SET SESSION lock_wait_timeout = CAST(@photo_page_013_lock_wait AS UNSIGNED);
