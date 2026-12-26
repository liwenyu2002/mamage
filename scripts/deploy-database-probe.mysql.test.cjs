const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { mysqlFixtureOptions } = require('./verify-workspace-db.cjs');
const { readDatabaseState } = require('./deploy-kubernetes-remote.cjs');
const { videoPublications015 } = require('../apps/server/scripts/video-publications-schema.cjs');

const server = path.resolve(__dirname, '../apps/server');
const load = createRequire(path.join(server, 'package.json'));

test('release probe executes its exact SQL as a fixture account on isolated MySQL', async t => {
  const options = mysqlFixtureOptions();
  const connection = await load('mysql2/promise').createConnection(options);
  t.after(() => connection.end());
  const filename = '20261226_013_fixture.sql';
  await connection.query('CREATE TABLE schema_migrations (filename VARCHAR(255) NOT NULL PRIMARY KEY)');
  await connection.query('INSERT INTO schema_migrations VALUES (?)', [filename]);
  const [[{ uuid }]] = await connection.query('SELECT @@server_uuid AS uuid');
  const pod = {metadata:{name:'fixture-api', uid:'fixture-uid'}};
  const probe = (...args) => {
    if (args[0] === 'get') return JSON.stringify(pod);
    assert.deepEqual(args.slice(0,7), ['exec','pod/fixture-api','-c','api','--','node','-e']);
    return execFileSync(process.execPath, ['-e', args[7]], {cwd:server, encoding:'utf8', timeout:10000});
  };
  const state = readDatabaseState(probe, pod);
  assert.deepEqual(state, { target:{host:options.host, port:options.port, database:options.database},
    serverUuid:uuid, applied:[filename] });
  await connection.query('INSERT INTO schema_migrations VALUES (?)', [videoPublications015]);
  assert.throws(() => readDatabaseState(probe, pod), error => /VIDEO_PUBLICATIONS_SCHEMA_UNVERIFIED/.test(error.stderr));
});
