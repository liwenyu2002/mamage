const { randomUUID, createHash } = require('node:crypto');
const { catalog, serverRequire } = require('./paths.cjs');

const digest = s => createHash('sha256').update(s).digest('hex');

// Other albums can link to the same monitor revision after the initial seed.
// Rebuild it from the safe reading copy instead of reducing it to an image list.
function revisionBlocks({ reading, urls }) {
  const $ = serverRequire('cheerio').load(reading?.layout || '', null, false);
  if (reading?.layout) {
    const sources = new Map(urls.map(url => [digest(url), url]));
    $('[data-article-image],[data-article-bg]').each((_, node) => {
      const el = $(node);
      const src = sources.get(el.attr('data-article-image') || el.attr('data-article-bg'));
      if (!src) throw Error('Missing local article image');
      if (el.is('img')) el.attr('src', src);
      else el.attr('style', (el.attr('style') || '') + ';background-image:url("' + src + '")');
      el.removeAttr('data-article-image data-article-bg');
    });
    return [$.html()];
  }
  const tags = { heading: 'h2', quote: 'blockquote', list: 'li', caption: 'figcaption' };
  const items = reading?.blocks || urls.map(url => ({ type: 'image', url }));
  return items.map(b => b.type === 'image' ? $.html($('<img>').attr({ src: b.url, alt: b.alt || '' })) :
    $.html($('<' + (tags[b.type] || 'p') + '>').text(b.text)));
}

async function seedArticle(db, article, project) {
  const blocks = JSON.stringify(revisionBlocks(article));
  const text = article.reading?.blocks.map(block => block.text || block.alt).filter(Boolean).join('\n') || '';
  const published = Date.parse(article.day) || 0;
  await db.query(`INSERT INTO wechat_monitor_articles (id,account_id,scope_key,canonical_key,source_url,title,author,
    published_at,identity_status,current_revision_id,first_seen_at,last_seen_at)
    VALUES (?,1,'1:1',?,?,?,?,?,'biz_verified',1,?,?)`,
  [article.id, digest(article.url), article.url, article.title, article.author, published, published, published]);
  await db.query(`INSERT INTO wechat_monitor_revisions (id,article_id,content_hash,blocks,plain_text,style_blocks,visual_features,metadata)
    VALUES (1,?,?,?,?,'[]','{}','{}')`, [article.id, digest(blocks), blocks, text]);
  const [{ insertId }] = await db.query(`INSERT INTO activity_events (scope_key,name,event_date,created_by)
    VALUES ('1:1',?,?,1)`, [project.name, project.event_date]);
  await db.query('INSERT INTO activity_albums (event_id, project_id) VALUES (?,?)', [insertId, project.id]);
  const [asset] = await db.query(`INSERT INTO activity_assets (event_id,article_id,revision_id,channel,title,source_url,url_hash,published_at,state)
    VALUES (?,?,1,'公众号',?,?,?,?,'linked')`, [insertId, article.id, article.title, article.url, digest(article.url), article.day]);
  // Snapshots made before the reader only have an image manifest.
  if (article.reading) {
    const { blocks, partial, layout } = article.reading;
    await db.query('INSERT INTO activity_article_archives(asset_id,blocks,plain_text,partial,wechat_layout) VALUES (?,?,?,?,?)',
      [asset.insertId, JSON.stringify(blocks), text, partial ? 1 : 0, layout || null]);
  }
}

// The generated fixture predates activity_history. A link_album entry records
// a suggestion, not the linked state of the original article. Seed only the
// exact dev-admin fixture, never user-created associations or a later decision.
async function seedArticleHistory(db, article) {
  if (!article) return;
  await db.query(`INSERT INTO activity_history(event_id,actor_id,action,project_id,asset_id)
    SELECT a.event_id,1,'linked',al.project_id,a.id FROM activity_assets a
    JOIN activity_events e ON e.id=a.event_id
    JOIN activity_albums al ON al.event_id=e.id
    WHERE a.id=1 AND a.event_id=1 AND e.scope_key='1:1' AND e.created_by=1
      AND a.article_id=? AND a.revision_id=1 AND a.state='linked' AND a.source_url=? AND al.project_id=?
      AND NOT EXISTS(SELECT 1 FROM activity_history h WHERE h.asset_id=a.id AND h.event_id=e.id
        AND h.action IN ('linked','excluded','pending'))`, [article.id, article.url, article.projectId]);
}

async function seed(db, profile) {
  await db.query('CREATE TABLE IF NOT EXISTS dev_seed (id VARCHAR(24) PRIMARY KEY)');
  const [rows] = await db.query('SELECT id FROM dev_seed');
  if (rows.length) {
    // Older snapshots used a nonexistent JPEG as the URL for videos without posters.
    // Only fix that generated path. Never overwrite local uploads or real posters.
    await db.query(`UPDATE photos SET url=CONCAT('/uploads/units/1/snapshot/',id,'.mp4')
      WHERE type='video' AND thumb_url IS NULL AND url=CONCAT('/uploads/units/1/snapshot/',id,'.jpg')`);
    if (rows.length !== 1 || rows[0].id !== profile.id) throw Error('Unexpected development snapshot');
    await seedArticleHistory(db, catalog(profile).article);
    return;
  }
  const { unit, projects, photos, groups, sections, article } = catalog(profile);
  await db.beginTransaction();
  try {
    await db.query('INSERT INTO organizations (id,name) VALUES (1,?)', [unit.organization]);
    await db.query("INSERT INTO organization_units (id,organization_id,slug,name) VALUES (1,1,'local',?)", [unit.name]);
    await db.query(`INSERT INTO users (id,student_no,organization_id,role,name,active_unit_id,view_organization_photos)
      VALUES (1,'dev-admin',1,'admin','本地开发',1,1)`);
    await db.query("INSERT INTO organization_unit_memberships (unit_id,user_id,role) VALUES (1,1,'manager')");
    for (const p of projects) {
      await db.query(`INSERT INTO projects (id,uuid,name,description,event_date,photo_ids,tags,type,admin_id,organization_id,unit_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,1,1,1,?,?)`, [p.id, randomUUID(), p.name, p.description, p.event_date, JSON.stringify(p.photo_ids),
        p.tags, p.type, p.created_at, p.updated_at]);
    }
    const sectionIds = new Set();
    for (const s of sections) {
      await db.query('INSERT INTO project_timeline_sections (id,project_id,name,section_time,sort_order) VALUES (?,?,?,?,?)',
        [s.id, s.project_id, s.name, s.section_time, s.sort_order]);
      sectionIds.add(s.id);
    }
    for (let i = 0; i < photos.length; i += 250) {
      const records = photos.slice(i, i + 250).map(photo => {
        const url = '/uploads/units/1/snapshot/' + photo.id + (photo.missing && photo.type === 'video' ? '.mp4' : '.jpg');
        return [photo.id, randomUUID(), photo.project_id, sectionIds.has(photo.timeline_section_id) ? photo.timeline_section_id : null,
          url, photo.missing ? null : url, photo.title, JSON.stringify(photo.tags), photo.type,
          photo.capture_time, photo.created_at, 1, 1, 1];
      });
      await db.query(`INSERT INTO photos (id,uuid,project_id,timeline_section_id,url,thumb_url,title,tags,type,
        capture_time,created_at,photographer_id,organization_id,unit_id) VALUES ?`, [records]);
    }
    await db.query('INSERT INTO album_desktop_workspaces (organization_id,unit_key,state) VALUES (1,1,?)', [JSON.stringify({ groups })]);
    if (article) {
      await seedArticle(db, article, projects.find(p => p.id === article.projectId));
      await seedArticleHistory(db, article);
    }
    await db.query('INSERT INTO dev_seed (id) VALUES (?)', [profile.id]);
    await db.commit();
    console.log('本地初始化完成', projects.length, '本相册', photos.length, '条媒体');
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
module.exports = { seed, revisionBlocks };
