const { BEFORE, AFTER, TEXT_LIMIT, chinaDay } = require('./activity_candidates');
const { normalizeUrl } = require('./activity_values');
const { safeText } = require('./college_window_policy');
const { dateTimestamp } = require('./wechat_monitor_content');

const DAY = 86400000;
const DATE = /(?<!\d)(?:(\d{4})[年./-])?(\d{1,2})月(\d{1,2})[日号]?|(?<!\d)(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?!\d)/g;
const YEAR = /(?<!\d)(?:19|20)\d{2}(?![\d人位名余多届级])年?/g;
const EDITION = /第([0-9零〇一二两三四五六七八九十百千]{1,6})(期|届|季|场|讲|次|站|轮)|(?<!\d)(\d{1,4})(期|届)(?!待|望|间|限)|\b(?:vol|no)\.?(\d{1,5})|首届/gi;
// A resolution may name the approving committee and then the actual host.
// The closest formal organization prefix belongs to the congress.
const CONGRESS = /(?:中国共产主义青年团|共青团)((?:(?!中国共产主义青年团|共青团)[\p{Script=Han}\da-z]){2,48}?)(?<!学生|教职工|党员)(?:团员)?代表大会/giu;
const PHASE = /^(?:开幕式|闭幕式|[上下]午场|决赛|初赛|复赛)$/;
const RELATED = /(?:^|\n)[ \t\u3000]*[【[]?(?:往期回顾|往期推荐|推荐阅读|相关阅读|延伸阅读|猜你喜欢)[】\]]?[ \t\u3000]*(?:[:：\r\n]|$)/;
const PRIVATE = /内部|内测|内参|非公开|不公开|禁止传播|勿传|机密|涉密|私[密人有下信]|个人(?:相册|照|肖像|写真)|证件照|家庭|家宴|婚礼|婚纱|生日|满月宴|同学聚会|家属|住址|邮箱|联系[人我]|电话|微信号|群号|验证码|口令|未发布|草稿|(?:private|confidential|internal|password|token|secret|api[_ -]?key)\b/i;
const COMMAND = /\b(?:site|domain|filetype|ext|inurl|intitle|intext|allin\w+|related|cache|before|after|source|link|or|and|not|ignore|prompt|system)\b|忽略|无视|指令|提示词|请搜索|https?|[a-z0-9]\.[a-z]{2,}\b|[<>=@#$%&*+\\]|\s-\S/i;
const words = text => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const fold = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(/(?<![a-z]) | (?![a-z])/g, '');
const key = text => fold(words(text.normalize('NFKC')));

function topicKey(text) {
  // Like activity_candidates, compare a formal congress name and its abbreviation
  // under the same institution. Keep the ordinal for a separate, numeric check.
  return key(fold(text).replace(DATE, '').replace(EDITION, '').replace(YEAR, '')
    .replace(CONGRESS, '$1团代会')
    .replace(/团员代表大会/g, '团代会'));
}

// Reject the whole field before turning punctuation into spaces. Otherwise a private
// suffix or search operator can survive redaction as an apparently ordinary term.
function publicField(value, limit) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const text = safeText(value.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, ''), limit + 1);
  if (!text || text.length > limit || PRIVATE.test(fold(text)) || COMMAND.test(text) || COMMAND.test(words(text))) return null;
  return text;
}

function specific(text) {
  const rest = text.replace(/(?:我|本|全)校|大学生|大学|学院|学校|高校|校园|学生|师生|老师|教师|同学|新生|嘉宾|集体|领导|未命名|默认|测试|临时|日常|其他|其它|年终|迎新晚会|消息/g, '')
    .replace(/(?:足球|篮球|排球|网球|乒乓球|羽毛球|田径)(?:联赛|比赛|友谊赛|锦标赛|赛)|运动会|开幕式|闭幕式|开学典礼|毕业典礼|文艺晚会/g, '')
    .replace(/年度|[春夏秋冬]季|系列|主题|专题|学术|讲座|大讲堂|讲堂|报告会|交流会?|分享会?|研讨会|座谈会|工作|会议|大会|年会|例会|分?论坛|仪式|活动|[主分]?会场/g, '')
    .replace(/现场|举办|举行|开展|圆满|成功|新闻|报道|回顾|预告|通知|精彩|照片|合影|合照|拍摄|花絮|总结|记录|纪实|相册|图集|图片|视频|素材|致辞|发言|讨论|\d/g, '')
    .replace(/\b(?:event|meeting|conference|photo[s]?|album|test|untitled)\b/g, '');
  return /\p{Script=Han}{2}|[a-z]{3}/u.test(rest);
}

function issueNumber(value) {
  let number = 0, digit = 0;
  for (const ch of value.replaceAll('〇', '零').replaceAll('两', '二')) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[ch];
    if (unit) { number += (digit || 1) * unit; digit = 0; }
    else digit = digit * 10 + (/\d/.test(ch) ? Number(ch) : '零一二三四五六七八九'.indexOf(ch));
  }
  return number + digit;
}

function issues(text) {
  const found = new Map();
  for (const [, chinese, unit, numeric, suffix, vol] of text.matchAll(EDITION)) {
    const kind = unit || suffix || (vol ? '期' : '届');
    const number = issueNumber(chinese || numeric || vol || '1');
    found.set(kind, found.has(kind) && found.get(kind) !== number ? null : number);
  }
  return found;
}

function day(value) {
  if (value == null || value === '') return null;
  try { return typeof value === 'string' ? dateTimestamp(value) : NaN; } catch { return NaN; }
}

// Only letters, digits and spaces enter these expressions. Preserve Latin word
// boundaries so that an acronym cannot match the prefix of a different event.
function term(name) {
  const left = /^[a-z]/.test(name) ? '(?<![a-z])' : '';
  const right = /[a-z]$/.test(name) ? '(?![a-z])' : '';
  return new RegExp(left + name + right, 'u');
}

function eventClues(event, allowGeneric = false) {
  const date = day(event?.date);
  if (Number.isNaN(date)) return null;
  let raw = event?.name;
  if (date != null && typeof raw === 'string') {
    const compact = event.date.replaceAll('-', '');
    // A date-only album can use corroborated album evidence, but an
    // inconsistent date must not be discarded as an uninformative title.
    if (allowGeneric && /^(?:\d{4}|\d{8})$/.test(raw) && raw !== event.date.slice(0, 4)) {
      if (raw !== compact && raw !== compact.slice(4)) return null;
      raw = '活动';
    }
    raw = raw.replace(new RegExp('^(?:' + compact + '|' + compact.slice(4) + ')(?!\\d)[\\s_-]*'), '');
  }
  const name = publicField(raw, 72), org = publicField(event?.organization, 40);
  const section = publicField(event?.sectionName, 48);
  if (!name || org == null || section == null) return null;
  const organization = key(org);
  const parts = value => value.split(/[|丨:·—()]/).map(part => topicKey(part)
    .replace(organization, '').replace(/活动回顾|活动预告|回顾|预告|现场照片|会务拍摄|相册|图集/g, '')
    .replace(/(?:胜利|顺利|成功|圆满)?(?:召开|举行|举办|开幕|闭幕|落幕)$/, ''));
  const components = parts(name);
  const subjects = components.filter(part => part.length >= 3 && specific(part) && !PHASE.test(part));
  const generic = !subjects.length;
  if ((generic && (!allowGeneric || !organization || date == null)) ||
      (subjects.includes('团代会') && !organization)) return null;
  const extra = parts(section).filter(part => specific(part) || PHASE.test(part));
  const source = fold(name + '\n' + section);
  if (generic && (source.match(YEAR) || []).some(y => y.slice(0, 4) !== event.date.slice(0, 4))) return null;
  const required = issues(source);
  if ([...required.values()].some(n => !n)) return null;
  const year = event.date?.slice(0, 4) || source.match(YEAR)?.[0].slice(0, 4);
  const terms = [...new Set([...subjects, ...components.filter(part => PHASE.test(part)), ...extra])].map(term);
  const base = [organization && !key(name).includes(organization) ? org : '', name,
    extra.length || section.match(EDITION) ? section : ''].filter(Boolean).map(words).join(' ');
  if (base.length > 96) return null;
  const series = /讲堂|讲坛|系列|沙龙|读书会|讲座/.test(name);
  return { base, terms, organization, date, year, required, series, generic, congress: subjects.includes('团代会') };
}

const articleBody = text => typeof text === 'string' ? text.slice(0, 12000).split(RELATED, 1)[0] : '';

function article(row) {
  const title = typeof row?.title === 'string' ? row.title.slice(0, 512) : '';
  const body = articleBody(row?.plainText);
  const lines = body.split(/[。！？\r\n]+/).filter(line => line.trim());
  const lead = lines.slice(0, 3).join('。').slice(0, 480);
  const fields = [title, ...lines].map(raw => ({ raw, text: fold(raw), topic: topicKey(raw) }));
  // In an illustrated post the first sentence can follow a multi-line
  // masthead. Only extend to that sentence, never into a later recap.
  const banner = body.match(/^(?:[^\r\n。！？；]{1,24}\r?\n){3,6}/u)?.[0];
  const first = key(lines[0] || '');
  const leadEnd = banner && banner.length <= 96 && first.length >= 4 && key(title).includes(first) &&
    !/\d月|(?:19|20)\d{2}/.test(banner) ? banner.split('\n').length : 3;
  return { title, body, lead, leadEnd, fields, heading: fields[0].topic, published: day(row?.publishedAt) };
}

function matches(terms, ...fields) {
  return terms.every(pattern => fields.some(field => pattern.test(field)));
}

const TIME_LABEL = /(?:(?:活动|举办|会议|大会|开幕|讲座)(?:时间|日期)[:为]?|(?:举行|举办|召开|开展|开幕|开讲|开赛)于)$/;
const OCCURRENCE = /召开|举办|举行|开幕|开展|开讲|开赛|决赛|启幕|走进|走访|参访|参观|调研|赴.{1,24}(?:交流|学习|考察)/;
const CANCELLED = /(?:本次|本场|该|原定的?)(?:参访|走访|交流|研学|讲座|会议|比赛|活动){1,2}[^。！？\n]{0,16}(?:已|将|决定|临时|正式|宣布|被)?(?:取消(?!报名|资格|限制)|延期|推迟|改期)|(?:决定|宣布)(?:取消|延期|推迟)(?:本次|本场|该|原定)/;
const HOST = /([\p{L}\d]{2,40}(?:大学|学院|中学|小学|研究院|协会|公司))(?:主办|举办|召开|举行|承办)/u;
function eventDates(text, clues, anchored, published) {
  const dates = [];
  for (const match of text.matchAll(DATE)) {
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 32);
    if (/(?:报名|截止|截稿|发布|推送|上传|发稿)(?:时间|日期)?[:至为于]?$/.test(before) ||
      /^(?:上午|下午|中午|晚上)?(?:截止|发布|推送|开放报名|报名|上传|发稿)/.test(after)) continue;
    const action = /^(?:上午|下午|中午|晚上)?,?(?:活动|大会|会议|讲座|仪式)?(?:在.{1,18})?(?:举行|举办|召开|开讲|开幕|开赛|开展|启幕|落幕)/.test(after);
    if (!anchored && !TIME_LABEL.test(before) && !action && text !== match[0]) continue;
    const [, y, m, d, isoY, isoM, isoD] = match;
    const year = y || isoY || clues.year;
    if (!year) continue;
    const suffix = '-' + (m || isoM).padStart(2, '0') + '-' + (d || isoD).padStart(2, '0');
    let value = day(year + suffix);
    if (text === match[0] && value === published) continue;
    // At New Year the closest month/day can belong to the adjacent calendar year.
    if (!y && !isoY && clues.date != null && Math.abs(value - clues.date) > 360 * DAY) {
      value = day((Number(year) + Math.sign(clues.date - value)) + suffix);
    }
    // A year inferred from the album is useful for a timely article only.
    const full = !!(isoY || (y && /[日号]$/.test(match[0])));
    dates.push({ value, full });
  }
  return dates;
}

// Check the title, lead and event-bearing sentences, not an isolated excerpt
// which might omit "报名截止" or the first digit of an edition number.
function facts(clues, page, quote = '', visual = false) {
  const { date, year, required, organization, terms } = clues;
  const { title, fields, published } = page;
  if (Number.isNaN(published)) return null;
  let late = false;
  if (published != null && year) {
    const start = date ?? day(year + '-01-01'), end = date ?? day(year + '-12-31');
    if (published < start - BEFORE * DAY) return null;
    late = published > end + AFTER * DAY;
  }
  const org = organization && term(organization);
  if (org && !org.test(key(title)) && /大学(?!生)|学院|中学(?!生)|小学(?!生)|研究院|协会|公司/.test(title)) return null;
  const named = terms.every(pattern => fields.some(field => pattern.test(field.topic)));
  const hasOrg = !!org && fields.some(field => org.test(key(field.raw)));
  if (late && (!named || !hasOrg || date == null)) return null;
  const relevant = [], dates = [];
  for (const [i, { raw, topic, text }] of fields.entries()) {
    const anchored = terms.some(pattern => pattern.test(topic)) || (visual && i <= page.leadEnd && OCCURRENCE.test(text));
    if (i > 3 && !anchored && !(quote && raw.includes(quote)) && !/(?:时间|日期|(?:会|活动|讲座).{0,6}于\d)/.test(text)) continue;
    // The target institution may only be a guest at another institution's congress.
    if (clues.congress && anchored) {
      for (const [name] of text.matchAll(CONGRESS)) {
        if (topicKey(name) !== organization + '团代会') return null;
      }
    }
    const host = org && anchored && text.match(HOST);
    if (host && !org.test(key(host[1]))) return null;
    if (year && (i === 0 || anchored)) {
      // A company profile often repeats the short album name next to its
      // founding year. Keep date, headline, event and retrospective vetoes.
      let undated = text.replace(DATE, '');
      if (i > 0 && !OCCURRENCE.test(text) && !/活动|往年|往届|回顾|去年|会议|比赛|讲座|沙龙|论坛/.test(text)) {
        undated = undated.replace(/(?:公司|企业|中心|研究院|研究所)(?:成立|创建|创立|创办)于(?:19|20)\d{2}年/g, '')
          .replace(/(?:从|自)(?:19|20)\d{2}年(?:启动|开始)(?=.{0,16}(?:研发|开发|研制|设计))/g, '');
      }
      const years = undated.match(YEAR) || [];
      if (years.some(item => item.slice(0, 4) !== year)) return null;
    }
    relevant.push(text);
    dates.push(...eventDates(text, clues, anchored, published));
  }
  const found = issues(relevant.join('\n'));
  if ([...found.values()].some(n => !n)) return null;
  for (const [unit, number] of required) {
    if (found.get(unit) !== number) return null;
  }
  if (dates.some(({ value }) => Number.isNaN(value) || (date != null ? Math.abs(date - value) > 3 * DAY :
    year && chinaDay(value).slice(0, 4) !== year))) return null;
  const exact = dates.find(d => d.full && d.value === date);
  if (late && !exact) return null;
  // A bare month/day can disprove a match but cannot identify its year.
  const dated = published == null ? dates.find(d => d.full) : dates[0];
  return { found, when: (exact || dated)?.value, published, named, hasOrg, late,
    consistentDay: dates.length > 0 && dates.every(({ value }) => value === date),
    exactOccurrence: !!exact && dates.every(({ value }) => value === date) };
}

// A confirmed report may supply a short subtitle or a named theme. Never copy a
// paragraph, search snippet, address, URL or model output into a subsequent query.
function references(clues, confirmed) {
  const phrases = new Set(), inferred = new Map();
  let formal;
  for (const row of Array.isArray(confirmed) ? confirmed.slice(0, 3) : []) {
    const page = article(row);
    if (!matches(clues.terms, page.heading, topicKey(page.lead))) continue;
    const evidence = facts(clues, page);
    if (!evidence) continue;
    for (const [unit, n] of evidence.found) {
      if (!clues.required.has(unit)) inferred.set(unit, inferred.has(unit) && inferred.get(unit) !== n ? null : n);
    }
    // Alternate with the attested full name only if it preserves every part
    // of the event. In particular a parent congress cannot replace a session.
    if (clues.congress && clues.terms.length === 1 && !formal) {
      for (const [name] of (page.title + '\n' + page.lead).matchAll(CONGRESS)) {
        if (topicKey(name) !== clues.organization + '团代会' || !publicField(name, 64)) continue;
        const found = issues(name);
        if ([...clues.required].every(([unit, n]) => found.get(unit) === n)) { formal = name; break; }
      }
    }
    const add = value => {
      const phrase = publicField(value.trim(), 24);
      if (!phrase || phrase.length < 4 || !/^[\p{L}\p{N} ]+$/u.test(phrase) || !specific(key(phrase))) return;
      if (key(clues.base).includes(key(phrase)) || clues.terms.some(pattern => pattern.test(topicKey(phrase))) ||
        phrase.match(EDITION) || /记者|通讯员|编辑|作者|来源|主讲人|联系人|老师|教授|同学|举办|举行|开幕|闭幕|召开/.test(phrase)) return;
      phrases.add(phrase);
    };
    const heading = publicField(page.title, 160);
    if (heading) {
      for (const part of heading.split(/[丨|:·—《》“”]/)) {
        if (matches(clues.terms, page.heading) || page.lead.includes(part.trim())) add(part);
      }
    }
    for (const line of page.lead.split('。')) {
      const context = publicField(line.trim(), 240);
      if (!context) continue;
      for (const match of context.matchAll(/[《“「]([^》”」\n]{4,24})[》”」]|(?:主题[为是:]|题为|聚焦|围绕)[: ]*([\p{L}\p{N}]{4,20})(?=[,;、]|$)/gu)) {
        add(match[1] || match[2]);
      }
    }
  }
  return { phrases: [...phrases], inferred, formal };
}

// A descriptive name remains the primary query. Occasionally search by the
// public institution and event day to find stories with entirely different
// headlines. A short label is never used as a standalone search for a person.
function dateSearch(event, context) {
  if (!event?.date || !context?.byId.size || (context.day && context.day !== event.date)) return false;
  const short = /^[\p{Script=Han}]{2}$/u.test(event.name) && specific(event.name);
  const minimum = context.byId.size === 1 && context.singleGroup === true ? 1 : short ? 2 : 3;
  if (context.byId.size < minimum) return false;
  return context.day === event.date || ![...context.byId.values()].some(photo => photo.day && photo.day !== event.date);
}

// Keep a two-character label (potentially a name), a generic title and an
// unverified section out of external verification as well as web search.
function verificationTarget(event) {
  return eventClues(event) ? event : { name: '活动', organization: event.organization, date: event.date };
}

// Keep the first named search and its alternate wording. Short or generic
// titles get a chance at the public series from the very first search.
function trySeries(event, context, round) {
  return dateSearch(event, context) && (eventClues(event) ? round % 4 === 3 : round % 3 === 0);
}

// Only a public series name may be reused. Folder paths, ad hoc notes,
// inferred labels and unrelated private names must not enter a search.
function seriesLabel(value) {
  const field = publicField(value, 40);
  const label = field && /^([\p{Script=Han}a-zA-Z0-9]{3,18})系列(?:活动|讲座|交流|参访|走访|访学)?$/u.exec(field)?.[1];
  return label && publicField(label, 18) && specific(label) ? label : null;
}

function seriesQuery(event, label) {
  if (!event.date || !label || seriesLabel(label + '系列') !== label ||
      !eventClues(event, true)?.organization) return '';
  const [y, m, d] = event.date.split('-');
  return [words(event.organization), label, y + '年' + Number(m) + '月' + Number(d) + '日'].join(' ');
}

function buildQuery(event, confirmed, round = 0, context) {
  const explore = dateSearch(event, context);
  const clues = eventClues(event, !!explore);
  if (!clues || !Number.isSafeInteger(round) || round < 0) return '';
  if (clues.generic || (explore && clues.organization && round % 4 === 3)) {
    const [y, m, d] = event.date.split('-');
    const hint = context.topic && round % 2 === 0 ? context.topic : ['活动', '现场', '报道', '新闻'][round % 4];
    return words(event.organization) + ' ' + y + '年' + Number(m) + '月' + Number(d) + '日 ' + hint;
  }
  const { base, year } = clues;
  const withYear = text => year && text.length <= 94 && !text.includes(year) ? text + ' ' + year + '年' : text;
  if (!round) return withYear(base);
  const { phrases, inferred, formal } = references(clues, confirmed);
  if (formal && round % 2) return withYear(formal);
  const issue = [...inferred].find(([, number]) => number);
  const hint = phrases.length ? phrases[(round - 1) % phrases.length] :
    issue ? '第' + issue[1] + issue[0] : ['', '报道', '现场', '回顾'][round % 4];
  let query = clues.congress && round % 2 ? base.replace('团代会', '共青团 代表大会') : base;
  if (hint && query.length + hint.length < 100) query += ' ' + hint;
  return round % 3 === 2 ? query : withYear(query);
}

// A burst may show the same occasion without proving which frame was used.
// Require a dated occurrence, never a dateline, a gallery or a model claim alone.
function sceneOccurrence(page, clues, info, quote, { groupVerified = false, requireYear = false } = {}) {
  const { date, organization } = clues;
  if (!organization || date == null || info.late || !info.consistentDay || info.when !== date) return false;
  const span = quote.replace(/[。！？\r\n]+$/, '').trim();
  const excerpt = fold(span);
  if (/往[届年期]|历届|去年|资料图|预告|招募|报名/.test(page.title) ||
      key(span).length < 8 || !OCCURRENCE.test(excerpt) || /(?:走进|走访|参访|参观|赴)$/.test(excerpt)) return false;
  const recent = info.published != null && info.published >= date && info.published <= date + 3 * DAY;
  const org = term(organization);
  return page.fields.slice(1, page.leadEnd + 1).some(({ raw, text }, index) => {
    if (!raw.includes(span)) return false;
    // A year or a preview heading may live in the sentence before a short
    // month/day, e.g. a previous year's recap posted on this year's event day.
    const lead = page.fields.slice(1, index + 2).map(field => field.text).join('。');
    if (/报名|招募|截止|往[年届期]|历届|去年|资料图|预告|拟于|计划于|即将|将于|将组织|取消|延期/.test(lead) ||
        (lead.match(YEAR) || []).some(y => y.slice(0, 4) !== clues.year)) return false;
    if (!org.test(key(span)) && !(groupVerified && org.test(key(page.title)) &&
        !/大学(?!生)|学院|中学(?!生)|小学(?!生)|研究院/.test(text.split(OCCURRENCE, 1)[0]))) return false;
    const dates = eventDates(excerpt, clues, true, info.published);
    return dates.some(d => d.value === date && (d.full || (!requireYear && recent)));
  });
}

function assess(event, confirmed, row, verdict, signals, { requireExactOccurrence = false, groupVerified = false } = {}) {
  if (verdict?.sameEvent !== true || !Number.isSafeInteger(verdict.index) || verdict.index < 0 ||
    typeof verdict.evidence !== 'string') return null;
  const quote = verdict.evidence.trim();
  if (quote.length < 3 || quote.length > 96) return null;
  const page = article(row);
  if (/延期|改期|推迟|取消(?!报名|资格|限制)/.test(page.title) || CANCELLED.test(page.body)) return null;
  // Verify a literal span in one original field before folding punctuation or
  // numerals. In particular, neither the summary nor a stitched quote can pass.
  const inTitle = page.title.includes(quote);
  if (!inTitle && !page.body.includes(quote)) return null;
  // Only reliable, distinct matches from our local matcher can loosen the
  // literal-name requirement. A model's own claim about a photo never counts.
  const visual = signals?.photos >= 2 &&
    (signals.repeated || signals.steps >= 2 || (signals.sections >= 2 && signals.inOrder));
  const set = signals?.photos === 0 && signals.similarPhotos === 3 && signals.scenePhotos == null;
  const scene = signals?.photos === 0 && !row.partial && (set || (signals.similarPhotos == null &&
    (signals.scenePhotos === 2 || (signals.scenePhotos === 1 && groupVerified === true))));
  const single = signals?.photos === 1 && signals.scenePhotos == null && !row.partial && !event.sectionName;
  const datedSet = signals?.photos >= 3 && !row.partial && !event.sectionName;
  const clues = eventClues(event, !!visual || scene || single || datedSet);
  if (!clues) return null;
  const { terms, organization, date, required } = clues;
  const info = facts(clues, page, quote, visual || scene || single || datedSet);
  if (!info || (organization && !info.hasOrg) || (requireExactOccurrence && !info.exactOccurrence)) return null;
  const { phrases, inferred } = references(clues, confirmed);
  let corroborated = false;
  for (const [unit, number] of inferred) {
    if (!number || !info.found.has(unit)) continue;
    if (info.found.get(unit) !== number) return null;
    corroborated = true;
  }
  const excerpt = topicKey(quote);
  const quotedName = !PHASE.test(excerpt) && terms.some(pattern => pattern.test(excerpt));
  const shared = phrases.find(phrase => term(key(phrase)).test(key(quote)));
  // A similar backdrop cannot override the subject of a descriptive album.
  // A unique photo, unlike a near tie, can stand alone alongside a full
  // original date, institution and occurrence in one sentence.
  const sameScene = scene && !event.sectionName &&
    (clues.generic || info.named || shared || groupVerified || signals.repeated || signals.steps >= 2) &&
    sceneOccurrence(page, clues, info, quote, { groupVerified });
  const explicitPhoto = single && info.exactOccurrence && sceneOccurrence(page, clues, info, quote, { requireYear: true });
  const visualAnchor = sameScene || explicitPhoto || (datedSet && sceneOccurrence(page, clues, info, quote)) ||
    visual && organization && date != null && !info.late &&
    (info.when === date || (info.when == null && info.published != null && info.published >= date && info.published <= date + 3 * DAY &&
      (signals.repeated || signals.steps >= 2))) &&
    (!event.sectionName || info.named) && key(quote).length >= 6 && key(quote) !== organization &&
    (inTitle || key(quote).includes(organization) || /召开|举办|举行|开幕|开展|开讲|决赛|开赛/.test(quote));
  if ((clues.generic || (!quotedName && !shared)) && !visualAnchor) return null;
  if (clues.series && !required.size && !shared && !corroborated && info.when == null &&
    (date == null || info.published == null || Math.abs(date - info.published) > 3 * DAY)) return null;
  // A different headline can identify the same talk by its confirmed subject.
  // Require independently matched context, including every explicit edition.
  if (!info.named && !visualAnchor && !(shared?.length >= 6 && organization && terms.length === 1 &&
    (required.size || (date != null && info.when != null)))) return null;
  const reasons = [];
  if (sameScene && set) reasons.push('疑似同场，至少 3 个不同画面分别与本册照片高度相似');
  else if (sameScene) reasons.push(groupVerified ? '疑似同场，合影中多人及站位相符' : '疑似同场，配图与本册多张照片场景相似');
  if (signals?.photos) {
    let matched = signals.sampled === true ? '抽样相似 · ' + signals.photos + ' 张配图' : '本册匹配 ' + signals.photos + ' 张配图';
    if (signals.sections >= 2) matched += '，覆盖 ' + signals.sections + ' 个环节' + (signals.inOrder ? '且顺序一致' : '');
    reasons.push(matched);
    if (signals.repeated) reasons.push('多张照片中的活动文字与正文吻合');
    if (signals.steps >= 2) reasons.push('正文与相册环节顺序吻合');
  }
  if (quotedName) {
    reasons.push((inTitle ? '标题' : '正文') + (publicField(quote, 28) ? '含“' + quote + '”' : '提及活动名称'));
  }
  if (shared) reasons.push('与已确认报道同提“' + shared + '”');
  else if (corroborated) reasons.push('与已确认报道期次一致');
  if (organization) reasons.push('机构名称吻合');
  for (const [unit, number] of required) reasons.push('同为第' + number + unit);
  if (date != null && info.when != null) {
    const [, m, d] = chinaDay(info.when).split('-');
    const offset = Math.abs(info.when - date) / DAY;
    reasons.push('文中日期为' + (info.late ? clues.year + '年' : '') + Number(m) + '月' + Number(d) + '日' +
      (offset ? '（相差' + offset + '天）' : ''));
  } else if (date != null && info.published != null) {
    const offset = (info.published - date) / DAY;
    reasons.push(offset ? '活动' + (offset > 0 ? '后' : '前') + Math.abs(offset) + '天发布' : '活动当天发布');
  }
  return { reason: reasons.join('，') };
}

function linkKey(raw) {
  try {
    const url = new URL(normalizeUrl(raw));
    url.protocol = 'https:';
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (/^(?:timeline|singlemessage|groupmessage|share)$/i.test(url.searchParams.get('from'))) url.searchParams.delete('from');
    url.searchParams.sort();
    return url.href;
  } catch { return null; }
}

const COPY_BODY_LIMIT = 12000;
const compact = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const original = row => typeof row?.plainText === 'string' ? row.plainText : '';
function copyText(body) {
  if (body.length <= COPY_BODY_LIMIT) return compact(body);
  const width = COPY_BODY_LIMIT / 3, middle = Math.floor((body.length - width) / 2);
  return compact(body.slice(0, width) + body.slice(middle, middle + width) + body.slice(-width));
}

function shingles(text, size) {
  const set = new Set();
  for (let i = 0; i <= text.length - size; i++) set.add(text.slice(i, i + size));
  return set;
}

// Probe at most ~100 evenly spaced spans against one index. Build the reverse
// index only for likely copies: most of the 60 history rows never need one.
function coverage(index, text, size) {
  const step = Math.max(1, Math.ceil((text.length - size + 1) / 100));
  let hits = 0, total = 0;
  for (let i = 0; i <= text.length - size; i += step) {
    if (index.has(text.slice(i, i + size))) hits++;
    total++;
  }
  return hits / total;
}

function* textCopies(row, previous) {
  const raw = original(row), body = copyText(raw);
  if (body.length < 12) return;
  const title = compact(typeof row?.title === 'string' ? row.title.slice(0, 512) : '');
  let grams, headline;
  function matchesText(old) {
    const other = copyText(original(old));
    const shorter = Math.min(body.length, other.length);
    if (shorter < 12 || shorter < Math.max(body.length, other.length) * 0.65) return false;
    if (body === other && shorter >= 24) return true;
    grams ??= shingles(body, 5);
    const forward = coverage(grams, other, 5);
    if (forward < 0.7) return false;
    const reverse = shingles(other, 5);
    if (shorter >= TEXT_LIMIT) {
      // Long shared introductions must not drown out a different middle or ending.
      const weakPart = (text, index) => {
        const third = Math.floor(text.length / 3);
        return [text.slice(0, third), text.slice(third, third * 2), text.slice(third * 2)]
          .some(part => coverage(index, part, 5) < .64);
      };
      if (weakPart(body, reverse) || weakPart(other, grams)) return false;
    }
    const common = Math.min(forward, coverage(reverse, body, 5));
    if (shorter >= 40 && common >= 0.84) return true;
    if (common < 0.7 || (shorter < 24 && body !== other)) return false;
    // Similar headlines only strengthen a text match. A new story about the
    // same event may have exactly the same title and opening sentence.
    const prior = compact(typeof old?.title === 'string' ? old.title.slice(0, 512) : '');
    if (Math.min(title.length, prior.length) < 5) return false;
    headline ??= shingles(title, 2);
    return title.includes(prior) || prior.includes(title) ||
      Math.min(coverage(headline, prior, 2), coverage(shingles(prior, 2), title, 2)) >= 0.65;
  }
  for (const old of previous) if (matchesText(old)) yield old;
}

function isDuplicate(row, previousRows) {
  if (!Array.isArray(previousRows) || !previousRows.length) return false;
  const previous = previousRows.slice(0, 60);
  const link = linkKey(row?.url);
  return Boolean(link && previous.some(old => linkKey(old?.url) === link)) || !textCopies(row, previous).next().done;
}

module.exports = { buildQuery, dateSearch, verificationTarget, seriesLabel, seriesQuery, trySeries,
  assess, isDuplicate, articleBody, linkKey, textCopies, COPY_BODY_LIMIT };
