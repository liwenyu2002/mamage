const { photoMediaFields } = require('./photo_response_fields');
const { photoSelectionKey } = require('./photo_copy_origin');
const { VIDEO_MEDIA_SQL, mediaTypeWhere } = require('./queries/photos');
const { getMediaKind } = require('./editor_shared/mediaKind.mjs');
const { searchVisibility, listVisibleSearchPhotos } = require('./queries/photo_search_scope');
const { WorkspaceAccessError } = require('./workspace_access');
const { readPhotoTags, exactPhotoTag } = require('./photo_tags');
const { pool } = require('../db');
const { buildMediaUrl } = require('./media_access');
const { describePhotoSearchPlan, interpretPhotoSearch, extractNegatedClothing, normalizePhotoSearchPlan } = require('./ai_photo_search');
const { usableFaceSql } = require('./face_result_policy');
const { splitEditorPickQuery, resolveSearchIntent, equivalents, canResolvePhotoSearchLocally,
  nameKey, spaceNormalized } = require('./photo_search_intent');
const { compileVisualConditions } = require('./person_visual_evidence');
const { visualSearchEnabled, reviewCandidates } = require('./search_visual_index');
const { qualityFilter } = require('./photo_quality_policy');

const MAX_PAGE_SIZE = 200;
const MAX_QUERY_LEN = 160;

function escapeLikeToken(input) {
  return String(input || '').replace(/[#%_]/g, '#$&');
}

function uniqueStrings(input, limit = 12) {
  const seen = new Set();
  const result = [];
  (Array.isArray(input) ? input : []).forEach((value) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 64);
    const key = text.toLowerCase();
    if (!text || seen.has(key) || result.length >= limit) return;
    seen.add(key);
    result.push(text);
  });
  return result;
}

function tokenizeLiteralQuery(query) {
  return uniqueStrings(String(query || '')
    .toLowerCase()
    .replace(/[，。！？；、,!?;|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean), 8);
}

function isMediaFilenameQuery(query) {
  return /^[^/\\\r\n]+\.(?:jpe?g|png|heic|heif|tiff?|webp|gif|bmp|avif|cr[23]|nef|arw|dng|raf|rw2|orf|pef|srw|mp4|mov|m4v|mkv|avi|mts|m2ts|webm|3gp)$/i.test(query);
}

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function evidenceExcerpt(value, index, length) {
  let start = Math.max(0, index - 14);
  let end = Math.min(value.length, index + length + 14);
  // The bounds are UTF-16 offsets. Keep emoji at either edge intact.
  if (start && /[\uDC00-\uDFFF]/.test(value[start])) start--;
  if (end < value.length && /[\uDC00-\uDFFF]/.test(value[end])) end++;
  return (start ? '…' : '') + value.slice(start, end).replace(/\s+/g, ' ').trim() + (end < value.length ? '…' : '');
}

function findTextEvidence(photo, tags, patterns, includeExcerpt, credits) {
  if (!patterns.length) return null;
  const fields = [
    ['filename', photo.originalFilename], ['title', photo.title],
    ...tags.filter(tag => typeof tag === 'string').map(tag => ['tag', tag]),
    ['ocr', photo.ocrText], ['description', photo.description], ['description', photo.evidenceDescription],
  ];
  if (!credits) fields.push(['album', photo.projectName], ['section', photo.timelineSectionName],
    ['albumDescription', photo.evidenceAlbumDescription],
    ...readPhotoTags(photo.evidenceAlbumTags).map(tag => ['albumTag', tag]));
  for (const [source, raw] of fields) {
    if (typeof raw !== 'string' || !raw) continue;
    const value = credits ? raw.replace(credits, ' ') : raw;
    for (const { term, pattern } of patterns) {
      const hit = pattern.exec(value);
      if (hit) {
        const excerpt = includeExcerpt && ['ocr', 'description', 'albumDescription', 'albumTag'].includes(source)
          ? evidenceExcerpt(value, hit.index, hit[0].length) : null;
        return { source, text: term, ...(excerpt && excerpt !== term ? { excerpt } : {}) };
      }
    }
  }
  return null;
}

// Older analyses kept a 300k-character search prefix and the remaining timed segments in JSON.
const transcriptMatchSql = `EXISTS (
  SELECT 1 FROM photo_video_semantics v WHERE v.photo_id = p.id AND ${VIDEO_MEDIA_SQL} AND IF(JSON_VALID(v.analysis_json), (
    LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(v.analysis_json, '$.transcript.text')), '')) LIKE ? ESCAPE '#'
    OR (COALESCE(JSON_EXTRACT(v.analysis_json, '$.transcript.indexTruncated') = TRUE,
          OCTET_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(v.analysis_json, '$.transcript.text'))) >= 299999)
      AND JSON_SEARCH(LOWER(JSON_EXTRACT(v.analysis_json, '$.transcript.segments')),
        'one', ?, '#', '$[*].text') IS NOT NULL)
  ), FALSE)
)`;

// Ranking uses prefix matches for names and filenames, and substring matches for descriptive fields.
const prefixScores = [['p.title', 30], ['p.original_filename', 36], ['pr.name', 24], ['pts.name', 22]];
const substringScores = [
  ['p.description', 16], ['p.detailed_description', 8], ['CAST(p.tags AS CHAR)', 15], ['p.ocr_text', 13],
  ['pr.description', 8], ['CAST(pr.tags AS CHAR)', 12],
];
const contains = column => `LOWER(COALESCE(${column}, '')) LIKE ? ESCAPE '#'`;
const textColumns = [...prefixScores, ...substringScores].map(([column]) => column);
const textFieldsSql = textColumns.map(contains).join(' OR ');

// Without a visible profile, a literal name must occur on the asset itself.
// Keep credits out of both the SQL predicate and the excerpt shown to the user.
function photoNameMatch(term) {
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const role = '(?:摄影师?|拍摄者?|供图|图文|撰稿|文字|作者|通讯员|记者|编辑|审核|署名)';
  const credit = `(?:(?:${role}\\s*[:：|｜/ ]?|[图文]\\s*[:：|｜/])[^。；;\\r\\n"，,]{0,48}${literal}|${literal}\\s*[（(]?\\s*(?:${role}|摄)[）)]?)`;
  const like = `%${escapeLikeToken(term.toLowerCase())}%`;
  const columns = ['p.title', 'p.original_filename', 'p.description', 'p.detailed_description', 'CAST(p.tags AS CHAR)', 'p.ocr_text'];
  const clauses = columns.map(column =>
    `(${contains(column)} AND ${contains(`REGEXP_REPLACE(${column}, ?, ' ')`)})`);
  return {
    sql: `(${clauses.join(' OR ')})`, params: columns.flatMap(() => [like, credit, like]),
    credits: new RegExp(credit, 'giu'),
  };
}

function textMatch(term, includeFaces = true, includeTranscript = true) {
  const like = `%${escapeLikeToken(String(term || '').toLowerCase())}%`;
  return {
    sql: `(
      ${textFieldsSql}
      ${includeFaces ? `OR EXISTS (
        SELECT 1
        FROM photo_faces pf_text
        INNER JOIN face_persons fp_text ON fp_text.id = pf_text.person_id
        WHERE pf_text.photo_id = p.id
          AND ${usableFaceSql('pf_text')}
          AND fp_text.organization_id = p.organization_id
          AND LOWER(COALESCE(fp_text.name, '')) LIKE ? ESCAPE '#'
      )` : ''}
      ${includeTranscript ? `OR (${transcriptMatchSql})` : ''}
    )`,
    params: Array(textColumns.length + Number(includeFaces) + (includeTranscript ? 2 : 0)).fill(like),
  };
}

async function addTranscriptEvidence(list, patterns, db = pool) {
  const videos = new Map(list.filter(photo => !photo.matchEvidence && getMediaKind(photo) === 'video').map(photo => [Number(photo.id), photo]));
  if (!videos.size || !patterns.length) return;
  const clauses = patterns.map(() => "LOWER(speech.spoken) LIKE ? ESCAPE '#'");
  const [rows] = await db.query(`SELECT v.photo_id AS photoId, hit.spoken, hit.startSeconds, hit.endSeconds
    FROM photo_video_semantics v
    JOIN LATERAL (
      SELECT speech.spoken, speech.startSeconds, speech.endSeconds
      FROM JSON_TABLE(IF(JSON_VALID(v.analysis_json), v.analysis_json, '{}'), '$.transcript.segments[*]' COLUMNS (
        positionNo FOR ORDINALITY, spoken TEXT PATH '$.text' NULL ON ERROR,
        startSeconds DOUBLE PATH '$.start' NULL ON ERROR, endSeconds DOUBLE PATH '$.end' NULL ON ERROR
      )) AS speech
      WHERE speech.startSeconds >= 0 AND (${clauses.join(' OR ')})
      ORDER BY speech.positionNo LIMIT 1
    ) AS hit ON TRUE
    WHERE v.photo_id IN (?)`, [...patterns.map(({ term }) => `%${escapeLikeToken(term.toLowerCase())}%`), [...videos.keys()]]);
  for (const row of rows) {
    const photo = videos.get(Number(row.photoId));
    if (!photo || typeof row.spoken !== 'string') continue;
    for (const { term, pattern } of patterns) {
      const match = pattern.exec(row.spoken);
      if (!match) continue;
      const start = Number(row.startSeconds);
      photo.matchEvidence = { source: 'transcript', text: term, excerpt: evidenceExcerpt(row.spoken, match.index, match[0].length),
        startSeconds: start, endSeconds: Math.max(start, Number(row.endSeconds) || start) };
      break;
    }
  }
}

function fieldGroupMatch(terms, sqlExpression) {
  const clauses = [];
  const params = [];
  uniqueStrings(terms, 6).forEach((term) => {
    clauses.push(`LOWER(COALESCE(${sqlExpression}, '')) LIKE ? ESCAPE '#'`);
    params.push(`%${escapeLikeToken(term.toLowerCase())}%`);
  });
  return clauses.length ? { sql: `(${clauses.join(' OR ')})`, params } : null;
}

function albumMatch(terms) {
  const clauses = [];
  const params = [];
  for (const term of uniqueStrings(terms, 4)) {
    const text = term.toLowerCase();
    const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const latin = /^[a-z0-9 -]+$/.test(text);
    const title = latin ? "LOWER(COALESCE(pr.name, '')) REGEXP ?" : contains('pr.name');
    const delimiter = '[,，、/／]';
    const alias = `(?:^|[\\s，。;；(（])(?:(?:活动|相册|组织)?(?:简称|全称|别名|缩写)|alias(?:es)?|abbreviation)\\s*[:：]\\s*(?:[^,，、/／;；。\\r\\n]{1,60}${delimiter}\\s*){0,7}${literal}\\s*(?:${delimiter}|[;；。\\r\\n)）]|$)`;
    clauses.push(`(${title}
      OR COALESCE(JSON_CONTAINS(IF(JSON_VALID(pr.tags), LOWER(CAST(pr.tags AS CHAR)), '[]'), JSON_QUOTE(?)), 0) = 1
      OR LOWER(COALESCE(pr.description, '')) REGEXP ?)`);
    params.push(latin ? `(^|[^a-z0-9])${literal}([^a-z0-9]|$)` : `%${escapeLikeToken(text)}%`, text, alias);
  }
  return clauses.length ? { sql: `(pr.organization_id <=> p.organization_id AND (${clauses.join(' OR ')}))`, params } : null;
}

async function findPeople(orgId, query, photoScope) {
  if (!query) return [];
  const where = [orgId === null ? 'fp.organization_id IS NULL' : 'fp.organization_id = ?', "COALESCE(fp.name, '') <> ''"];
  const params = orgId === null ? [] : [orgId];
  where.push("CHAR_LENGTH(TRIM(fp.name)) >= 2 AND LOCATE(LOWER(REGEXP_REPLACE(TRIM(fp.name), '[[:space:]　]+', ' ')), ?) > 0");
  params.push(nameKey(query));
  try {
    const [rows] = await pool.query(
      `SELECT id, personNo, name, photoCount FROM (
         SELECT fp.id, fp.person_no AS personNo, fp.name, fp.updated_at,
           (SELECT COUNT(DISTINCT pfc.photo_id) FROM photo_faces pfc
            JOIN photos p ON p.id = pfc.photo_id
            LEFT JOIN projects pr ON pr.id = p.project_id
            WHERE pfc.person_id = fp.id AND pfc.organization_id <=> fp.organization_id
              AND ${usableFaceSql('pfc')} AND ${photoScope.where.join(' AND ')}) AS photoCount
         FROM face_persons fp
         WHERE ${where.join(' AND ')}
       ) named
       WHERE photoCount > 0
       ORDER BY photoCount DESC, updated_at DESC
       LIMIT 80`,
      [...photoScope.whereParams, ...params]
    );
    return (rows || []).map((row) => ({
      id: Number(row.id),
      personNo: row.personNo || null,
      name: spaceNormalized(row.name),
      photoCount: Number(row.photoCount) || 0,
    })).filter((row) => row.id && row.name);
  } catch (error) {
    if (error && (error.code === 'ER_NO_SUCH_TABLE' || error.code === 'ER_BAD_FIELD_ERROR')) return [];
    throw error;
  }
}

function rowsMatchingPersonTerm(rows, term) {
  const needle = nameKey(term);
  if (!needle) return [];
  const exact = rows.filter((row) => nameKey(row.name) === needle);
  if (exact.length) return exact;
  return [];
}

function stripMatchedPersonNames(term, people) {
  let result = String(term || '').trim();
  (people || []).forEach((person) => {
    const name = String(person && person.name ? person.name : '').trim();
    if (name) result = result.split(name).join(' ');
  });
  return result.replace(/^\s*的|的\s*$/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildScoreParts(terms, matchedPeople, includeTranscript) {
  const sql = [];
  const params = [];
  uniqueStrings(terms, 16).forEach((term, index) => {
    const escaped = escapeLikeToken(term.toLowerCase());
    const prefix = `${escaped}%`;
    const contain = `%${escaped}%`;
    const weight = index < 8 ? 1 : 0.65;
    for (const [fields, pattern] of [[prefixScores, prefix], [substringScores, contain]]) {
      for (const [column, points] of fields) {
        sql.push(`CASE WHEN ${contains(column)} THEN ${Math.round(points * weight)} ELSE 0 END`);
        params.push(pattern);
      }
    }
    if (includeTranscript) {
      sql.push(`CASE WHEN ${transcriptMatchSql} THEN ${Math.round(14 * weight)} ELSE 0 END`);
      params.push(contain, contain);
    }
  });
  if (matchedPeople.length) {
    const ids = matchedPeople.map((row) => Number(row.id)).filter(Boolean);
    if (ids.length) {
      sql.push(`CASE WHEN EXISTS (
        SELECT 1 FROM photo_faces pf_score
        WHERE pf_score.photo_id = p.id AND pf_score.person_id IN (?)
          AND pf_score.organization_id <=> p.organization_id
          AND ${usableFaceSql('pf_score')}
      ) THEN 48 ELSE 0 END`);
      params.push(ids);
    }
  }
  sql.push('(COALESCE(p.ai_score, 50) / 20)');
  return { sql: sql.join(' + '), params };
}

async function loadFaceNamesForPhotos(photoIds, orgId) {
  const ids = (photoIds || []).map(Number).filter(Boolean);
  if (!ids.length) return new Map();
  const params = [ids];
  let orgSql = 'pf.organization_id IS NULL';
  if (orgId !== null) {
    orgSql = 'pf.organization_id = ?';
    params.push(orgId);
  }
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT pf.photo_id AS photoId, fp.id AS personId, fp.name
       FROM photo_faces pf
       INNER JOIN face_persons fp ON fp.id = pf.person_id AND fp.organization_id <=> pf.organization_id
       WHERE pf.photo_id IN (?) AND ${orgSql} AND COALESCE(fp.name, '') <> '' AND ${usableFaceSql('pf')}
       ORDER BY pf.photo_id ASC, fp.name ASC`,
      params
    );
    const map = new Map();
    (rows || []).forEach((row) => {
      const key = Number(row.photoId);
      if (!map.has(key)) map.set(key, []);
      const list = map.get(key);
      if (!list.some((person) => person.id === String(row.personId))) {
        list.push({ id: String(row.personId), name: String(row.name || '').trim() });
      }
    });
    return map;
  } catch (error) {
    if (error && (error.code === 'ER_NO_SUCH_TABLE' || error.code === 'ER_BAD_FIELD_ERROR')) return new Map();
    throw error;
  }
}

async function searchPhotos(options = {}) {
  const checkActive = () => options.signal?.throwIfAborted();
  const notify = async event => { checkActive(); await options.onProgress?.(event); checkActive(); };
  checkActive();
  const rawQuery = String(options.q || '').trim().slice(0, MAX_QUERY_LEN);
  const filenameQuery = isMediaFilenameQuery(rawQuery);
  const { remaining: query, editorPick } = filenameQuery ? { remaining: rawQuery } : splitEditorPickQuery(spaceNormalized(rawQuery));
  const page = Math.max(1, Math.floor(Number(options.page) || 1));
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(options.pageSize) || 20)));
  const offset = (page - 1) * pageSize;
  const projectId = Number(options.projectId) > 0 ? Number(options.projectId) : null;
  const orgId = options.orgId === null ? null : Number(options.orgId);
  const unitId = Number(options.unitId) > 0 ? Number(options.unitId) : null;
  const { where, whereParams } = searchVisibility(options, { orgId, unitId, projectId });
  if (options.collegeWindow) {
    const { scope, workspace, excluded, contentFilter } = options.collegeWindow;
    const eligibility = require('./queries/college_window').candidateWhere(scope, workspace, excluded, contentFilter);
    where.push(eligibility.sql);
    whereParams.push(...eligibility.params);
  }

  const faceSearchAllowed = !options.ownPhotosOnly && options.faceSearchAllowed !== false;
  const canReviewVisual = faceSearchAllowed && visualSearchEnabled(options);
  if (options.visualPollPersonId && (!canReviewVisual || typeof options.revalidateScope !== 'function')) {
    throw new WorkspaceAccessError('SEARCH_SCOPE_CHANGED', 403);
  }
  const peopleRows = faceSearchAllowed && !filenameQuery ? await findPeople(orgId, query, { where, whereParams }) : [];
  checkActive();
  const localIntent = filenameQuery || !query || canResolvePhotoSearchLocally(query, peopleRows);
  await notify({ type: 'status', phase: localIntent ? 'searching' : 'understanding' });
  const interpreted = filenameQuery
    ? { plan: normalizePhotoSearchPlan({ mustTerms: [query], termGroups: [[query]] }, query), aiUsed: false, cached: false, fallbackReason: null }
    : await interpretPhotoSearch(query, {
      enableAi: options.enableAi !== false && !localIntent, selection: Boolean(options.collegeWindow), signal: options.signal,
    });
  checkActive();
  const plan = filenameQuery
    ? { ...interpreted.plan, unknownPeople: [], identityUncertain: false, faceSearchUnavailable: false }
    : resolveSearchIntent(query, interpreted.plan, peopleRows, { faceSearchAllowed, localTerms: !interpreted.aiUsed });
  const mediaFilter = mediaTypeWhere(options.mediaType);
  const conflictingMedia = mediaFilter && plan.mediaType !== 'all' && plan.mediaType !== options.mediaType;
  const videoOnly = plan.mediaType === 'video' || options.mediaType === 'video';
  const literalTokens = tokenizeLiteralQuery(query);
  const explicitPersonTerms = plan.people;
  const personGroups = explicitPersonTerms.map((term) => rowsMatchingPersonTerm(peopleRows, term));
  const matchedPeople = [];
  personGroups.flat().forEach((person) => {
    if (!matchedPeople.some((row) => row.id === person.id)) matchedPeople.push(person);
  });
  const matchedNames = new Set(matchedPeople.map((row) => row.name.toLowerCase()));

  let mustTerms = uniqueStrings(
    uniqueStrings(plan.mustTerms, 8).map((term) => stripMatchedPersonNames(term, matchedPeople)),
    8
  ).filter((term) => !matchedNames.has(term.toLowerCase()));
  const shouldTerms = uniqueStrings(
    uniqueStrings(plan.shouldTerms, 12).map((term) => stripMatchedPersonNames(term, matchedPeople)),
    12
  ).filter((term) => !matchedNames.has(term.toLowerCase()));
  const hasMetadataFilter = Boolean(plan.dateFrom || plan.dateTo || plan.albumYear || plan.projects.length
    || plan.timelineSections.length || plan.photographers.length);
  const hasStructuredFilter = editorPick || plan.mediaType !== 'all' || plan.personCount === 1
    || plan.quality !== 'any' || hasMetadataFilter || plan.excludeTerms.length;
  if (!mustTerms.length && !shouldTerms.length && !explicitPersonTerms.length && !hasStructuredFilter && query
    && !(options.collegeWindow && interpreted.aiUsed)) {
    mustTerms = literalTokens.length ? literalTokens : [query];
  }
  const textSubject = plan.photoTextTerm ? photoNameMatch(plan.photoTextTerm) : null;
  const contextTerms = mustTerms.filter(term => plan.contextTerms?.includes(term));
  const visualTerms = mustTerms.filter(term => term !== plan.photoTextTerm && !contextTerms.includes(term));
  const relatedEligible = faceSearchAllowed && matchedPeople.length > 0 && !plan.unknownPeople.length
    && !plan.identityUncertain && visualTerms.length > 0;
  const showingUnconfirmed = options.unconfirmed === true;
  const showingRelated = !showingUnconfirmed && options.related === true && relatedEligible;
  const visualRequest = !options.collegeWindow && !filenameQuery && !textSubject && canReviewVisual && !videoOnly && !plan.faceSearchUnavailable && !plan.identityUncertain
    && !plan.unknownPeople.length ? compileVisualConditions({ ...plan, mustTerms: showingRelated ? [] : visualTerms }, matchedPeople,
      { semantic: process.env.SEARCH_VISUAL_SEMANTIC_ENABLED === '1', anonymous: process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED === '1' }) : null;
  if (options.visualPollPersonId && visualRequest?.personId !== options.visualPollPersonId) {
    throw new WorkspaceAccessError('SEARCH_SCOPE_CHANGED', 403);
  }
  let visual = null;

  const mediaCondition = mediaFilter || mediaTypeWhere(plan.mediaType);
  if (mediaCondition) where.push(conflictingMedia ? '1 = 0' : mediaCondition);
  if (editorPick) {
    const pick = exactPhotoTag('p', '推荐');
    where.push(`(${pick.sql}) = ?`);
    whereParams.push(...pick.params, editorPick === 'include' ? 1 : 0);
  }
  if (['recommended', 'medium', 'rejected'].includes(plan.quality)) {
    const quality = qualityFilter(plan.quality);
    where.push(quality.sql);
    whereParams.push(...quality.params);
  }
  if (plan.dateFrom) {
    where.push('COALESCE(p.capture_time, DATE(p.created_at)) >= ?');
    whereParams.push(plan.dateFrom);
  }
  if (plan.dateTo) {
    where.push('COALESCE(p.capture_time, p.created_at) < DATE_ADD(?, INTERVAL 1 DAY)');
    whereParams.push(plan.dateTo);
  }

  const projectMatch = albumMatch(plan.projects);
  if (projectMatch) { where.push(projectMatch.sql); whereParams.push(...projectMatch.params); }
  if (plan.albumYear) {
    const date = 'COALESCE(pr.event_date, DATE(pr.created_at))';
    where.push(`${date} >= ? AND ${date} < ?`);
    whereParams.push(`${plan.albumYear}-01-01`, `${plan.albumYear + 1}-01-01`);
  }
  const timelineMatch = fieldGroupMatch(plan.timelineSections, 'pts.name');
  if (timelineMatch) { where.push(timelineMatch.sql); whereParams.push(...timelineMatch.params); }
  const photographerMatch = fieldGroupMatch(plan.photographers, "CONCAT_WS(' ', u.name, u.nickname, u.student_no)");
  if (photographerMatch) { where.push(photographerMatch.sql); whereParams.push(...photographerMatch.params); }

  const includeTranscript = options.mediaType !== 'image' && plan.mediaType !== 'image';
  const matchText = value => textMatch(value, false, includeTranscript);
  const remainingTerms = showingRelated ? [] : visualRequest ? visualRequest.remainingMustTerms : visualTerms;
  const textGroups = [...contextTerms, ...remainingTerms]
    .map(term => plan.termGroups.find(values => values[0] === term) || equivalents(term));
  textGroups.forEach((group) => {
    const matches = group.map(matchText);
    where.push(`(${matches.map(match => match.sql).join(' OR ')})`);
    matches.forEach(match => whereParams.push(...match.params));
  });
  if (!visualRequest && !mustTerms.length && shouldTerms.length && !explicitPersonTerms.length && !projectMatch && !timelineMatch && !photographerMatch) {
    const matches = shouldTerms.map(matchText);
    where.push(`(${matches.map((match) => match.sql).join(' OR ')})`);
    matches.forEach((match) => whereParams.push(...match.params));
  }
  plan.excludeTerms.forEach((term) => {
    if (visualRequest && !visualRequest.remainingExcludeTerms.includes(term)) return;
    const matches = equivalents(term).map(matchText);
    where.push(`NOT (${matches.map(match => match.sql).join(' OR ')})`);
    matches.forEach(match => whereParams.push(...match.params));
  });
  if (plan.faceSearchUnavailable || plan.identityUncertain) where.push('1 = 0');
  if (faceSearchAllowed && plan.personCount === 1) {
    where.push(`NOT ${VIDEO_MEDIA_SQL}`);
    if (!explicitPersonTerms.length) {
      // A single detected face can still be surrounded by an audience facing away.
      where.push(`COALESCE(JSON_CONTAINS(p.tags, '"单人"'), 0) = 1
        AND COALESCE(JSON_CONTAINS(p.tags, '"多人"'), 0) = 0
        AND COALESCE(JSON_CONTAINS(p.tags, '"合影"'), 0) = 0
        AND COALESCE(JSON_CONTAINS(p.tags, '"无人"'), 0) = 0`);
    }
    where.push(`(SELECT COUNT(*) FROM photo_faces pf_count
      WHERE pf_count.photo_id = p.id AND pf_count.organization_id = p.organization_id
        AND ${usableFaceSql('pf_count')}) = ?`);
    whereParams.push(1);
  }
  if (faceSearchAllowed && plan.excludePeople.length) {
    const excludedIds = plan.excludePeople.flatMap(term => rowsMatchingPersonTerm(peopleRows, term)).map(person => person.id);
    if (excludedIds.length) {
      where.push(`NOT EXISTS (SELECT 1 FROM photo_faces pf_excluded WHERE pf_excluded.photo_id = p.id
        AND pf_excluded.organization_id = p.organization_id AND pf_excluded.person_id IN (?) AND ${usableFaceSql('pf_excluded')})`);
      whereParams.push(excludedIds);
    }
  }

  if (textSubject) {
    where.push(textSubject.sql);
    whereParams.push(...textSubject.params);
  }
  if (faceSearchAllowed && explicitPersonTerms.length) {
    if (!matchedPeople.length || (plan.peopleMode === 'all' && personGroups.some((group) => group.length === 0))) {
      where.push('1 = 0');
    } else if (plan.peopleMode === 'all') {
      personGroups.forEach((group) => {
        where.push(`EXISTS (SELECT 1 FROM photo_faces pf_person WHERE pf_person.photo_id = p.id AND pf_person.organization_id <=> p.organization_id AND pf_person.person_id IN (?) AND ${usableFaceSql('pf_person')})`);
        whereParams.push(group.map((row) => row.id));
      });
    } else {
      const ids = matchedPeople.map((row) => row.id);
      where.push(`EXISTS (SELECT 1 FROM photo_faces pf_person WHERE pf_person.photo_id = p.id AND pf_person.organization_id <=> p.organization_id AND pf_person.person_id IN (?) AND ${usableFaceSql('pf_person')})`);
      whereParams.push(ids);
    }
    if (plan.peopleOnly && matchedPeople.length) {
      where.push(`NOT EXISTS (
        SELECT 1
        FROM photo_faces pf_other
        WHERE pf_other.photo_id = p.id
          AND pf_other.organization_id = p.organization_id
          AND ${usableFaceSql('pf_other')}
          AND (pf_other.person_id IS NULL OR pf_other.person_id NOT IN (?))
      )`);
      whereParams.push(matchedPeople.map((row) => row.id));
    }
  }

  const baseFrom = `
    FROM photos p
    LEFT JOIN users u ON p.photographer_id = u.id
    LEFT JOIN projects pr ON p.project_id = pr.id
    LEFT JOIN project_timeline_sections pts ON p.timeline_section_id = pts.id
  `;
  const evidenceTerms = textSubject ? [plan.photoTextTerm] : [...new Set([...textGroups.flat(), ...(showingRelated ? [] : shouldTerms)])];
  const evidencePatterns = evidenceTerms.map(term => ({
    term, pattern: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'),
  }));
  const includeEvidenceExcerpt = Boolean(options.userId && evidencePatterns.length);
  const visualTerm = visualRequest && visualTerms.find(term => !visualRequest.remainingMustTerms.includes(term));
  if (visualRequest) {
    await notify({ type: 'status', phase: 'verifying' });
    where.push(`NOT ${VIDEO_MEDIA_SQL}`);
    const limit = Math.max(20,Math.min(1000,Number(process.env.SEARCH_VISUAL_CANDIDATE_LIMIT)||128));
    const [candidates] = visualRequest.anonymous ? [[]] : await pool.query(`SELECT p.id AS visualCandidateId ${baseFrom}
      WHERE ${where.join(' AND ')} ORDER BY COALESCE(p.ai_score,0) DESC,p.created_at DESC,p.id DESC LIMIT ?`, [...whereParams,limit+1]);
    checkActive();
    try {
      let reviewed;
      if (visualRequest.anonymous) {
        reviewed = { matchedIds: [],unknownIds: [],candidateCount: 0,rejected: 0,checked: 0,pending: 0,uncertain: 0,queued: 0,unavailable: false };
        let cursor = 0;
        for (;;) {
          checkActive();
          const [batch] = await pool.query(`SELECT p.id AS visualCandidateId ${baseFrom}
            WHERE ${where.join(' AND ')} AND p.id > ? ORDER BY p.id ASC LIMIT ?`, [...whereParams,cursor,256]);
          if (!batch.length) break;
          const result = await reviewCandidates({ candidates: batch.map(row => ({ id: row.visualCandidateId })),
            request: visualRequest,signal: options.signal,enqueue: false });
          reviewed.matchedIds.push(...result.matchedIds);reviewed.unknownIds.push(...result.unknownIds);
          for (const key of ['candidateCount','rejected','checked','uncertain']) reviewed[key] += Number(result[key]) || 0;
          cursor = Number(batch.at(-1).visualCandidateId);
          if (batch.length < 256) break;
        }
      } else reviewed = await reviewCandidates({ candidates: candidates.slice(0,limit).map(row=>({ id: row.visualCandidateId })),
        request: visualRequest, signal: options.signal, enqueue: showingUnconfirmed ? false : undefined });
      const { matchedIds, unknownIds, ...status } = reviewed;
      const truncated = !visualRequest.anonymous && candidates.length>limit;
      visual = { ...status, truncated, unconfirmedCount: unknownIds.length, coverageComplete: !unknownIds.length && !truncated,
        retryAfterMs: reviewed.pending>0 && !reviewed.unavailable ? 4000 : null,
        source: visualRequest.anonymous ? 'photo-person-observations' : 'local-person-vision' };
      const resultIds = showingUnconfirmed ? unknownIds : matchedIds;
      where.push(resultIds.length ? 'p.id IN (?)' : '1 = 0');
      if (resultIds.length) whereParams.push(resultIds);
    } catch (error) {
      checkActive();
      visual = { unavailable: true, pending: 0, uncertain: candidates.length, coverageComplete: false };
      where.push('1 = 0');
    }
  }
  if (showingUnconfirmed && !visualRequest) where.push('1 = 0');
  const whereSql = `WHERE ${where.join(' AND ')}`;
  let analysisProgress = null;
  const countTotal = async knownTotal => {
    checkActive();
    let total = knownTotal;
    if (total === undefined) {
      const [countRows] = await pool.query(`SELECT COUNT(*) AS total ${baseFrom} ${whereSql}`, whereParams);
      checkActive();
      total = Number(countRows?.[0]?.total) || 0;
    }
    if (!showingUnconfirmed && !total && options.readAlbumAnalysisProgress && projectId && options.userId && page === 1
      && rawQuery && !filenameQuery && !textSubject && !editorPick && !visualRequest && !options.collegeWindow
      && !hasMetadataFilter && !plan.personCount && !plan.peopleOnly
      && !videoOnly && !plan.faceSearchUnavailable && !plan.identityUncertain
      && !explicitPersonTerms.length && !plan.excludePeople.length && !plan.unknownPeople.length && !matchedPeople.length
      && (mustTerms.length || shouldTerms.length || plan.quality !== 'any')) {
      analysisProgress = await options.readAlbumAnalysisProgress();
      checkActive();
    }
    return total;
  };

  const scoreTerms = uniqueStrings([...mustTerms, ...shouldTerms, ...plan.termGroups.flat(), ...plan.projects, ...plan.timelineSections, ...plan.photographers], 18);
  const score = buildScoreParts(scoreTerms.filter(term => term !== plan.photoTextTerm), matchedPeople, includeTranscript);
  const requestedSort = String(options.sort || '').toLowerCase();
  const sort = plan.sort !== 'relevance' ? plan.sort : (requestedSort === 'newest' ? 'newest' : 'relevance');
  const orderBy = sort === 'newest'
    ? 'ORDER BY p.created_at DESC, p.id DESC'
    : sort === 'quality'
      ? 'ORDER BY COALESCE(p.ai_score, 0) DESC, relevanceScore DESC, p.created_at DESC, p.id DESC'
      : 'ORDER BY relevanceScore DESC, COALESCE(p.ai_score, 0) DESC, p.created_at DESC, p.id DESC';

  const selectingImages = options.mediaType === 'image' && Boolean(options.userId) && !options.collegeWindow;
  const resultColumns = options.collegeWindow ? 'p.id' : `p.id, p.uuid, p.project_id AS projectId, pr.name AS projectName,
    p.timeline_section_id AS timelineSectionId, pts.name AS timelineSectionName,
    pts.section_time AS timelineSectionTime, p.url, p.thumb_url AS thumbUrl,
    ${selectingImages ? 'p.copy_origin_id, p.source_attribution, p.organization_id,' : ''}
    p.playback_url AS playbackUrl, p.title, p.original_filename AS originalFilename, p.description, p.adjustments, p.tags,
    p.description_source AS descriptionSource, p.tags_source AS tagsSource,
    ${includeEvidenceExcerpt ? 'p.detailed_description AS evidenceDescription,' : ''}
    ${includeEvidenceExcerpt && !textSubject ? 'pr.description AS evidenceAlbumDescription, pr.tags AS evidenceAlbumTags,' : ''}
    p.ocr_text AS ocrText, p.ai_status AS aiStatus, p.ai_error AS aiError,
    p.ai_started_at AS aiStartedAt, p.ai_finished_at AS aiFinishedAt,
    p.ai_score AS aiScore, p.ai_quality AS aiQuality, p.type,
    p.photographer_id AS photographerId,
    COALESCE(NULLIF(u.name, ''), NULLIF(u.nickname, '')) AS photographerName,
    p.capture_time AS captureTime, p.created_at AS createdAt, p.updated_at AS updatedAt`;
  const readPageRows = async () => {
    checkActive();
    const [rows] = await pool.query(
      `SELECT
         ${resultColumns},
         ${score.sql || '0'} AS relevanceScore
       ${baseFrom}
       ${whereSql}
       ${orderBy}
       LIMIT ? OFFSET ?`,
      [...score.params, ...whereParams, pageSize, offset]
    );
    checkActive();
    return rows;
  };
  const enrichRows = async rows => {
    checkActive();
    if (options.collegeWindow) return rows.map(row => ({ id: row.id }));
    const faceMap = faceSearchAllowed
      ? await loadFaceNamesForPhotos((rows || []).map((row) => row.id), orgId)
      : new Map();
    checkActive();
    const list = (rows || []).map((row) => {
      const mediaContext = { userId: options.userId, photoId: row.id };
      if (options.mediaWorkspaceId !== undefined) mediaContext.workspaceId = options.mediaWorkspaceId;
      const people = faceMap.get(Number(row.id)) || [];
      const tags = readPhotoTags(row.tags);
      const faceNames = people.map(person => person.name);
      const person = people.find(item => matchedPeople.some(match => Number(match.id) === Number(item.id)));
      // Only positive, applied conditions can be cited as the reason for a particular result.
      const matchEvidence = !showingRelated && !showingUnconfirmed && visualTerm
        ? { source: 'visual', text: visualTerm, ...(person && !visualRequest.anonymous ? { person: person.name } : {}) }
        : person ? { source: 'person', text: person.name }
          : findTextEvidence(row, tags, evidencePatterns, includeEvidenceExcerpt, textSubject?.credits);
      return {
        id: row.id,
        uuid: row.uuid,
        ...(selectingImages ? { selectionKey: photoSelectionKey(row, options.userId) } : {}),
        projectId: row.projectId,
        projectName: row.projectName || null,
        timelineSectionId: row.timelineSectionId || null,
        timelineSectionName: row.timelineSectionName || null,
        timelineSectionTime: row.timelineSectionTime || null,
        ...photoMediaFields(row, raw => raw ? buildMediaUrl(raw, mediaContext) : null),
        title: row.title || null,
        originalFilename: row.originalFilename || null,
        description: row.description || null,
        descriptionSource: row.descriptionSource || null,
        tagsSource: row.tagsSource || null,
        adjustments: parseJsonObject(row.adjustments),
        tags,
        ...(matchEvidence ? { matchEvidence } : {}),
        ocrText: row.ocrText || null,
        aiStatus: row.aiStatus || null,
        aiError: row.aiError || null,
        aiStartedAt: row.aiStartedAt || null,
        aiFinishedAt: row.aiFinishedAt || null,
        aiScore: row.aiScore === null || row.aiScore === undefined ? null : Number(row.aiScore),
        aiQuality: parseJsonObject(row.aiQuality),
        type: row.type,
        mediaType: getMediaKind(row),
        photographerId: row.photographerId || null,
        photographerName: row.photographerName || null,
        captureTime: row.captureTime || null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        relevanceScore: Number(row.relevanceScore) || 0,
        faceNames, personNames: faceNames,
        people,
      };
    });
    if (includeEvidenceExcerpt && !textSubject) {
      await addTranscriptEvidence(list, evidencePatterns);
      checkActive();
    }
    return list;
  };

  const makeResult = (list, total) => ({
    list,
    page,
    pageSize,
    total,
    hasMore: total === null ? null : page * pageSize < total,
    q: rawQuery,
    tokens: mustTerms,
    sort,
    search: {
      scope: options.scope || (projectId ? { type: 'album', id: projectId } : { type: 'workspace' }),
      mode: interpreted.aiUsed ? 'ai' : 'enhanced',
      aiUsed: interpreted.aiUsed,
      cached: interpreted.cached,
      degraded: Boolean(interpreted.fallbackReason),
      plan: {
        mustTerms,
        shouldTerms,
        excludeTerms: plan.excludeTerms,
        termGroups: plan.termGroups,
        people: explicitPersonTerms,
        ...(textSubject ? { photoTextTerm: plan.photoTextTerm } : {}),
        excludePeople: plan.excludePeople,
        peopleMode: plan.peopleMode,
        peopleOnly: plan.peopleOnly,
        personCount: plan.personCount,
        photographers: plan.photographers,
        projects: plan.projects,
        ...(plan.albumYear ? { albumYear: plan.albumYear } : {}),
        timelineSections: plan.timelineSections,
        mediaType: plan.mediaType,
        quality: plan.quality,
        ...(editorPick ? { editorPick } : {}),
        dateFrom: plan.dateFrom,
        dateTo: plan.dateTo,
        sort,
      },
      chips: describePhotoSearchPlan({ ...plan, mustTerms, editorPick }, matchedPeople),
      matchedPeople: matchedPeople.map((row) => ({
        id: String(row.id), name: row.name, photoCount: row.photoCount,
      })),
      unknownPeople: faceSearchAllowed ? plan.unknownPeople : [],
      relatedAvailable: total === 0 && !conflictingMedia && relatedEligible && !showingRelated && !showingUnconfirmed && !visualRequest,
      ...(visual ? { visual } : {}),
      ...(analysisProgress ? { analysisProgress } : {}),
      matchType: showingUnconfirmed ? 'unconfirmed' : showingRelated ? 'related' : 'strict',
      relaxed: showingRelated,
      relaxedHint: showingRelated ? `以下仅匹配人物与其他筛选条件，尚未确认「${visualTerms.join('、')}」` : null,
      notice: plan.faceSearchUnavailable ? '当前账号未获授权使用人脸检索。'
        : textSubject && list.length ? `「${plan.photoTextTerm}」仅匹配单张素材中的文字。`
        : plan.unknownPeople.length && (!matchedPeople.length || plan.peopleMode === 'all') ? `人物库中未找到：${plan.unknownPeople.join('、')}`
          : plan.identityUncertain ? '多人同框条件尚未完整识别，未自动放宽人物范围。'
            : visual ? (visual.unavailable ? '视觉核验暂不可用，未将未知条件作为匹配结果。'
              : `${visualRequest.anonymous ? '按画面内人物已有衣着分析匹配'
                : [...visualRequest.positive, ...visualRequest.negative].every(condition => condition.kind === 'color')
                  ? '衣着按目标人物核验' : '动作、持物等条件按目标人物核验'}；${visual.pending || 0} 张待核验，${visual.uncertain || 0} 张暂不能确认。${visualRequest.remainingMustTerms.length || visualRequest.remainingExcludeTerms.length ? '其他内容条件仍参考已有描述。' : ''}${visual.truncated ? '当前仅核验部分候选，请缩小相册或日期范围。' : ''}`)
            : matchedPeople.length && extractNegatedClothing(query).excludeTerms.length
              ? '衣着排除基于已有照片描述；同框人物或描述缺失时仍需核对。'
            : matchedPeople.length && visualTerms.length && list.length > 0 ? '人物与画面描述已匹配；同框时衣着、动作的归属仍需核对。' : null,
    },
  });

  if (typeof options.onProgress !== 'function') {
    const capture = options.collegeWindow?.capture;
    if (capture && !interpreted.fallbackReason) {
      const [rows] = await pool.query(`SELECT p.id, ${score.sql || '0'} AS relevanceScore ${baseFrom} ${whereSql}
        ${orderBy} LIMIT ?`, [...score.params, ...whereParams, capture + 1]);
      checkActive();
      if (rows.length <= capture) {
        const matchIds = rows.map(row => Number(row.id));
        return { ...makeResult(matchIds.slice(offset, offset + pageSize).map(id => ({ id })), matchIds.length), matchIds };
      }
    }
    const total = await countTotal();
    return makeResult(total > offset ? await enrichRows(await readPageRows()) : [], total);
  }
  const recheckResults = async batch => {
    if (!options.revalidateScope) return;
    checkActive();
    await options.revalidateScope();
    checkActive();
    if (!batch.length) return;
    const visible = await listVisibleSearchPhotos(pool, batch.map(row => row.id), options, { orgId, unitId, projectId });
    const byId = new Map(visible.map(row => [Number(row.id), Number(row.projectId)]));
    if (batch.some(row => byId.get(Number(row.id)) !== Number(row.projectId))) {
      throw new WorkspaceAccessError('SEARCH_SCOPE_CHANGED', 403);
    }
    checkActive();
  };
  if (!options.visualPollPersonId) {
    await recheckResults([]);
    await notify({ type: 'status', phase: 'searching', search: makeResult([], null).search });
  }
  // Rank the authorized page once so inserts, deletions or reanalysis cannot shift later frames.
  const rows = await readPageRows();
  const knownTotal = rows.length < pageSize && (offset === 0 || rows.length) ? offset + rows.length : undefined;
  if (options.visualPollPersonId) {
    // Polling publishes a complete page. Read and format it before the single live
    // authorization check, then send all of its frames together.
    const result = makeResult(await enrichRows(rows), await countTotal(knownTotal));
    await recheckResults(result.list);
    return result;
  }
  const list = [];
  // Verification refreshes publish only a complete page on the client. Enrich once,
  // while keeping the same bounded frame size and disconnect handling.
  const snapshot = options.snapshot && rows.length ? await enrichRows(rows) : null;
  for (let start = 0; start < rows.length;) {
    const end = start + (start ? 64 : 8);
    const batch = snapshot ? snapshot.slice(start, end) : await enrichRows(rows.slice(start, end));
    await recheckResults(batch);
    list.push(...batch);
    await notify({ type: 'results', data: makeResult(batch, null) });
    start = end;
  }
  if (knownTotal === undefined) await notify({ type: 'status', phase: 'counting' });
  const total = await countTotal(knownTotal);
  await recheckResults(list);
  return makeResult(list, total);
}

module.exports = {
  addTranscriptEvidence,
  escapeLikeToken,
  searchPhotos,
  textMatch,
  tokenizeLiteralQuery,
};
