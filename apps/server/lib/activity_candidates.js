const { normalizeUrl } = require('./activity_values');
const { dateTimestamp } = require('./wechat_monitor_content');

const DAY = 86400000;
const BEFORE = 14, AFTER = 30;
const TEXT_LIMIT = 2000, RESULT_LIMIT = 20;
const ALBUM_DESCRIPTION_LIMIT = 2000;
const chinaDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const clean = value => String(value || '').replace(/[\s\u0000-\u001f]+/g, ' ').trim();
// 中文和数字间可有空格，英文词之间要保留边界。
const fold = value => clean(value).normalize('NFKC').replace(/(?<![a-z]) | (?![a-z])/gi, '');
const letters = value => fold(value.replace(/[^\p{L}\p{N}]+/gu, ' '));
const validId = value => Number.isSafeInteger(value) && value > 0;

const EDITION = /第([0-9零〇一二两三四五六七八九十百千]{1,6})(期|届|季|场|讲|次|站)|(?<!\d)(\d{1,4})(期|届)(?!待|望|间|限)|(?:vol|no)\.?(\d{1,5})/gi;
const YEAR = /(?<!\d)(?:19|20)\d{2}(?![\d人位名余多])年?/g;
const DATE = /(?<!\d)(?:(\d{4})[年./-])?(\d{1,2})月(\d{1,2})[日号]?|(?<!\d)(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?!\d)/g;
const GENERIC = [
  /大学生|大学|学院|学校|高校|校园|全校|学生|师生|老师|教师|同学|新生|嘉宾|集体|领导/g,
  // 多校共有的赛事名称需要主办方或专有赛事名，只有年份和赛种不足以推荐。
  /(?:足球|篮球|排球|网球|乒乓球|羽毛球|田径)(?:联赛|比赛|友谊赛|锦标赛|赛)|运动会/g,
  /年度|春季|秋季|系列|主题|专题|学术|讲座|大讲堂|讲堂|报告会|交流会?|分享会?|研讨会|座谈会|工作|会议|大会|年会|分?论坛|仪式|活动|[主分]?会场/g,
  /现场|举办|举行|开展|圆满|成功|新闻|报道|回顾|预告|通知|精彩|照片|合影|拍摄|花絮|总结|记录|纪实|相册|图集|致辞|发言|讨论|\d/g,
];

function editionNumber(value) {
  const digits = value.replace(/[零〇一二两三四五六七八九]/g, ch => '零一二三四五六七八九'.indexOf(ch.replace('两', '二').replace('〇', '零')));
  let total = 0, digit = 0;
  for (const ch of digits) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[ch];
    if (unit) { total += (digit || 1) * unit; digit = 0; }
    else digit = digit * 10 + Number(ch);
  }
  return total + digit;
}

function editions(text) {
  const found = new Map();
  for (const [, chinese, unit, numeric, suffix, vol] of text.matchAll(EDITION)) {
    const key = unit || suffix || '期';
    const number = editionNumber(chinese || numeric || vol);
    // 同一单位出现多种编号时，不能用往期链接或下期预告为本期作证。
    found.set(key, found.has(key) && found.get(key) !== number ? null : number);
  }
  return found;
}

function topicName(text) {
  return letters(text.replace(DATE, '').replace(EDITION, '').replace(YEAR, '')
    .replace(/活动回顾|活动预告|回顾|预告|现场照片|会务拍摄|相册|图集/g, ''));
}

function topic(text) {
  const name = topicName(text);
  const specific = GENERIC.reduce((value, pattern) => value.replace(pattern, ''), name);
  if (name.length < 3 || !/\p{Script=Han}{2}|[a-z]{3}/iu.test(specific)) return null;
  // name 只含字母、数字和空格。英文缩写不能从另一个英文词中截取。
  const left = /^[a-z]/i.test(name) ? '(?<![a-z])' : '';
  const right = /[a-z]$/i.test(name) ? '(?![a-z])' : '';
  // “我校团代会”等跨校通用名称只能用来核对更具体的正式标题。
  const needsOrganization = /^(?:[我本][校院])?团代会$/.test(specific);
  return { name, pattern: new RegExp(left + name + right, 'iu'), needsOrganization };
}

// 同一主体的正式团名与简称共用一条检索线索，保留主办单位及届次。
function shortTitle(text) {
  return text.replace(/(?:中国共产主义青年团|共青团)([\p{Script=Han}\da-z]{2,48}?)代表大会/giu, '$1团代会');
}

const REPORT_END = /(?:胜利|顺利|成功|圆满)?(?:召开|举行|举办|开幕|闭幕|落幕)$/;
function reportTitle(text) {
  return shortTitle(text).replace(/[!。！]+$/, '').replace(REPORT_END, '');
}

function nonEventDate(before, after) {
  return /(?:报名|截止|截稿|发布|推送|上传|发稿)(?:时间|日期)?[:至为于]?$/.test(before) ||
    /^(?:上午|下午|中午|晚上)?(?:截止|发布|推送|开放报名|报名|上传|发稿)/.test(after);
}

// 只采信明确标注的举办日期，或含同一主题和举办动作的导语。年份不能从当前时间补。
function descriptionDate(text, names, heading) {
  if (!text || text.length > 300) return null;
  const dates = [...text.matchAll(DATE)];
  if (dates.length !== 1) return null;
  const [match] = dates;
  const [, y, m, d, isoY, isoM, isoD] = match;
  const before = text.slice(0, match.index), after = text.slice(match.index + match[0].length);
  if (!isoY && !/[日号]$/.test(match[0])) return null;
  if (nonEventDate(before, after) || /^(?:至|到|[-~—、]\d)/.test(after)) return null;
  if (!/^(?:活动|举办|开幕|会议|讲座)(?:时间|日期)[:为]?$/.test(before)) {
    if (before && !/于$/.test(before)) return null;
    if (!/召开|举行|举办|开展|开幕/.test(text) || !heading.pattern.test(topicName(shortTitle(text)))) return null;
    if ([...editions(names + '\n' + text).values()].some(n => !n)) return null;
  }
  const years = new Set((names.match(YEAR) || []).map(year => year.slice(0, 4)));
  if (y || isoY) {
    if (!/^(?:19|20)/.test(y || isoY)) return null;
    years.add(y || isoY);
  }
  if (years.size !== 1) return null;
  const [year] = years;
  const date = [year, (m || isoM).padStart(2, '0'), (d || isoD).padStart(2, '0')].join('-');
  try { dateTimestamp(date); } catch { return null; }
  return date;
}

function albumClues(event) {
  const known = { date: event.date || null };
  if (event.sectionId != null || clean(event.sectionName) || typeof event.albumDescription !== 'string') return known;
  const [first, lead] = event.albumDescription.slice(0, ALBUM_DESCRIPTION_LIMIT).split(RELATED_HEADING, 1)[0]
    .split(/[\r\n。！？]+/).filter(line => line.trim()).slice(0, 2)
    .map(line => fold(line.replace(/\s+\d{1,2}[:：]\d{2}(?::\d{2})?/g, '')));
  const name = fold(event.name), album = fold(event.albumTitle), primary = topic(reportTitle(name));
  if (!first || !primary) return known;
  const names = [name, album, first].join('\n');
  // 单行举办时间可以补日期，不能把整段说明当成要求逐字命中的标题。
  if (first.match(DATE)) return { date: known.date || descriptionDate(first, names, primary) };
  if (first.length > 120) return known;
  const title = reportTitle(first), heading = topic(title);
  if (!heading || heading.needsOrganization || !primary.pattern.test(heading.name)) return known;
  const collection = topic(reportTitle(album));
  if (collection && primary.pattern.test(collection.name) && !collection.pattern.test(heading.name)) return known;
  if (!REPORT_END.test(first) && !/代表大会$/.test(first) &&
    !(lead && heading.pattern.test(topicName(shortTitle(lead))))) return known;
  const issues = editions(title);
  for (const [unit, number] of editions(names)) {
    if (!number || issues.get(unit) !== number) return known;
  }
  return { title, date: known.date || descriptionDate(lead, names, heading) };
}

function clues(event) {
  const { date, title } = albumClues(event);
  const name = fold(event.name), section = fold(event.sectionName), album = fold(event.albumTitle);
  const primary = topic(name), part = topic(section), collection = topic(album);
  const subject = primary || part || collection;
  if (!subject || (subject.needsOrganization && !title)) return null;
  // 大会名与分场名可分别出现在标题、正文中。两者都有辨识度时，必须同时命中。
  const parts = name.split(/[|丨:·—()]/).map(topic).filter(Boolean);
  const required = parts.length > 1 ? parts : [subject];
  const issues = editions([name, section, title].join('\n'));
  if ((!primary && !part && !issues.size) || [...issues.values()].some(n => !n)) return null;
  const yearSource = title ? [name, album, title].join('\n') : name;
  const year = date?.slice(0, 4) || yearSource.match(YEAR)?.[0].slice(0, 4);
  const day = date ? dateTimestamp(date) : null;
  const first = day ?? (year && dateTimestamp(year + '-01-01'));
  const last = day ?? (year && dateTimestamp(year + '-12-31'));
  const from = first == null ? 1 : first - BEFORE * DAY;
  const until = last == null ? Infinity : last + (AFTER + 1) * DAY - 1;
  const extra = [part, collection].filter(term => term && !subject.name.includes(term.name));
  if (extra.length === 2 && part.name === collection.name) extra.pop();
  return { required, extra, issues, year, day, from, until,
    heading: title && topicName(title), inferred: date && (!event.date || event.dateFromDescription) };
}

function dateEvidence(fields, day) {
  if (day == null) return null;
  const [year, month, date] = chinaDay(day).split('-').map(Number);
  // 标题中的明确日期优先于摘要和正文。排除报名、截稿、推送等非举办日期。
  for (const field of fields) {
    const dates = [];
    for (const match of field.matchAll(DATE)) {
      const before = field.slice(Math.max(0, match.index - 10), match.index);
      const after = field.slice(match.index + match[0].length);
      if (nonEventDate(before, after)) continue;
      const [, y, m, d, isoY, isoM, isoD] = match;
      const same = Number(y || isoY || year) === year && Number(m || isoM) === month && Number(d || isoD) === date;
      if (/(活动|举办|开幕|会议|讲座)(时间|日期)[:为]?$/.test(before) || /^(举行|举办|开幕)/.test(after)) return same;
      dates.push(same);
    }
    if (dates.length) return dates.includes(true);
  }
  return null;
}

function excerpt(value, limit) {
  const text = clean(value);
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// 观察库用换行保留段落。只在独立的推荐栏标题处截断，避免引用的另一篇推送干扰日期、期次。
const RELATED_HEADING = /\n[ \t\u3000]*[【[]?(?:往期回顾|往期推荐|推荐阅读|相关阅读|延伸阅读)[】\]]?[ \t\u3000]*(?:[:：\r\n]|$)/;
function bodyText(row) {
  return String(row.plainText || '').slice(0, TEXT_LIMIT).split(RELATED_HEADING, 1)[0];
}

function candidate(row, reason) {
  const title = excerpt(row.title, 255);
  if (!title) return null;
  let identity;
  if (row.reportKey != null) {
    if (row.articleId != null || row.intelId != null || typeof row.reportKey !== 'string' ||
      !/^[0-9a-f]{64}$/.test(row.reportKey)) return null;
    identity = { reportKey: row.reportKey };
  } else if (row.intelId != null) {
    identity = { intelId: Number(row.intelId), version: row.version };
    if (!validId(identity.intelId) || !/^[0-9a-f]{64}$/.test(identity.version)) return null;
  } else {
    identity = { articleId: Number(row.articleId), revisionId: Number(row.revisionId) };
    if (!validId(identity.articleId) || !validId(identity.revisionId)) return null;
  }
  let url;
  try { url = normalizeUrl(row.url); } catch { return null; }
  return { ...identity, title, url, channel: identity.reportKey ? '其他' : row.channel, publishedAt: row.publishedAt || null,
    summary: excerpt(row.summary || bodyText(row), 200), reason };
}

function match(clue, row) {
  const { required, extra, issues, day, year } = clue;
  let published;
  try { published = row.publishedAt ? dateTimestamp(row.publishedAt) : null; } catch { return null; }
  if (published != null && (published < clue.from || published > clue.until)) return null;
  const offset = day != null && published != null ? (published - day) / DAY : null;
  const fields = [row.title, row.summary, bodyText(row)].map(fold);
  const names = fields.map(letters);
  const reasons = [];
  let source = 0;
  if (clue.heading) {
    // 描述补全的正式名称必须在标题中完整命中。正文不能补齐标题缺少的编号。
    if (topicName(reportTitle(fields[0])).toLowerCase() !== clue.heading.toLowerCase()) return null;
    reasons.push(`标题与相册描述的主题“${clue.heading}”一致`);
  } else {
    for (const term of required) {
      const index = names.findIndex(text => term.pattern.test(text));
      if (index < 0) return null;
      reasons.push(`${['标题', '摘要', '正文'][index]}提及“${term.name}”`);
      source = Math.max(source, index);
    }
  }
  const found = editions(clue.heading ? fields[0] : fields.join('\n'));
  if (clue.heading && found.size !== issues.size) return null;
  for (const [unit, number] of issues) {
    if (found.get(unit) !== number) return null;
    reasons.push(`同为第${number}${unit}`);
  }
  const years = fields[0].match(YEAR) || fields[source].match(YEAR);
  if (year && years && !years.some(item => item.startsWith(year))) return null;
  const sameDate = dateEvidence(fields, day);
  if (sameDate === false) return null;
  if (clue.inferred) reasons.push(`相册描述推测活动日为${chinaDay(day)}，待核对`);
  if (sameDate) {
    const [, m, d] = chinaDay(day).split('-');
    reasons.push(`文中日期与活动日一致（${Number(m)}月${Number(d)}日）`);
  }
  let score = [6, 4, 3][source] + (sameDate ? 8 : 0);
  for (const term of extra) {
    if (names.some(text => term.pattern.test(text))) {
      reasons.push(`同时提及“${term.name}”`);
      score += 1;
    }
  }
  if (offset != null) reasons.push(offset === 0 ? '活动当天发布' : `活动${offset < 0 ? '前' : '后'} ${Math.abs(offset)} 天发布`);
  if (day == null) reasons.push('活动日期待核对');
  return { score, distance: offset == null ? Infinity : Math.abs(offset), reason: reasons.join('，') };
}

function rankCandidates(event, rows, excludedUrls) {
  return rank(clues(event), rows, excludedUrls);
}

// For reverse discovery require both pieces of evidence in one sentence.
// Publication dates, another event in the next paragraph and generic names
// cannot supply the missing evidence.
function mentionsAlbum({ title, day }, article, sentences) {
  if (!day || /预告|报名|征集|招募/.test(article.title)) return false;
  const clue = clues({ name: title, date: day });
  const name = topic(fold(title));
  if (!clue || !name || name.name.length < 4 || name.needsOrganization) return false;
  return sentences.some(sentence => {
    if (sentence.length > 200 || /往届|去年|预告|报名|资料图/.test(sentence)) return false;
    const text = fold(sentence);
    if (!name.pattern.test(letters(text)) || !dateEvidence([text], clue.day)) return false;
    return !!match(clue, { title: article.title, publishedAt: article.publishedAt, plainText: sentence });
  });
}

function rank(clue, rows, excludedUrls = new Set()) {
  if (!clue) return [];
  const matches = [];
  for (const row of rows) {
    const evidence = match(clue, row);
    if (!evidence) continue;
    const item = candidate(row, evidence.reason);
    if (item && !excludedUrls.has(item.url)) matches.push({ ...evidence, item });
  }
  matches.sort((a, b) => b.score - a.score || a.distance - b.distance ||
    (b.item.publishedAt || '').localeCompare(a.item.publishedAt || '') ||
    (b.item.articleId ?? b.item.intelId ?? 0) - (a.item.articleId ?? a.item.intelId ?? 0) ||
    (b.item.revisionId || 0) - (a.item.revisionId || 0) ||
    (a.item.reportKey || '').localeCompare(b.item.reportKey || ''));
  const best = new Map();
  for (const { item } of matches) {
    if (!best.has(item.url)) best.set(item.url, item);
    if (best.size === RESULT_LIMIT) break;
  }
  return [...best.values()];
}

// 先用 (scope_key, published_at, id) 索引限量，再取当前版本正文。观察库的文风分析不作事实摘要。
const COLUMNS = `a.id AS articleId, a.current_revision_id AS revisionId, a.title, a.source_url AS url,
  a.published_at AS publishedMs, SUBSTR(r.plain_text, 1, ${TEXT_LIMIT}) AS plainText`;
const CURRENT = `JOIN wechat_monitor_revisions r ON r.id = a.current_revision_id AND r.article_id = a.id
  WHERE (a.source_url LIKE 'https://mp.weixin.qq.com/s%' OR a.source_url LIKE 'http://mp.weixin.qq.com/s%')`;

function monitorRow(row) {
  return { ...row, channel: '公众号', publishedAt: chinaDay(Number(row.publishedMs)) };
}

function windowQuery(order, limit) {
  return `SELECT ${COLUMNS}
    FROM (SELECT id, current_revision_id, title, source_url, published_at FROM wechat_monitor_articles
      WHERE scope_key = ? AND published_at >= ? AND published_at <= ?
      ORDER BY published_at ${order}, id ${order} LIMIT ${limit}) a
    ${CURRENT}`;
}

// 预告与回顾各自从活动日向外读，避免高发稿量时一侧挤掉另一侧。
const NEAR_EVENT = windowQuery('DESC', 70) + ' UNION ALL ' + windowQuery('ASC', 130);
const RECENT = windowQuery('DESC', 200);

async function findCandidates(db, scope, event, excludedUrls) {
  const clue = clues(event);
  if (!clue || typeof scope !== 'string' || !scope) return [];
  const { day, from } = clue;
  const until = Math.min(Date.now(), clue.until);
  if (from > until) return [];
  const [rows] = day == null ? await db.query(RECENT, [scope, from, until])
    : await db.query(NEAR_EVENT, [scope, from, Math.min(day - 1, until), scope, day, until]);
  return rank(clue, rows.map(monitorRow), excludedUrls);
}

async function readCandidate(db, scope, articleId, revisionId) {
  if (typeof scope !== 'string' || !scope || !validId(articleId) || !validId(revisionId)) return null;
  const [[row]] = await db.query(`SELECT ${COLUMNS} FROM wechat_monitor_articles a ${CURRENT}
    AND a.scope_key = ? AND a.id = ? AND a.current_revision_id = ?
      AND a.published_at > 0 AND a.published_at <= ? LIMIT 1`, [scope, articleId, revisionId, Date.now()]);
  return row ? candidate(monitorRow(row), '当前工作空间的公众号文章，版本已核对') : null;
}

module.exports = { findCandidates, readCandidate, rankCandidates, mentionsAlbum, albumClues, chinaDay,
  BEFORE, AFTER, ALBUM_DESCRIPTION_LIMIT, TEXT_LIMIT };
