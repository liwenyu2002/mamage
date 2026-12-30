const { projectListScope } = require('../workspace_access');
const { photoOwnerFilter } = require('../access_policy');
const { PROTECTED_FEEDBACK_KINDS_SQL } = require('../face_result_policy');
const { mediaTypeWhere } = require('./photos');

// Search distinguishes reviewed appearances from strong automatic suggestions.
// Join by face first so conflicting feedback cannot fall back to an AI suggestion.
async function personPhotos(db, { workspace, scope }, terms, projectId) {
  const visible = projectListScope(workspace, 'pr');
  const [rows] = await db.query(`SELECT DISTINCT fp.name, p.id AS photoId, p.project_id AS projectId,
      f.face_id IS NOT NULL AS reviewed
    FROM face_persons fp
    JOIN photo_faces pf ON pf.person_id=fp.id AND pf.organization_id=fp.organization_id
    LEFT JOIN face_identity_feedback f ON f.face_id=pf.id
    JOIN photos p ON p.id=pf.photo_id AND p.organization_id=pf.organization_id
    WHERE fp.organization_id=? AND fp.name IN (?) AND fp.status='active' AND fp.merged_into IS NULL
      AND pf.status='confirmed' AND (
        (f.person_id=fp.id AND f.photo_id=pf.photo_id AND f.organization_id=pf.organization_id
          AND f.sample_kind IN ${PROTECTED_FEEDBACK_KINDS_SQL})
        OR (f.face_id IS NULL AND JSON_UNQUOTE(JSON_EXTRACT(pf.extra,'$.clusterDecision'))='strong_match')
      )
      AND (pf.project_id IS NULL OR pf.project_id=p.project_id)
      AND p.unit_id <=> ? AND ${mediaTypeWhere('image')}
      ${projectId == null ? '' : 'AND p.project_id=?'}
      AND EXISTS (
        SELECT 1 FROM activity_albums b JOIN activity_events e ON e.id=b.event_id
        LEFT JOIN project_timeline_sections s ON s.id=b.section_id AND s.project_id=b.project_id
        WHERE b.project_id=p.project_id AND b.detached=0 AND e.scope_key=?
          AND (b.section_id IS NULL OR s.id=p.timeline_section_id)
          AND NOT EXISTS (
            SELECT 1 FROM activity_albums other LEFT JOIN projects pr
              ON pr.id=other.project_id AND pr.organization_id=? AND ${visible.sql}
            WHERE other.event_id=e.id AND other.detached=0 AND pr.id IS NULL
          )
      )`, [workspace.orgId, terms, workspace.unitId, ...(projectId == null ? [] : [projectId]),
    scope, workspace.orgId, ...visible.params]);
  return rows;
}

async function preparedPhotos(db, keys) {
  const [rows] = await db.query(`SELECT state_key AS stateKey, payload, expires_at AS expiresAt
    FROM runtime_state WHERE namespace='activity-prepared-photos' AND state_key IN (?) AND expires_at>?`,
  [keys, Date.now()]);
  return rows;
}

const MAX_BATCH_ROWS = 4096;

// Keep each album's section filter local. Only the four ordered fields used by
// albumThumbnails belong in the worker's manifest, never the grouping key.
async function reportGalleries(db, workspace, sectionsByProject) {
  const owner = photoOwnerFilter(workspace, 'p');
  const params = [workspace.orgId, workspace.unitId, ...owner.params];
  const filters = [], galleries = new Map();
  for (const [projectId, sections] of sectionsByProject) {
    galleries.set(projectId, []);
    if (!sections.length) continue;
    params.push(projectId);
    if (sections.includes(null)) filters.push('p.project_id=?');
    else {
      filters.push('(p.project_id=? AND p.timeline_section_id IN (?))');
      params.push(sections);
    }
  }
  if (!filters.length) return galleries;
  const [rows] = await db.query(`SELECT p.project_id AS projectId, p.id, p.thumb_url AS thumbUrl,
      p.timeline_section_id AS sectionId, CAST(p.activity_media_version AS CHAR) AS mediaRevision
    FROM photos p WHERE p.organization_id=? AND p.unit_id <=> ?${owner.sql}
      AND (${filters.join(' OR ')}) AND ${mediaTypeWhere('image')}
    ORDER BY p.project_id, p.id LIMIT ${MAX_BATCH_ROWS + 1}`, params);
  // Every album before the cutoff is complete, including empty sections.
  // Missing keys tell the caller which albums still need a full read.
  const cutoff = rows[MAX_BATCH_ROWS]?.projectId;
  if (cutoff != null) {
    for (const [id, sections] of sectionsByProject) {
      if (sections.length && id >= cutoff) galleries.delete(id);
    }
  }
  for (const { projectId, ...photo } of rows) {
    if (projectId === cutoff) break;
    galleries.get(projectId).push(photo);
  }
  return galleries;
}

// Some WeChat copies flatten adjacent credit blocks onto a single line.
// A parenthesized credit ends before the caption resumes on the same line.
const shortRoleStart = '(?:^|[[:space:]。！；（(【])';
const creditEnd = '\\r\\n。！？；;!?）)】';
const role = '(?:文稿|文字|文案|撰稿|供稿|采写|作者|记者|图文|图片|供图|摄影|摄像|视频|剪辑|编辑|排版|校对|责编|责任编辑|' +
  `初审|复审|终审|一审|二审|三审|审核|审校|审定|监制|来源|${shortRoleStart}文)`;
const delimiter = '[[:blank:]]*[:：|｜][[:blank:]]*(?:\\r?\\n)?';
// “图：” also introduces a description. Only treat a standalone name list
// as a byline, leaving short captions such as “图：林岚致辞” searchable.
const figureName = '(?:\\p{Han}{2,4}(?<!发言|讲话|致辞|主持|合影|演讲)|\\p{Latin}[\\p{Latin}.-]{0,39})';
const figureNames = `${figureName}(?:[[:blank:]、，,/·]+${figureName}){0,39}`;
// Byline suffixes include “林岚 摄”, “林岚（学生记者）” and “林岚｜文：方舟”.
const figureEnd = `(?:摄?[[:blank:]]*(?:$|[${creditEnd}])|[（(][^${creditEnd}]{1,24}[）)]|[|｜][[:blank:]]*(?:文|${role})${delimiter}|${role}${delimiter})`;
const figureCredit = `${shortRoleStart}图${delimiter}(?=${figureNames}[[:blank:]]*${figureEnd})`;
const credit = `(?:${role}${delimiter}|${figureCredit})[^${creditEnd}]{0,160}`;

// Return only flags for the selected 24 editions. Neither the entire body
// nor a 120-character snippet alone is suitable as the evidence payload.
function bodyMatches(body, terms) {
  const params = [];
  const fields = terms.map(term => {
    if (term.length > 120 || /^https?:\/\//i.test(term)) {
      params.push(term);
      return `JSON_ARRAY(LOCATE(?,${body})>0,0)`;
    }
    const literal = [...term].map(char => '\\x{' + char.codePointAt(0).toString(16) + '}').join('');
    params.push(term, credit, credit + literal);
    return `JSON_ARRAY(LOCATE(?,REGEXP_REPLACE(${body},?,' '))>0,REGEXP_LIKE(${body},?,'i'))`;
  });
  return {
    sql: `JSON_ARRAY(${fields.join(',')})`, params,
    kinds(flags, names) {
      // For a mixed search, an activity word in the body does not mean the
      // credited name also appears there. Prefer the terms with direct evidence.
      const hasCredit = flags.some(([, credit]) => credit);
      const relevant = flags.filter(([, credit], index) => names ? names.has(terms[index]) : !hasCredit || credit);
      const kinds = [];
      if (relevant.some(([text]) => text)) kinds.push('text');
      if (relevant.some(([, credit]) => credit)) kinds.push('credit');
      return kinds;
    },
  };
}

// A caption describes only the immediately preceding image, as in the reader.
// Read at most one stored key per authorized edition. A paragraph or an author
// byline does not identify the subject of an adjacent illustration.
function captionPreview(terms) {
  const words = terms.filter(word => word.length >= 2 && word.length <= 120 && !/^https?:\/\//i.test(word));
  if (!words.length || words.length !== terms.length) return { sql: 'NULL', params: [] };
  const next = field => `JSON_UNQUOTE(JSON_EXTRACT(archive.blocks, CONCAT('$[', img.pos, '].', '${field}')))`;
  const text = next('text');
  // The importer can classify a short byline after an image as a caption.
  // Strip credits for matching before LIMIT 1, but keep the publisher's wording.
  const description = `REGEXP_REPLACE(LEFT(${text},160),?,' ')`;
  return {
    sql: `(SELECT JSON_OBJECT('key',illustration.image_key,'caption',LEFT(${text},160))
      FROM JSON_TABLE(archive.blocks, '$[*]' COLUMNS (
        pos FOR ORDINALITY, kind VARCHAR(24) PATH '$.type', url TEXT PATH '$.url'
      )) AS img
      JOIN activity_article_archive_images illustration ON illustration.image_key=SHA2(img.url,256)
      WHERE illustration.asset_id=a.id AND BINARY img.kind='image' AND BINARY ${next('type')}='caption'
        AND ${words.map(() => `LOCATE(?,${description})>0`).join(' AND ')}
      ORDER BY img.pos LIMIT 1)`,
    params: words.flatMap(word => [word, credit]),
  };
}

module.exports = { personPhotos, preparedPhotos, reportGalleries, bodyMatches, captionPreview };
