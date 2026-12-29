// Contracts for historical SQL whose deployed text must remain unchanged.
function column(type, { required = false, defaultValue = null, collation = null, extra = '' } = {}) {
  return { type, nullable: required ? 'NO' : 'YES', defaultValue, collation, extra };
}

const required = { required: true };
const asciiKey = { ...required, collation: 'ascii_bin' };
const bigId = column('bigint unsigned', required);
const intId = column('int unsigned');
const hash = column('char(64)', asciiKey);
const newsPublications017 = '20261227_017_news_publications.sql';
const libraryAudit018 = '20261229_018_library_transfer_audit.sql';
const optionalAscii = { collation: 'ascii_bin' };
const publicationScope = ['organization_id', 'unit_scope_id', 'personal_scope_id'];
const publicationText = { ...required, collation: 'utf8mb4_unicode_ci' };
const storedScope = expression => ({ ...column('int unsigned', { extra: 'STORED GENERATED' }), expression });

const contracts = {
  [libraryAudit018]: [
    { table: 'library_transfer_audit', columns: {
      request_id: column('char(36)', asciiKey),
      started_at: column('datetime(3)', required),
      finished_at: column('datetime(3)'),
      service_name: column('varchar(64)', optionalAscii),
      client_id: column('varchar(128)', optionalAscii),
      peer_ip: column('varchar(15)', optionalAscii),
      operation: column('varchar(24)', asciiKey),
      organization_id: intId, workspace_id: intId, album_id: intId, photo_id: intId,
      http_status: column('smallint unsigned'),
      outcome: column('varchar(16)', asciiKey),
      reason: column('varchar(32)', optionalAscii),
      bytes_sent: column('int unsigned', required),
      expected_bytes: column('bigint unsigned'),
      sha256: column('binary(32)'),
    }, key: ['request_id'], indexes: {
      ix_library_recent: ['started_at'],
      ix_library_photo: ['photo_id', 'started_at'],
      ix_library_service: ['service_name', 'started_at'],
      ix_library_org: ['organization_id', 'operation', 'started_at'],
    } },
  ],
  '20261226_009_ai_news_receipts_and_scope.sql': [
    { table: 'ai_job_batches', legacy: true, columns: {
      organization_id: intId,
      client_request_id: column('varchar(64)', { collation: 'ascii_bin' }),
      request_hash: column('char(64)', { collation: 'ascii_general_ci' }),
    }, key: ['user_id', 'client_request_id'], index: 'uq_ai_news_batch_receipt' },
    { table: 'ai_jobs', legacy: true, columns: {
      organization_id: intId,
      retry_count: column('int unsigned', { ...required, defaultValue: '0' }),
    } },
  ],
  '20261226_010_photo_upload_receipts.sql': [
    { table: 'photo_upload_receipts', columns: {
      scope_key: hash,
      request_hash: hash,
      lease_token: column('char(36)', { collation: 'ascii_bin' }),
      lease_until: column('datetime(6)'),
      photo_id: column('bigint unsigned'),
    }, key: ['scope_key'] },
  ],
  '20261226_011_ai_news_dispatch_and_receipts.sql': [
    { table: 'ai_news_job_receipts', columns: {
      user_id: bigId,
      operation: column('varchar(16)', asciiKey),
      request_key: column('varchar(64)', asciiKey),
      organization_id: column('int unsigned', required),
      unit_id: intId,
      request_hash: hash,
      job_id: bigId,
      created_at: column('datetime', { ...required, defaultValue: 'CURRENT_TIMESTAMP', extra: 'DEFAULT_GENERATED' }),
    }, key: ['user_id', 'operation', 'request_key'] },
    { table: 'ai_jobs', legacy: true, columns: {
      dispatch_started_at: column('datetime'),
      failure_code: { ...column('varchar(32)'), collation: undefined },
    } },
  ],
  '20261226_012_activity_article_images.sql': [
    { table: 'activity_article_archive_images', columns: {
      asset_id: bigId, image_key: hash, content_hash: hash, bytes: column('mediumblob', required),
    }, key: ['asset_id', 'image_key'], archiveForeignKey: true },
  ],
  [newsPublications017]: [
    { table: 'news_publications', columns: {
      id: column('bigint unsigned', { ...required, extra: 'auto_increment' }),
      organization_id: column('int unsigned', required),
      unit_id: intId,
      created_by: column('int unsigned', required),
      unit_scope_id: storedScope('coalesce(unit_id,0)'),
      personal_scope_id: storedScope('case when unit_id is null then created_by else 0 end'),
      platform: column('varchar(24)', asciiKey),
      title: column('varchar(160)', publicationText),
      body: column('mediumtext', publicationText),
      url: column('varchar(2048)', { ...publicationText, defaultValue: '' }),
      published_on: column('date'),
      content_hash: column('binary(32)', required),
      url_hash: column('binary(32)'),
      created_at: column('timestamp', { ...required, defaultValue: 'CURRENT_TIMESTAMP', extra: 'DEFAULT_GENERATED' }),
    }, key: ['id'], uniqueKeys: {
      uq_news_publication_content: [...publicationScope, 'content_hash'],
      uq_news_publication_url: [...publicationScope, 'url_hash'],
    }, indexes: {
      ix_news_publication_recent: [...publicationScope, 'id'],
      ix_news_publication_platform: [...publicationScope, 'platform', 'id'],
    } },
  ],
};

async function assertArchiveForeignKey(conn, table, fail) {
  const [rows] = await conn.query(`
    SELECT k.COLUMN_NAME AS name, k.REFERENCED_TABLE_NAME AS parentTable,
           k.REFERENCED_COLUMN_NAME AS parentColumn, k.REFERENCED_TABLE_SCHEMA = DATABASE() AS sameSchema,
           r.DELETE_RULE AS deleteRule, r.UPDATE_RULE AS updateRule
    FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      AND r.TABLE_NAME = k.TABLE_NAME
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? AND k.CONSTRAINT_NAME = 'fk_activity_archive_image'
  `, [table]);
  const [fk] = rows;
  if (rows.length !== 1 || fk.name !== 'asset_id' || fk.parentTable !== 'activity_article_archives'
      || fk.parentColumn !== 'asset_id' || Number(fk.sameSchema) !== 1 || fk.deleteRule !== 'CASCADE'
      || !['NO ACTION', 'RESTRICT'].includes(fk.updateRule)) fail(table + '.fk_activity_archive_image');
}

async function assertMigrationSchema(conn, filename, { before = false } = {}) {
  const definitions = contracts[filename];
  if (!definitions) return;
  const fail = object => { throw Error(`Incompatible migration schema: ${object}`); };
  for (const { table, legacy, columns, key, index = 'PRIMARY', uniqueKeys = {}, indexes = {}, archiveForeignKey } of definitions) {
    const [[actualTable]] = await conn.query(`
      SELECT TABLE_TYPE AS tableType, ENGINE AS engine FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    `, [table]);
    if (!actualTable && before && !legacy) continue;
    if (actualTable?.tableType !== 'BASE TABLE' || actualTable.engine !== 'InnoDB') fail(table);

    // 009 already checks existing column/index definitions before its first DDL.
    if (before && filename === '20261226_009_ai_news_receipts_and_scope.sql') continue;
    const [actualColumns] = await conn.query(`
      SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
             COLUMN_DEFAULT AS defaultValue, COLLATION_NAME AS collation, EXTRA AS extra,
             GENERATION_EXPRESSION AS expression
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    `, [table]);
    for (const [name, expected] of Object.entries(columns)) {
      let actual = actualColumns.find(c => c.name.toLowerCase() === name);
      if (!actual && before && legacy) continue;
      if (actual && expected.expression) {
        // MySQL quotes identifiers and wraps CASE and its predicate in parentheses.
        const expression = actual.expression?.toLowerCase().replace(/`/g, '').trim().replace(/\s+/g, ' ')
          .replace(/\s*,\s*/g, ',').replace(/^\((.*)\)$/, '$1').replace('(unit_id is null)', 'unit_id is null');
        actual = { ...actual, expression };
      }
      if (!actual || Object.entries(expected).some(([field, value]) => value !== undefined && actual[field] !== value)) {
        fail(table + '.' + name);
      }
    }
    if (!legacy && actualColumns.some(c => !Object.hasOwn(columns, c.name.toLowerCase()) && c.nullable === 'NO'
      && c.defaultValue === null && !/auto_increment|(?:VIRTUAL|STORED) GENERATED/.test(c.extra))) {
      fail(table + ' has an extra required column');
    }

    if (key) {
      const [keys] = await conn.query(`
        SELECT INDEX_NAME AS indexName, SEQ_IN_INDEX AS position, COLUMN_NAME AS name,
               NON_UNIQUE AS nonUnique, SUB_PART AS prefixLength, COLLATION AS direction,
               INDEX_TYPE AS type, IS_VISIBLE AS visible
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
        ORDER BY SEQ_IN_INDEX
      `, [table]);
      for (const [name, parts] of Object.entries({ [index]: key, ...uniqueKeys, ...indexes })) {
        const expected = keys.filter(k => k.indexName.toLowerCase() === name.toLowerCase());
        const nonUnique = Object.hasOwn(indexes, name) ? 1 : 0;
        if (expected.length !== parts.length || expected.some((k, i) => Number(k.position) !== i + 1
            || k.name?.toLowerCase() !== parts[i] || Number(k.nonUnique) !== nonUnique || k.prefixLength !== null
            || k.direction !== 'A' || k.type !== 'BTREE' || k.visible !== 'YES')) fail(table + '.' + name);
      }
      if (!legacy && keys.some(k => k.indexName !== 'PRIMARY' && Number(k.nonUnique) === 0
          && !Object.hasOwn(uniqueKeys, k.indexName.toLowerCase()))) {
        fail(table + ' has an extra unique key');
      }
    }
    if (archiveForeignKey) await assertArchiveForeignKey(conn, table, fail);
  }
}

module.exports = { assertMigrationSchema, schemaCheckedMigrations: Object.keys(contracts), newsPublications017, libraryAudit018 };
