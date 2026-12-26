// Read-only schema contract shared by migration, release and restore checks.
const videoPublications015 = '20261227_015_video_publications.sql';

const videoPublicationsShape = `
  SELECT CASE
    WHEN COUNT(*) = 0 THEN 'absent'
    WHEN MAX(t.TABLE_TYPE) = 'BASE TABLE' AND MAX(t.ENGINE) = 'InnoDB'
      AND SUBSTRING_INDEX(MAX(t.TABLE_COLLATION), '_', 1) = 'utf8mb4'
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'video_publications') = 6
      AND (SELECT COUNT(*) FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'video_publications' AND IS_NULLABLE = 'NO' AND (
          (COLUMN_NAME = 'project_id' AND COLUMN_TYPE = 'bigint unsigned' AND COLUMN_DEFAULT IS NULL AND EXTRA = '') OR
          (COLUMN_NAME = 'render_job_id' AND COLUMN_TYPE = 'bigint unsigned' AND COLUMN_DEFAULT = '0' AND EXTRA = '') OR
          (COLUMN_NAME = 'platform' AND COLUMN_TYPE = 'varchar(16)' AND COLLATION_NAME = 'ascii_bin' AND COLUMN_DEFAULT IS NULL AND EXTRA = '') OR
          (COLUMN_NAME = 'revision' AND COLUMN_TYPE = 'int unsigned' AND COLUMN_DEFAULT IS NULL AND EXTRA = '') OR
          (COLUMN_NAME = 'draft_json' AND COLUMN_TYPE = 'mediumtext' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLUMN_DEFAULT IS NULL AND EXTRA = '') OR
          (COLUMN_NAME = 'updated_at' AND COLUMN_TYPE = 'datetime(3)' AND LOWER(COLUMN_DEFAULT) = 'current_timestamp(3)'
            AND LOWER(EXTRA) = 'default_generated on update current_timestamp(3)'))) = 6
      AND (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'video_publications' AND NON_UNIQUE = 0) = 3
      AND (SELECT COUNT(*) FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'video_publications' AND INDEX_NAME = 'PRIMARY'
          AND NON_UNIQUE = 0 AND INDEX_TYPE = 'BTREE' AND SUB_PART IS NULL AND IS_VISIBLE = 'YES' AND COLLATION = 'A'
          AND ((SEQ_IN_INDEX = 1 AND COLUMN_NAME = 'project_id') OR (SEQ_IN_INDEX = 2 AND COLUMN_NAME = 'render_job_id')
            OR (SEQ_IN_INDEX = 3 AND COLUMN_NAME = 'platform'))) = 3
      AND (SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'video_publications' AND REFERENCED_TABLE_NAME IS NOT NULL) = 1
      AND EXISTS (
        SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k
        JOIN information_schema.REFERENTIAL_CONSTRAINTS r
          ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
        WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = 'video_publications' AND k.CONSTRAINT_NAME = 'fk_video_publications_project'
          AND k.COLUMN_NAME = 'project_id' AND k.REFERENCED_TABLE_SCHEMA = DATABASE()
          AND k.REFERENCED_TABLE_NAME = 'video_projects' AND k.REFERENCED_COLUMN_NAME = 'id'
          AND r.DELETE_RULE = 'CASCADE' AND r.UPDATE_RULE IN ('NO ACTION', 'RESTRICT')
      ) THEN 'compatible'
    ELSE 'incompatible' END AS shape
  FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'video_publications'
`;

const videoPublicationsState = `
  SELECT CASE
    WHEN shape = 'absent' AND receipt = 0 THEN 'not-installed'
    WHEN shape = 'compatible' AND receipt = 1 THEN 'verified'
    ELSE 'incomplete' END AS state
  FROM (${videoPublicationsShape}) metadata
  CROSS JOIN (SELECT COUNT(*) AS receipt FROM schema_migrations WHERE filename = '${videoPublications015}') ledger
`;

async function assertVideoPublicationsSchema(conn, { before = false } = {}) {
  const [[{ shape }]] = await conn.query(videoPublicationsShape);
  if (shape !== 'compatible' && !(before && shape === 'absent')) {
    throw Error('Incompatible migration schema: video_publications');
  }
}

module.exports = { videoPublications015, videoPublicationsState, assertVideoPublicationsSchema };
