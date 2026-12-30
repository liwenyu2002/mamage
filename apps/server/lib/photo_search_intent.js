const { heuristicPhotoSearchPlan, normalizePhotoSearchPlan, photoSearchDates, extractNegatedClothing, extractSinglePersonQuery,
  extractMediaWords } = require('./ai_photo_search');
const { visualCondition, heldObjectRelation } = require('./person_visual_evidence');

const EQUIVALENTS = [
  ['发言', '演讲', '讲话', '致辞'],
  ['合影', '合照', '集体照'],
  ['多人', '多人照', '多人照片', '多个人'],
  ['颁奖', '授奖'],
  ['签约', '签署协议'],
];

function unique(values, limit = 8) {
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))].slice(0, limit);
}

function equivalents(term) {
  const group = EQUIVALENTS.find(values => values.includes(term));
  if (group) return unique([term, ...group]);
  const clothing = term.match(/^(?:穿着?|身穿)?(红|蓝|白|黑|黄|绿|紫|粉|灰)(?:色)?(?:的)?(?:衣服|衣|服装|上衣)$/);
  if (clothing) return unique([term, ...['衣', '色衣服', '色上衣', '色外套', '色衬衫', '色服装', '色T恤'].map(suffix => clothing[1] + suffix)]);
  return [term];
}

function removeNames(text, names) {
  return [...names].sort((a, b) => b.length - a.length)
    .reduce((value, name) => value.replace(namePattern(name, '(?:老师|同学|先生|女士)?'), ' '), text);
}

function namePattern(name, suffix = '') {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${/^[a-z0-9]/i.test(name) ? '(?<![a-z0-9])' : ''}${escaped}${/[a-z0-9]$/i.test(name) ? '(?![a-z0-9])' : ''}${suffix}`, 'gi');
}

const spaceNormalized = text => String(text || '').replace(/\s+/gu, ' ').trim();
const nameKey = text => spaceNormalized(text).toLowerCase();
const ALBUM_YEAR = /(?<![\d-])(20\d{2})(?:\s*年(?!\s*\d{1,2}\s*月)|(?=\s|$))(?!\d)/u;

function localAlbumName(text) {
  const remaining = photoSearchDates(text).remaining.replace(ALBUM_YEAR, ' ');
  const explicit = remaining.match(/《([^《》]{2,60})》|(?:^|\s)相册\s*[：:]\s*([^，。；,;]{2,60})|(?:^|\s)([^，。；,;]{2,60}?)\s*相册(?:里|中|内)?(?=\s|$)/u);
  if (explicit) return spaceNormalized(explicit[1] || explicit[2] || explicit[3]);
  const phrase = cleanContent(remaining.replace(/(?:穿(?:着)?|身穿)([^\s，。；,;]+)\s*$/, (original, clothing) =>
    visualCondition(clothing) ? ' ' : original)).split(/\s+/).filter(term => !visualCondition(term)).join(' ')
    .replace(/^(?:in|at)\s+|(?:里|中|内)$/gi, '').replace(/^[\s，、,]+|[\s，、,]+$/g, '');
  if (/^[A-Z][A-Z0-9-]{2,11}$/.test(phrase)
    || /^[\p{Script=Han}A-Za-z0-9·＆&-]{2,48}(?:交流会|研讨会|分享会|发布会|运动会|典礼|论坛|年会|协会|社)$/u.test(phrase)
    || /^(?:[\w-]+\s+){1,6}(?:summit|forum|conference|ceremony)$/i.test(phrase)) return phrase;
  return null;
}

function negativeSpans(query) {
  return [...query.matchAll(/(?:不要|排除|不含|去掉|不包括|没有|除了)([^，。；！？,;!?]{1,40})/g)].map(match => match[1]);
}

// A short, standalone name can constrain *where* to look for text. It cannot
// create a person ID. Real names (including names that are also common words)
// are resolved against the scoped registry before applying these heuristics.
const SHORT_NAME = /^[赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦马苗方俞任袁柳鲍史唐费薛雷贺倪汤滕殷罗毕郝安常傅齐康余顾孟黄穆萧尹姚邵汪祁毛戴宋熊纪舒董梁杜阮蓝闵季贾江童郭林钟徐邱高夏蔡田樊胡霍万卢莫房解应丁邓洪包左石崔吉龚程邢裴陆翁段侯龙黎白廖叶曾谭肖赖文易武向付温欧于梅杭辛靳岳刘兰邝闫庄颜阎覃郁骆屈沙卓蔺荀尉聂邰申曲席宁缪盛景祝关成耿隋储]\p{Script=Han}{1,2}$/u;
const COMPOUND_NAME = /^(?:欧阳|司马|上官|诸葛|夏侯|东方|皇甫|尉迟|慕容|司徒|令狐|公孙)\p{Script=Han}{1,2}$/u;
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const eventTerm = term => /(?:活动|招新|组织|协会|俱乐部|典礼|仪式|讲座|论坛|晚宴|展览|庆典|开幕|闭幕|比赛|运动|[会赛节团社])$/u.test(term);
const campusTerm = term => eventTerm(term) || /(?:大学|学院|年级|校区|校园|中心|广场|操场|食堂|教学|图书|志愿者|新媒体|公众号|账号|[校馆楼园路站队班系部])$/u.test(term);

function likelyName(term) {
  if (campusTerm(term) || visualCondition(term) || /(?:色|大褂|衬衣|衣服)$/.test(term)) return false;
  if (COMPOUND_NAME.test(term)) return true;
  if (!SHORT_NAME.test(term)) return false;
  // A surname with a title (张老师) can be a single dictionary token.
  if (/(?:老师|同学|先生|女士|[一二三四五六七八九十])$/.test(term)) return true;
  // Keep dictionary words such as 田径、文化、马拉松 available to album search.
  return words.segment(term).containing(0).segment.length === 1;
}

// Split only bounded suffixes after a plausible full name. Two-character
// prefixes are often activity labels or club abbreviations (文创招新).
const compactSubject = /^(\p{Script=Han}{3,4}(?:老师|同学|先生|女士)?)(?:招新(?:活动)?|发言|演讲|讲话|致辞|颁奖|授奖|签约)$/u;

function localNames(terms) {
  return terms.flatMap(term => term.replace(/^(?:一下|摄影师|摄影者|拍摄者|摄影)\s*[：:]?/, '')
    .split(/(?:拍摄的?|拍的?|和|与|跟|在|的|或者|或|同框|一起|合影|合照|穿着?)/))
    .map(term => term.replace(compactSubject, '$1').replace(/(?<=\p{Script=Han}{2})(?:老师|同学|先生|女士)$/u, ''))
    .filter(likelyName);
}

function isPhotographer(query, name) {
  for (const match of query.matchAll(namePattern(name))) {
    if (/(?:摄影师|摄影者|拍摄者|摄影|拍摄)\s*[：:]?\s*$/.test(query.slice(0, match.index))
      || /^\s*(?:拍的|拍摄)/.test(query.slice(match.index + name.length))) return true;
  }
  return false;
}

function cleanContent(value) {
  return photoSearchDates(value).remaining
    .replace(/(衣服|服装|上衣|外套|衬衫|T恤|短袖|连衣裙|裙子)(?:的)?(?:人物|人)(?=\s|[，。！？；、,!?;]|$)/gi, '$1')
    .replace(/(?:只有|仅有|只出现|单独|独自|单人(?:照|照片)?|不要其他人|没有其他人|不要|排除|不含|去掉|不包括|一下)/g, ' ')
    .replace(/^(?:\s*(?:请|麻烦|帮我|给我|找一下|找出|查找|搜索|检索|看看|看一下|找))+/g, ' ')
    .replace(/(?:活动现场|活动里|活动中|画面中)/g, ' ')
    .replace(/(?:穿(?:着)?(?:的)?|身穿(?:的)?)(?=[红蓝白黑黄绿紫粉灰])/g, ' ')
    .replace(/(?:的)?(?:照片|图片|相片|单人照)(?=\s|$)|(?:的(?=\s|$))/g, ' ')
    .replace(/[，。！？；、,!?;|]+/g, ' ')
    .replace(/^[\s的在和与跟、]+|[\s的在和与跟、]+$/g, '').replace(/\s+/g, ' ').trim();
}

function isSimpleIdentityQuery(query, registry) {
  if (!registry.length) return false;
  const remainder = removeNames(query, registry.map(person => person.name))
    .replace(/(?:的|照片|图片|相片|单人照|单人|只有|仅有|单独|一起|同框|合影|和|与|跟|、|\s)/g, '');
  // A request for a group photo is a visual condition, not just an identity constraint.
  return !remainder && !/合影|合照/.test(query);
}

// Parse the editor's explicit pick separately so a model cannot turn it into an AI score.
function splitEditorPickQuery(query) {
  const match = /(排除|去掉|不含|不要|没有|不是|并非|未经|未被|未|非)?(?:被)?(?:人工推荐|编辑推荐|已?标(?:记)?为推荐)(?:过|标签|标记)?(?:的|(?=$|[\s，。！？、,!?]|照片|图片|相片|视频|录像))/.exec(query);
  if (!match) return { remaining: query, editorPick: null };
  let remaining = (query.slice(0, match.index) + ' ' + query.slice(match.index + match[0].length)).trim();
  const simple = /^(?:(?:请|帮我)?(?:找|搜索)|只看|仅看)?\s*(照片|图片|相片|视频|录像)?$/.exec(remaining);
  if (simple) remaining = simple[1] ? '只看' + simple[1] : '';
  return { remaining, editorPick: match[1] ? 'exclude' : 'include' };
}

function canResolvePhotoSearchLocally(query, registry) {
  if (isSimpleIdentityQuery(query, registry)) return true;
  const plan = resolveSearchIntent(query, heuristicPhotoSearchPlan(query), registry, { localTerms: true });
  if ((plan.quality !== 'any' || plan.mediaType !== 'all') && !plan.people.length
    && !plan.mustTerms.length && !plan.excludeTerms.length && !plan.unknownPeople.length) return true;
  if (plan.personCount === 1 && !plan.people.length && !plan.mustTerms.length && !plan.excludeTerms.length) return true;
  if (!plan.people.length && !plan.unknownPeople.length && [...plan.mustTerms, ...plan.excludeTerms].length
    && [...plan.mustTerms, ...plan.excludeTerms].every(term => visualCondition(term)?.kind === 'color')) return true;
  if ((plan.photoTextTerm || plan.mediaType !== 'all') && !plan.excludeTerms.length
    && plan.mustTerms.every(term => term === plan.photoTextTerm || campusTerm(term))) return true;
  if (!plan.people.length || plan.unknownPeople.length || plan.identityUncertain) return false;
  // Skip the LLM only when every remaining condition has a known, bounded interpretation.
  // Unrecognized prose and ambiguous requests still use the model.
  const bounded = term => plan.contextTerms.includes(term) || equivalents(term).length > 1 || visualCondition(term)?.kind === 'color'
    || (plan.people.length === 1 && heldObjectRelation(term));
  return plan.mustTerms.every(bounded) && plan.excludeTerms.every(bounded);
}

// A shorter profile or model token cannot stand in for a longer name in the query.
function resolveSubjects(query, plan, registry, terms, negatives) {
  const stated = name => namePattern(name).test(query);
  const negative = name => negatives.some(span => namePattern(name).test(span));
  const candidates = localNames(terms);
  const mentions = [...new Set([...candidates, ...registry.map(person => person.name)].filter(stated))];
  const completeName = name => {
    const longer = mentions.filter(other => other.length > name.length && namePattern(name).test(other));
    return longer.length ? namePattern(name).test(removeNames(query, longer)) : stated(name);
  };
  // A model can suggest a role, but cannot turn a bare subject into a photographer.
  const photographers = unique([...plan.photographers, ...mentions]
    .filter(name => completeName(name) && isPhotographer(query, name)), 4);
  const known = registry.filter(person => completeName(person.name) && !isPhotographer(query, person.name));
  const excludedNames = unique([
    ...known.filter(person => negative(person.name)).map(person => person.name),
    ...plan.excludePeople.filter(stated),
  ], 6);
  const unknown = [...plan.people, ...candidates].filter(name => completeName(name) && !negative(name)
    && equivalents(name).length === 1 && !campusTerm(name) && !visualCondition(name) && !isPhotographer(query, name)
    && !known.some(person => nameKey(name) === nameKey(person.name)));
  const names = unique([...known.filter(person => !negative(person.name)).map(person => person.name), ...unknown], 6);
  const unknownPeople = names.filter(name => !known.some(person => nameKey(person.name) === nameKey(name)));
  return { names, known, unknownPeople, photographers, excludedNames };
}

// Resolve identity from the authorized registry, never from model-invented names.
// The returned groups are OR within a concept and AND between concepts.
function resolveSearchIntent(query, rawPlan, registry = [], { faceSearchAllowed = true, localTerms = false } = {}) {
  query = spaceNormalized(query);
  const plan = normalizePhotoSearchPlan(rawPlan, query);
  const heuristic = heuristicPhotoSearchPlan(query);
  const clothing = extractNegatedClothing(query);
  const { names, known, unknownPeople, photographers, excludedNames } =
    resolveSubjects(query, plan, registry, heuristic.mustTerms, negativeSpans(clothing.remaining));
  const overlapsSubject = term => names.some(name => namePattern(name).test(term));
  const projectTerms = plan.projects.filter(term => !overlapsSubject(term) && (!campusTerm(term) || /《|相册/.test(query)));
  const timelineSections = plan.timelineSections.filter(term => !overlapsSubject(term) && (!campusTerm(term) || /环节/.test(query)));
  const subjects = [...names, ...excludedNames, ...photographers, ...timelineSections];
  const inferredAlbum = names.length && localAlbumName(extractMediaWords(removeNames(clothing.remaining, subjects)).remaining);
  const projects = inferredAlbum ? [inferredAlbum] : projectTerms;
  const yearMatch = projects.length ? ALBUM_YEAR.exec(query) : null;
  const albumYear = yearMatch ? Number(yearMatch[1]) : null;
  const stripYear = text => albumYear ? text.replace(ALBUM_YEAR, ' ') : text;
  const allNames = unique([...subjects, ...projects, ...projectTerms], 24);
  const stripped = removeNames(stripYear(clothing.remaining), allNames)
    .replace(/[《》]/g, ' ').replace(/(?:不要|排除|不含|去掉|不包括|没有)\s*(?=[，。；！？,;!?]|$)/g, ' ');
  const fallback = heuristicPhotoSearchPlan(stripped);
  const nameParts = new Set(known.flatMap(({ name }) => name.includes(' ') ? nameKey(name).split(' ') : []));
  const content = term => {
    let value = extractMediaWords(removeNames(stripYear(term), allNames)).remaining.replace(/[《》]/g, ' ');
    if (heuristic.personCount === 1) value = extractSinglePersonQuery(value).remaining
      .replace(/独自一人|独自|单个人|一个人|个人照|一人/g, ' ');
    if (names.length) value = value.replace(/同框|一起/g, ' ');
    if (projects.length) value = value.replace(/相册(?:中|里|内)?\s*[：:]?/g, ' ')
      .replace(/^(?:\s*(?:in|at)(?:\s|$))|^\s*[里中内](?=\s|$)/gi, ' ');
    if (timelineSections.length) value = value.replace(/环节(?:中|里|内)?/g, ' ');
    if (photographers.length) value = value.replace(/(?:摄影师|摄影者|拍摄者|摄影)\s*[：:]?|拍摄的|拍的|拍摄|(?:^|\s)拍(?=\s|$)/g, ' ');
    return cleanContent(value);
  };
  const localPositiveTerms = unique(fallback.mustTerms.map(content).filter(Boolean));
  // Explicit garment negation must not turn model paraphrases into positive keywords.
  const boundedClothingNegation = clothing.excludeTerms.length > 0
    && localPositiveTerms.every(term => equivalents(term).length > 1);
  let mustTerms = boundedClothingNegation || (localTerms && (names.length || projects.length || photographers.length)) ? [...localPositiveTerms]
    : unique(plan.mustTerms.flatMap(term => content(term).split(/\s+/)).filter(term =>
      term && (!nameParts.has(nameKey(term)) || namePattern(term).test(stripped))));
  const specificGarments = localPositiveTerms.filter(term => visualCondition(term)?.garment);
  const garmentConditions = specificGarments.map(visualCondition);
  mustTerms = unique([...mustTerms.filter(term => {
    const condition = visualCondition(term);
    return !garmentConditions.some(garment => garment.value === condition?.value);
  }), ...specificGarments]);
  const relations = names.length === 1 ? localPositiveTerms.filter(heldObjectRelation) : [];
  if (relations.length) {
    const canonical = value => value.replace(/麦克风/g, '话筒');
    // Keep the original subject/verb/object together even when the model returns independent scene keywords.
    mustTerms = unique([...mustTerms.filter(term => !relations.some(relation =>
      canonical(relation).includes(canonical(term)) || /^(?:拿|持|举|握|捧|抱|拎)(?:着|起|住|有)?$/.test(term))), ...relations]);
  }
  const shouldTerms = boundedClothingNegation ? []
    : unique(plan.shouldTerms.map(content).filter(Boolean), 12);
  // AI failure and incorrect entity-only parsing still retain the remaining visual request.
  if (!mustTerms.length && (names.length || heuristic.mediaType !== 'all')) {
    mustTerms.push(...localPositiveTerms);
  }
  // A separate event keyword limits the activity even in semantic/related mode.
  const contextTerms = localPositiveTerms.filter(term => campusTerm(term) && (names.length || heuristic.mustTerms.includes(term)));
  const peopleOnly = plan.peopleOnly || heuristic.peopleOnly;
  const identityUncertain = names.length === 1 && /(?:同框|一起)/.test(query) && /(?:和|与|跟)/.test(query) && mustTerms.length > 0;
  // An unregistered keyword could also be an account or nickname. Search readable
  // asset text without claiming an identity, even if face lookup is disabled.
  // Never substitute text for an explicit face, co-occurrence or exclusivity query.
  const needsBinding = [...mustTerms, ...plan.excludeTerms, ...heuristic.excludeTerms]
    .some(term => visualCondition(term) || heldObjectRelation(term));
  const photoTextTerm = names.length === 1 && unknownPeople.length && !peopleOnly && !heuristic.personCount
    && !excludedNames.length && !/人脸|出镜|同框|一起/.test(query) && (faceSearchAllowed || !needsBinding) ? names[0] : null;
  const people = photoTextTerm ? [] : names;
  mustTerms = unique([photoTextTerm, ...contextTerms, ...mustTerms]);
  const groups = mustTerms.map(term => {
    if (term === photoTextTerm) return [term];
    const alternatives = plan.termGroups.find(group => group[0] === term);
    const condition = visualCondition(term);
    const allowed = (alternatives || []).slice(1).filter(value => {
      if (overlapsSubject(value)) return false;
      if (!condition?.garment) return true;
      const alternative = visualCondition(value);
      return alternative?.garment === condition.garment && alternative.value === condition.value;
    });
    return unique([term, ...allowed, ...equivalents(term)], 8);
  });
  const exclusions = unique([...plan.excludeTerms, ...heuristic.excludeTerms])
    .map(term => cleanContent(removeNames(term, excludedNames)))
    .filter(term => term && term !== '其他人');
  const modelAlbumDates = albumYear && plan.dateFrom === `${albumYear}-01-01` && plan.dateTo === `${albumYear}-12-31`;
  return {
    ...plan, mustTerms, shouldTerms, termGroups: groups, excludeTerms: unique(exclusions),
    projects, photographers, timelineSections, albumYear, contextTerms, photoTextTerm,
    excludePeople: excludedNames, people,
    peopleMode: names.length > 1 ? (/(?:或者|或是|任一|或)/.test(query) ? 'any' : 'all') : plan.peopleMode,
    peopleOnly,
    personCount: heuristic.personCount,
    mediaType: heuristic.mediaType !== 'all' ? heuristic.mediaType : plan.mediaType,
    quality: heuristic.quality !== 'any' ? heuristic.quality : plan.quality,
    sort: heuristic.sort !== 'relevance' ? heuristic.sort : plan.sort,
    dateFrom: heuristic.dateFrom || (modelAlbumDates ? null : plan.dateFrom),
    dateTo: heuristic.dateTo || (modelAlbumDates ? null : plan.dateTo),
    unknownPeople: photoTextTerm ? [] : unknownPeople,
    identityUncertain,
    faceSearchUnavailable: !faceSearchAllowed && Boolean(people.length || excludedNames.length || peopleOnly || heuristic.personCount),
  };
}

module.exports = { splitEditorPickQuery, resolveSearchIntent, equivalents, isSimpleIdentityQuery, canResolvePhotoSearchLocally,
  nameKey, spaceNormalized };
