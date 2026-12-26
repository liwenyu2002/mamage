-- Pause old news writers during migration and rollout. Apply after the media
-- matrix and unit migrations, before starting the new API/workers.
-- Historical rows without verifiable original unit scope stay unassigned.
-- MySQL commits ALTERs before the runner records the migration. Check existing
-- definitions before making any changes, then add only the missing objects.

SELECT
  COALESCE(MAX(CASE WHEN table_name = 'ai_job_batches' AND column_name = 'organization_id' THEN
    IF(column_type = 'int unsigned' AND is_nullable = 'YES' AND column_default IS NULL AND extra = '', 1, -1) END), 0),
  COALESCE(MAX(CASE WHEN table_name = 'ai_job_batches' AND column_name = 'client_request_id' THEN
    IF(column_type = 'varchar(64)' AND character_set_name = 'ascii' AND collation_name = 'ascii_bin'
      AND is_nullable = 'YES' AND column_default IS NULL AND extra = '', 1, -1) END), 0),
  COALESCE(MAX(CASE WHEN table_name = 'ai_job_batches' AND column_name = 'request_hash' THEN
    IF(column_type = 'char(64)' AND character_set_name = 'ascii' AND collation_name = 'ascii_general_ci'
      AND is_nullable = 'YES' AND column_default IS NULL AND extra = '', 1, -1) END), 0),
  COALESCE(MAX(CASE WHEN table_name = 'ai_jobs' AND column_name = 'organization_id' THEN
    IF(column_type = 'int unsigned' AND is_nullable = 'YES' AND column_default IS NULL AND extra = '', 1, -1) END), 0),
  COALESCE(MAX(CASE WHEN table_name = 'ai_jobs' AND column_name = 'retry_count' THEN
    IF(column_type = 'int unsigned' AND is_nullable = 'NO' AND column_default = '0' AND extra = '', 1, -1) END), 0)
INTO @news009_batch_org, @news009_request_id, @news009_request_hash, @news009_job_org, @news009_retry
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name IN ('ai_job_batches', 'ai_jobs');

SELECT CASE
  WHEN COUNT(*) = 0 THEN 0
  WHEN COUNT(*) = 2 AND SUM(
    non_unique = 0 AND index_type = 'BTREE' AND is_visible = 'YES' AND sub_part IS NULL AND collation = 'A'
    AND ((seq_in_index = 1 AND column_name = 'user_id') OR (seq_in_index = 2 AND column_name = 'client_request_id'))
  ) = 2 THEN 1
  ELSE -1
END INTO @news009_receipt_index
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'ai_job_batches' AND index_name = 'uq_ai_news_batch_receipt';

-- Use an explicit failing statement on drift. PREPARE cannot run SIGNAL.
SET @news009_statement = CASE
  WHEN @news009_batch_org = -1 THEN 'SELECT `009_incompatible_ai_job_batches_organization_id`'
  WHEN @news009_request_id = -1 THEN 'SELECT `009_incompatible_ai_job_batches_client_request_id`'
  WHEN @news009_request_hash = -1 THEN 'SELECT `009_incompatible_ai_job_batches_request_hash`'
  WHEN @news009_job_org = -1 THEN 'SELECT `009_incompatible_ai_jobs_organization_id`'
  WHEN @news009_retry = -1 THEN 'SELECT `009_incompatible_ai_jobs_retry_count`'
  WHEN @news009_receipt_index = -1 THEN 'SELECT `009_incompatible_uq_ai_news_batch_receipt`'
  ELSE 'DO 0'
END;
PREPARE news009_stmt FROM @news009_statement;
EXECUTE news009_stmt;
DEALLOCATE PREPARE news009_stmt;

SET @news009_batch_ddl = CONCAT_WS(', ',
  IF(@news009_batch_org = 0, 'ADD COLUMN organization_id INT UNSIGNED NULL', NULL),
  IF(@news009_request_id = 0, 'ADD COLUMN client_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL', NULL),
  IF(@news009_request_hash = 0, 'ADD COLUMN request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NULL', NULL),
  IF(@news009_receipt_index = 0, 'ADD UNIQUE KEY uq_ai_news_batch_receipt (user_id, client_request_id)', NULL)
);
SET @news009_statement = IF(@news009_batch_ddl = '', 'DO 0', CONCAT('ALTER TABLE ai_job_batches ', @news009_batch_ddl));
PREPARE news009_stmt FROM @news009_statement;
EXECUTE news009_stmt;
DEALLOCATE PREPARE news009_stmt;

SET @news009_job_ddl = CONCAT_WS(', ',
  IF(@news009_job_org = 0, 'ADD COLUMN organization_id INT UNSIGNED NULL', NULL),
  IF(@news009_retry = 0, 'ADD COLUMN retry_count INT UNSIGNED NOT NULL DEFAULT 0', NULL)
);
SET @news009_statement = IF(@news009_job_ddl = '', 'DO 0', CONCAT('ALTER TABLE ai_jobs ', @news009_job_ddl));
PREPARE news009_stmt FROM @news009_statement;
EXECUTE news009_stmt;
DEALLOCATE PREPARE news009_stmt;

-- Complete both backfills in the same transaction, including on a retry after DDL.
START TRANSACTION;

-- Reject a saved scope that contradicts a still-identifiable unit before either update.
SET @news009_statement = CASE
  WHEN EXISTS (
    SELECT 1 FROM ai_job_batches b JOIN organization_units u ON u.id = b.unit_id
    WHERE b.organization_id IS NOT NULL AND b.organization_id <> u.organization_id
  ) THEN 'SELECT `009_conflicting_ai_job_batches_organization_id`'
  WHEN EXISTS (
    SELECT 1 FROM ai_jobs j JOIN organization_units u ON u.id = j.unit_id
    WHERE j.organization_id IS NOT NULL AND j.organization_id <> u.organization_id
  ) THEN 'SELECT `009_conflicting_ai_jobs_organization_id`'
  ELSE 'DO 0'
END;
PREPARE news009_stmt FROM @news009_statement;
EXECUTE news009_stmt;
DEALLOCATE PREPARE news009_stmt;

-- The owner's current organization does not establish ownership of old jobs.
UPDATE ai_job_batches b JOIN organization_units u ON u.id = b.unit_id
SET b.organization_id = u.organization_id
WHERE b.organization_id IS NULL;

UPDATE ai_jobs j JOIN organization_units u ON u.id = j.unit_id
SET j.organization_id = u.organization_id
WHERE j.organization_id IS NULL;

COMMIT;
