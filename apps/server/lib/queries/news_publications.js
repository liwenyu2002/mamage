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
      // utf8mb4_unicode_ci treats distinct supplementary characters as equal.
      const collate = /[\u{10000}-\u{10ffff}]/u.test(q) ? ' COLLATE utf8mb4_0900_ai_ci' : '';
      conditions.push(`(INSTR(title${collate}, ?) > 0 OR INSTR(body${collate}, ?) > 0)`);
      params.push(q, q);
    }
  }
  let selection = `WHERE ${conditions.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`;
  if (!q && page > 1) {
    // Skip on the covering index. For a common platform MySQL can otherwise sort the whole workspace.
    const index = platform ? 'ix_news_publication_platform' : 'ix_news_publication_recent';
    selection = `JOIN (
       SELECT /*+ INDEX(news_publications ${index}) */ id FROM news_publications ${selection}
     ) AS page_ids USING (id) ORDER BY id DESC`;
  }
  const [rows] = await db.query(
    `SELECT ${columns}, SUBSTRING(body, 1, 120) AS excerpt FROM news_publications ${selection}`,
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
  const byContent = `SELECT id FROM news_publications WHERE ${scope} AND content_hash = ?`;
  const params = [...keys, contentHash(publication)];
  const [rows] = publication.url
    ? await db.query(
      `SELECT COALESCE((SELECT id FROM news_publications WHERE ${scope} AND url_hash = ?), (${byContent})) AS id`,
      [...keys, urlHash(publication.url), ...params])
    : await db.query(byContent, params);
  return rows[0]?.id == null ? null : Number(rows[0].id);
}

async function deletePublication(db, workspace, id) {
  const [result] = await db.query(
    `DELETE FROM news_publications WHERE ${scope} AND id = ? AND created_by = ?`,
    [...scopeValues(workspace), id, workspace.userId]);
  return result.affectedRows === 1;
}

module.exports = { PAGE_SIZE, listPublications, findPublication, insertPublication, findExistingPublicationId, deletePublication };
