// Sent via stdin to the existing API container. No files or changes on the server.
// Emit only the current workspace's native, unrestricted album data and bounded thumbnails.
async function exportWorkspace({ userId, unitId, projectId, articleId }) {
  const { once } = require('node:events');
  const { pool } = require('./db');
  const { resolveWorkspace, projectListScope, canAccessProject } = require('./lib/workspace_access');
  const { readThumbnail } = require('./lib/search_visual_worker');
  const sharp = require('sharp');
  sharp.concurrency(1);
  const write = async row => {
    if (!process.stdout.write('snapshot ' + JSON.stringify(row) + '\n')) await once(process.stdout, 'drain');
  };
  const db = await pool.getConnection();
  const q = async (sql, params) => (await db.query(sql, params))[0];
  const parse = (value, fallback) => {
    try { return typeof value === 'string' ? JSON.parse(value) : value || fallback; }
    catch { return fallback; }
  };
  let thumbs = [];
  try {
    await db.query('START TRANSACTION READ ONLY');
    const [user] = await q('SELECT id,role,organization_id FROM users WHERE id=?', [userId]);
    if (!user) throw Error('USER');
    const w = await resolveWorkspace({ user, get: k => k === 'x-mamage-unit-id' ? String(unitId) : undefined }, db);
    if (!w.enabled || w.unitId !== unitId || w.ownPhotosOnly || w.role !== 'manager') throw Error('WORKSPACE');
    const scope = projectListScope(w, 'p');
    const [unit] = await q(`SELECT u.name, o.name AS organization FROM organization_units u
      JOIN organizations o ON o.id=u.organization_id WHERE u.id=? AND o.id=?`, [unitId, w.orgId]);
    const projects = await q(`SELECT p.id,p.name,p.description,p.tags,p.type,p.photo_ids,p.organization_id,p.unit_id,
      p.restricted_to_user_id,DATE_FORMAT(p.event_date,'%Y-%m-%d') AS event_date,
      DATE_FORMAT(p.created_at,'%Y-%m-%d %H:%i:%s') AS created_at,DATE_FORMAT(p.updated_at,'%Y-%m-%d %H:%i:%s') AS updated_at
      FROM projects p WHERE p.organization_id=? AND p.unit_id=? AND p.restricted_to_user_id IS NULL AND (${scope.sql})
      ORDER BY p.id`, [w.orgId, unitId, ...scope.params]);
    const ids = projects.map(p => p.id);
    if (!ids.length || (projectId && !ids.includes(projectId))) throw Error('PROJECT');
    for (const p of projects) if (!await canAccessProject(w, p, 'read', db)) throw Error('ACCESS');
    const [desktop] = await q('SELECT state FROM album_desktop_workspaces WHERE organization_id=? AND unit_key=?', [w.orgId,unitId]);
    const groups = (parse(desktop?.state, {}).groups || []).map(({ id, name, parentId, color, tint, symbol, layout, projectIds }) =>
      ({ id, name, parentId, color, tint, symbol, layout, kind: 'manual', createdBy: 1,
        projectIds: (projectIds || []).map(Number).filter(n => ids.includes(n)) }));
    const sections = await q(`SELECT id, project_id, name, section_time, sort_order FROM project_timeline_sections
      WHERE project_id IN (?) ORDER BY id`, [ids]);
    const photos = await q(`SELECT id,project_id,timeline_section_id,title,thumb_url,tags,type,
      DATE_FORMAT(capture_time,'%Y-%m-%d %H:%i:%s') AS capture_time,
      DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s') AS created_at
      FROM photos WHERE organization_id=? AND unit_id=? AND project_id IN (?) ORDER BY id`, [w.orgId,unitId,ids]);
    const owners = new Map(photos.map(p => [p.id, p.project_id]));
    for (const p of projects) {
      const order = parse(p.photo_ids, []);
      p.photo_ids = (Array.isArray(order) ? order : []).map(Number).filter(id => owners.get(id) === p.id);
    }
    let article;
    if (articleId) {
      const [a] = await q(`SELECT a.id,a.title,a.author,a.source_url AS url,
        DATE_FORMAT(FROM_UNIXTIME(a.published_at/1000),'%Y-%m-%d') AS day,r.blocks
        FROM wechat_monitor_articles a JOIN wechat_monitor_revisions r ON r.article_id=a.id AND r.id=a.current_revision_id
        WHERE a.scope_key=? AND a.id=?`, [w.orgId + ':' + unitId,articleId]);
      if (!a || !projectId) throw Error('ARTICLE');
      article = { ...a, blocks: parse(a.blocks, []), projectId };
    }
    await db.rollback();
    await write({ kind: 'catalog', unit, projects, groups, sections, article, total: photos.length });
    for (const { thumb_url: thumbUrl, ...photo } of photos) {
      await write({ kind: 'photo', photo });
      if (thumbUrl) thumbs.push({ id: photo.id, thumbUrl, focus: photo.project_id === projectId });
    }
  } finally { db.release(); await pool.end(); }

  thumbs.sort((a,b) => Number(b.focus)-Number(a.focus));
  const read = async p => {
    try {
      const raw = await readThumbnail(p, AbortSignal.timeout(8000));
      const data = await sharp(raw, { limitInputPixels: 12000000 }).rotate()
        .resize(p.focus ? 800 : 400, p.focus ? 800 : 400, { fit:'inside', withoutEnlargement:true })
        .jpeg({quality:p.focus ? 92 : 75}).toBuffer();
      return { kind:'thumb', id:p.id, data:data.toString('base64') };
    } catch { return { kind:'missing', id:p.id }; }
  };
  // No originals, no full-size video. Bound concurrent reads and yield to real requests.
  for (let i=0; i<thumbs.length; i+=3) {
    for (const item of await Promise.all(thumbs.slice(i,i+3).map(read))) await write(item);
    await new Promise(resolve => setTimeout(resolve,60));
  }
  await write({ kind:'end', count:thumbs.length });
}
module.exports = exportWorkspace;
