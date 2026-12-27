const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');
const express = require('express');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { syncFolderShares } = require('../lib/folder_shares');

function load(file, overrides) {
  const module = { exports: {} };
  const actual = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, Buffer, console,
    require: key => Object.hasOwn(overrides, key) ? overrides[key] : actual(key) }, { filename: file });
  return module.exports;
}

test('public folder snapshots preserve live grants and allow concurrent writes', async () => {
  const pool = mysql.createPool({ ...mysqlFixtureOptions(), connectionLimit: 4 });
  let server;
  try {
    await pool.query(`CREATE TABLE organizations(id INT PRIMARY KEY, name VARCHAR(80));
      CREATE TABLE users(id INT PRIMARY KEY, name VARCHAR(80));
      CREATE TABLE projects(id INT PRIMARY KEY, name VARCHAR(80), organization_id INT, unit_id INT, restricted_to_user_id INT);
      CREATE TABLE share_links(id INT PRIMARY KEY, code VARCHAR(48), share_type VARCHAR(20), project_id INT, created_by INT,
        organization_id INT, unit_id INT, sync_mode VARCHAR(20), folder_share_id INT, created_at DATETIME, expires_at DATETIME, revoked_at DATETIME);
      CREATE TABLE folder_shares(id INT PRIMARY KEY, organization_id INT, source_unit_id INT, source_folder_id VARCHAR(80),
        folder_name VARCHAR(80), mode VARCHAR(20), target_unit_id INT, target_user_id INT, created_by INT, expires_at DATETIME, revoked_at DATETIME);
      CREATE TABLE internal_shares(id INT AUTO_INCREMENT PRIMARY KEY, organization_id INT, source_unit_id INT, target_unit_id INT,
        target_user_id INT, share_type VARCHAR(20), mode VARCHAR(20), project_id INT, created_by INT, expires_at DATETIME, folder_share_id INT, revoked_at DATETIME);
      CREATE TABLE album_desktop_workspaces(organization_id INT, unit_key INT, state JSON, PRIMARY KEY (organization_id, unit_key));
      CREATE TABLE photos(id INT PRIMARY KEY, project_id INT, organization_id INT, unit_id INT, thumb_url VARCHAR(80),
        title VARCHAR(80), description TEXT, tags JSON, type VARCHAR(20), url VARCHAR(80), public_download_url VARCHAR(80),
        playback_url VARCHAR(80), created_at DATETIME DEFAULT CURRENT_TIMESTAMP, timeline_section_id INT);
      CREATE TABLE project_timeline_sections(id INT PRIMARY KEY, name VARCHAR(80));
      CREATE TABLE share_link_items(share_id INT, photo_id INT, PRIMARY KEY (share_id, photo_id));
      INSERT INTO organizations VALUES (2, 'Fixture college');
      INSERT INTO users VALUES (7, 'Fixture editor');
      INSERT INTO projects VALUES (76,'Existing',2,1,NULL),(77,'New',2,1,NULL),(78,'Sibling',2,1,NULL);
      INSERT INTO folder_shares VALUES (1,2,1,'root','Root','public',NULL,NULL,7,'2099-01-01',NULL);
      INSERT INTO share_links VALUES (1,'fixture','folder',NULL,7,2,1,'approval',1,NOW(),'2099-01-01',NULL);
      INSERT INTO internal_shares (organization_id,source_unit_id,project_id,folder_share_id) VALUES (2,1,76,1);
      INSERT INTO photos (id,project_id,organization_id,unit_id,thumb_url)
        VALUES (101,76,2,1,'old.jpg'),(102,77,2,1,'new.jpg'),(103,78,2,1,'outside.jpg'),(104,77,2,1,'pending.jpg');
      INSERT INTO share_link_items VALUES (1,101),(1,102),(1,103);`);
    const groups = [{ id: 'root', name: 'Root', parentId: null, projectIds: [76] },
      { id: 'child', name: 'Child', parentId: 'root', projectIds: [] },
      { id: 'outside', name: 'Outside', parentId: null, projectIds: [78] }];
    await pool.query('INSERT INTO album_desktop_workspaces VALUES (2,1,?)', [JSON.stringify({ groups })]);

    let afterQuery;
    const instrument = db => async (sql, params) => {
      const result = await db.query(sql, params);
      await afterQuery?.(sql);
      return result;
    };
    const reader = {
      query: instrument(pool),
      async getConnection() {
        const conn = await pool.getConnection();
        try {
          // The application must choose its own snapshot isolation on any session.
          await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        } catch (error) {
          conn.release();
          throw error;
        }
        return { query: instrument(conn), beginTransaction: () => conn.beginTransaction(),
          commit: () => conn.commit(), rollback: () => conn.rollback(), release: () => conn.release(), destroy: () => conn.destroy() };
      },
    };
    const media = { buildMediaUrl: src => src || null, publicPhotoMedia: () => ({}) };
    const folderModule = load(require.resolve('../lib/public_folder_share'), { './media_access': media });
    const router = load(require.resolve('../routes/share'), {
      '../db': { pool: reader }, '../lib/public_folder_share': folderModule, '../lib/media_access': media,
      '../lib/public_share_download': { registerPublicShareDownload() {} },
      '../lib/workspace_access': {}, '../lib/permissions': { requirePermission: () => (_req, _res, next) => next() },
    });
    const app = express();
    app.use('/share', router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const get = (suffix = '') => fetch('http://127.0.0.1:' + server.address().port + '/share/fixture' + suffix, {
      signal: AbortSignal.timeout(5000),
    });
    const albums = response => response.folder.albums.map(({ id, groups, count, image }) => [id, groups, count, image]).sort();

    afterQuery = async sql => {
      if (!sql.includes('SELECT state FROM album_desktop_workspaces')) return;
      afterQuery = null;
      const writer = await pool.getConnection();
      try {
        await writer.query('SET SESSION innodb_lock_wait_timeout = 1');
        await writer.beginTransaction();
        groups[1].projectIds.push(77);
        await writer.query('UPDATE album_desktop_workspaces SET state = ? WHERE organization_id = 2 AND unit_key = 1', [JSON.stringify({ groups })]);
        await syncFolderShares(writer, 2, 1, groups);
        await writer.commit();
      } finally {
        await writer.rollback();
        writer.release();
      }
    };
    const first = await get();
    assert.equal(first.status, 200, 'writer must commit while the reader is paused');
    assert.deepEqual(albums(await first.json()), [[76, ['root'], 1, 'old.jpg']], 'current request keeps the pre-write snapshot');
    assert.deepEqual(albums(await (await get()).json()), [[76, ['root'], 1, 'old.jpg'], [77, ['child'], 1, 'new.jpg']]);

    await pool.query('INSERT INTO internal_shares (organization_id,source_unit_id,project_id,folder_share_id) VALUES (2,1,78,1)');
    assert.deepEqual(albums(await (await get()).json()), [[76, ['root'], 1, 'old.jpg'], [77, ['child'], 1, 'new.jpg']]);
    assert.equal((await get('?projectId=78')).status, 404);

    afterQuery = async sql => {
      if (!sql.includes('SELECT p.id, p.name FROM projects')) return;
      afterQuery = null;
      await pool.query('UPDATE internal_shares SET revoked_at = NOW() WHERE project_id = 77');
    };
    const album = await get('?projectId=77');
    assert.equal(album.status, 200);
    assert.deepEqual((await album.json()).photos.map(photo => photo.id), [102],
      'album and approved photo listing use the same snapshot');
    assert.equal((await get('?projectId=77')).status, 404);

    afterQuery = async sql => {
      if (!sql.includes('SELECT state FROM album_desktop_workspaces')) return;
      afterQuery = null;
      await pool.query('UPDATE share_links SET revoked_at = NOW() WHERE id = 1');
    };
    assert.equal((await get()).status, 200, 'in-flight request sees the same committed share as its content');
    assert.equal((await get()).status, 410, 'the next request sees revocation');

    await pool.query('UPDATE share_links SET revoked_at = NULL WHERE id = 1');
    afterQuery = async sql => {
      if (!sql.includes('WHERE s.code = ?')) return;
      afterQuery = null;
      await pool.query('UPDATE share_links SET revoked_at = NOW() WHERE id = 1');
    };
    assert.equal((await get()).status, 410, 'the initial link lookup cannot bypass revocation before the snapshot');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.end();
  }
});
