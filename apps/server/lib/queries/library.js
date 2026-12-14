const { originalSourceWhere } = require('./college_window');
const { RESTRICTED_TAGS, ANONYMIZED_TAGS } = require('../college_window_policy');

async function workspaces(db, grant, { after = 0, limit, workspaceId }) {
  if (workspaceId && grant !== '*' && !grant.has(workspaceId)) return [];
  const ids = workspaceId ? [workspaceId] : grant === '*' ? null : [...grant];
  const [rows] = await db.query(
    `SELECT u.id, u.name, o.id AS organizationId, o.name AS organizationName
     FROM organization_units u JOIN organizations o ON o.id=u.organization_id
     WHERE u.archived_at IS NULL AND u.id > ? ${ids ? 'AND u.id IN (?)' : ''}
     ORDER BY u.id LIMIT ?`, [after, ...(ids ? [ids] : []), limit]);
  return rows;
}

const pendingRedaction = '需脱敏|需要脱敏|待脱敏|需打码|需要打码|待打码';
const albumTags = `COALESCE(pr.tags, '') NOT REGEXP '${RESTRICTED_TAGS}|${ANONYMIZED_TAGS}|${pendingRedaction}'`;

async function albums(db, scope, { after = 0, limit, albumId }) {
  const [rows] = await db.query(
    `SELECT pr.id, pr.name, CAST(pr.event_date AS CHAR) AS eventDate, pr.description
     FROM projects pr JOIN organization_units ou ON ou.id=pr.unit_id AND ou.organization_id=pr.organization_id
     WHERE pr.organization_id=? AND pr.unit_id=? AND ou.archived_at IS NULL
       AND pr.restricted_to_user_id IS NULL AND ${albumTags}
       AND pr.id > ? ${albumId ? 'AND pr.id=?' : ''}
     ORDER BY pr.id LIMIT ?`, [scope.orgId, scope.unitId, after, ...(albumId ? [albumId] : []), limit]);
  return rows;
}

// Listing, keyword matches, detail and file reads use exactly the same source predicate.
// LOCATE treats '%' and '_' literally. A term may match either album or photo text.
async function photos(db, scope, { after = 0, limit, albumId, photoId, terms = [] }) {
  const source = originalSourceWhere(scope);
  const text = "CONCAT_WS(' ',pr.name,pr.description,pr.tags,p.title,p.description,CAST(p.tags AS CHAR CHARACTER SET utf8mb4))";
  const [rows] = await db.query(
    `SELECT /*+ MAX_EXECUTION_TIME(5000) */ p.id, p.project_id AS albumId, pr.name AS albumName,
       p.title, p.description, p.tags, CAST(p.capture_time AS CHAR) AS captureDate, p.url AS sourceKey
     FROM photos p LEFT JOIN projects pr ON pr.id=p.project_id
     WHERE ${source.sql} AND ${albumTags} AND p.id > ?
       AND COALESCE(CAST(p.tags AS CHAR CHARACTER SET utf8mb4), '') NOT REGEXP '${pendingRedaction}'
       ${photoId ? 'AND p.id=?' : ''} ${albumId ? 'AND p.project_id=?' : ''}
       ${terms.map(() => 'AND LOCATE(?, ' + text + ') > 0').join(' ')}
     ORDER BY p.id LIMIT ?`,
    [...source.params, after, ...(photoId ? [photoId] : []), ...(albumId ? [albumId] : []), ...terms, limit]);
  return rows;
}
module.exports = { workspaces, albums, photos };
