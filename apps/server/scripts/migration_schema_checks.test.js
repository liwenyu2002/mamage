const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assertMigrationSchema, schemaCheckedMigrations, newsPublications017 } = require('./migration_schema_checks');

function publicationMetadata() {
  const text = 'utf8mb4_unicode_ci';
  const columns = [
    ['id', 'bigint unsigned', 'NO', null, 'auto_increment'],
    ['organization_id', 'int unsigned'], ['unit_id', 'int unsigned', 'YES'], ['created_by', 'int unsigned'],
    ['unit_scope_id', 'int unsigned', 'YES', null, 'STORED GENERATED', null, 'coalesce(`unit_id`,0)'],
    ['personal_scope_id', 'int unsigned', 'YES', null, 'STORED GENERATED', null,
      '(case when (`unit_id` is null) then `created_by` else 0 end)'],
    ['platform', 'varchar(24)', 'NO', 'ascii_bin'], ['title', 'varchar(160)', 'NO', text],
    ['body', 'mediumtext', 'NO', text], ['url', 'varchar(2048)', 'NO', text, '', ''],
    ['published_on', 'date', 'YES'], ['content_hash', 'binary(32)'], ['url_hash', 'binary(32)', 'YES'],
    ['created_at', 'timestamp', 'NO', null, 'DEFAULT_GENERATED', 'CURRENT_TIMESTAMP'],
  ].map(([name, type, nullable = 'NO', collation = null, extra = '', defaultValue = null, expression = '']) =>
    ({ name, type, nullable, collation, extra, defaultValue, expression }));
  const scope = ['organization_id', 'unit_scope_id', 'personal_scope_id'];
  const keys = Object.entries({
    PRIMARY: ['id'],
    uq_news_publication_content: [...scope, 'content_hash'],
    uq_news_publication_url: [...scope, 'url_hash'],
    ix_news_publication_recent: [...scope, 'id'],
    ix_news_publication_platform: [...scope, 'platform', 'id'],
  }).flatMap(([indexName, parts]) => parts.map((name, i) => ({
    indexName, name, position: i + 1, nonUnique: Number(indexName.startsWith('ix_')),
    prefixLength: null, direction: 'A', type: 'BTREE', visible: 'YES',
  })));
  return metadata('news_publications', columns, keys);
}

function metadata(table, columns, keys) {
  return { columns, keys, async query(sql, params) {
    assert.deepEqual(params, [table]);
    if (sql.includes('information_schema.TABLES')) return [[{ tableType: 'BASE TABLE', engine: 'InnoDB' }]];
    if (sql.includes('information_schema.COLUMNS')) return [columns];
    if (sql.includes('information_schema.STATISTICS')) return [keys];
    assert.fail('Unexpected metadata query');
  } };
}

test('010 still rejects a second unique key even with its required primary key intact', async () => {
  const hash = { type: 'char(64)', nullable: 'NO', collation: 'ascii_bin' };
  const columns = [
    { name: 'scope_key', ...hash }, { name: 'request_hash', ...hash },
    { name: 'lease_token', type: 'char(36)', collation: 'ascii_bin' },
    { name: 'lease_until', type: 'datetime(6)' }, { name: 'photo_id', type: 'bigint unsigned' },
  ].map(c => ({ nullable: 'YES', collation: null, extra: '', defaultValue: null, ...c }));
  const primary = { indexName: 'PRIMARY', name: 'scope_key', position: 1, nonUnique: 0,
    prefixLength: null, direction: 'A', type: 'BTREE', visible: 'YES' };
  const db = metadata('photo_upload_receipts', columns, [primary]);
  const filename = '20261226_010_photo_upload_receipts.sql';
  await assertMigrationSchema(db, filename);
  db.keys.push({ ...primary, indexName: 'unexpected_unique', name: 'request_hash' });
  await assert.rejects(assertMigrationSchema(db, filename), /extra unique key/);
});

test('017 allows an absent table only before migration and verifies compatible receipt recovery', async () => {
  assert.ok(schemaCheckedMigrations.includes('20261227_017_news_publications.sql'));
  const missing = { query: async () => [[]] };
  await assertMigrationSchema(missing, newsPublications017, { before: true });
  await assert.rejects(assertMigrationSchema(missing, newsPublications017), /news_publications/);
  for (const before of [true, false]) await assertMigrationSchema(publicationMetadata(), newsPublications017, { before });
});

test('017 rejects drift before issuing a receipt and during subsequent verification', async () => {
  for (const [name, change] of [
    ['unit_scope_id', { expression: 'coalesce(unit_id,1)' }],
    ['personal_scope_id', { expression: '(case when (unit_id is not null) then created_by else 0 end)' }],
    ['unit_scope_id', { extra: 'VIRTUAL GENERATED' }],
    ['url_hash', { nullable: 'NO' }], ['content_hash', { type: 'binary(16)' }],
    ['platform', { collation: 'ascii_general_ci' }],
    ['PRIMARY', { name: 'created_by' }],
    ['uq_news_publication_content', { nonUnique: 1 }],
    ['uq_news_publication_url', { name: 'unit_id' }],
    ['ix_news_publication_recent', { visible: 'NO' }],
    ['ix_news_publication_platform', { indexName: 'missing' }],
  ]) {
    const db = publicationMetadata();
    Object.assign(db.columns.find(c => c.name === name) || db.keys.find(k => k.indexName === name), change);
    for (const before of [true, false]) {
      await assert.rejects(assertMigrationSchema(db, newsPublications017, { before }),
        { message: 'Incompatible migration schema: news_publications.' + name });
    }
  }
  const db = publicationMetadata();
  db.keys.push({ ...db.keys[0], indexName: 'unexpected_unique' });
  await assert.rejects(assertMigrationSchema(db, newsPublications017), /extra unique key/);
});
