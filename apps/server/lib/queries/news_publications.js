const { createHash } = require('node:crypto');

const PAGE_SIZE = 12;
const columns = 'id, created_by, platform, title, url, CAST(published_on AS CHAR) AS publishedOn';
const scope = 'organization_id = ? AND unit_scope_id = ? AND personal_scope_id = ?';
const scopeValues = ({ orgId, unitId, userId }) => [orgId, unitId ?? 0, unitId == null ? userId : 0];
const hash = text => createHash('sha256').update(text).digest();
const urlHash = url => hash(new URL(url).href);
const contentHash = ({ platform, title, body }) => hash(JSON.stringify([platform, title, body]));

async function listPublications(db, workspace, { q, platform, page }) {
  const conditions = [scope];
  const params = scopeValues(workspace);
  if (platform) {
    conditions.push('platform = ?');
    params.push(platform);
  }
  if (q) {
    if (/^https?:\/\//i.test(q)) {
      conditions.push('url_hash = ?');
      params.push(urlHash(q));
    } else {
      conditions.push('(INSTR(title, ?) > 0 OR INSTR(body, ?) > 0)');
      params.push(q, q);
    }
  }
  const [rows] = await db.query(
    `SELECT ${columns}, SUBSTRING(body, 1, 120) AS excerpt FROM news_publications
     WHERE ${conditions.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE]);
  return { items: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
}

async function findPublication(db, workspace, id) {
  const [rows] = await db.query(
    `SELECT ${columns}, body FROM news_publications WHERE ${scope} AND id = ?`,
    [...scopeValues(workspace), id]);
  return rows[0] ?? null;
}

async function insertPublication(db, { orgId, unitId, userId }, { platform, title, body, url, publishedOn }) {
  const [result] = await db.query(
    `INSERT INTO news_publications
     (organization_id, unit_id, created_by, platform, title, body, url, published_on, content_hash, url_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [orgId, unitId, userId, platform, title, body, url, publishedOn || null,
      contentHash({ platform, title, body }), url ? urlHash(url) : null]);
  return result.insertId;
}

// On concurrent/duplicate submissions, direct the editor to the copy visible
// in this workspace. Prefer the actual public link if two different rows match.
async function findExistingPublicationId(db, workspace, publication) {
  const keys = scopeValues(workspace);
  if (publication.url) {
    const [rows] = await db.query(
      `SELECT id FROM news_publications WHERE ${scope} AND url_hash = ? LIMIT 1`,
      [...keys, urlHash(publication.url)]);
    if (rows.length) return Number(rows[0].id);
  }
  const [rows] = await db.query(
    `SELECT id FROM news_publications WHERE ${scope} AND content_hash = ? LIMIT 1`,
    [...keys, contentHash(publication)]);
  return rows.length ? Number(rows[0].id) : null;
}

async function deletePublication(db, workspace, id) {
  const [result] = await db.query(
    `DELETE FROM news_publications WHERE ${scope} AND id = ? AND created_by = ?`,
    [...scopeValues(workspace), id, workspace.userId]);
  return result.affectedRows === 1;
}

module.exports = { PAGE_SIZE, listPublications, findPublication, insertPublication, findExistingPublicationId, deletePublication };
