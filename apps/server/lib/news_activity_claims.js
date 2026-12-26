// 仅比对已确认报道中能定位的正面陈述。报道之间不投票，也不拼接两篇报道作证。
const MAX_ISSUES = 8;
const string = value => typeof value === 'string' ? value : '';
const compact = value => value.replace(/[\s*#_]/g, '').replace(/[０-９]/g, c => String(c.charCodeAt(0) - 65296));
const unique = values => new Set(values).size === 1 ? values[0] : null;

function* sentences(text) {
  // 仅独立引语允许连接后置署名，避免把下一位发言人的句子并入前一句。
  const parts = /[^。！？；\r\n]+(?:[。！？；][”」"]?)?/g;
  let match;
  while ((match = parts.exec(text))) {
    let line = match[0].trim();
    if (!line || line.length > 400) continue;
    if (/^[“「"]/.test(line) && /[”」"]$/.test(line)) {
      const suffix = text.slice(parts.lastIndex, parts.lastIndex + 50)
        .match(/^[，, ]?[^，,。！？；\r\n]{2,36}(?:说|表示|指出|强调|说道)(?:[。！？]|$)/);
      if (suffix) {
        line += suffix[0];
        parts.lastIndex += suffix[0].length;
      }
    }
    yield line;
  }
}

const EDITION = /第([零〇一二两三四五六七八九十百\d]{1,5})(届|次|期)|首届/;
function editionNumber(value = '一') {
  const digits = value.replace(/[零〇一二两三四五六七八九]/g, ch =>
    '零一二三四五六七八九'.indexOf(ch.replace('两', '二').replace('〇', '零')));
  const parts = digits.match(/^(?:(\d)百)?(?:(\d?)十)?(\d*)$/);
  if (!parts) return null;
  return Number(parts[1] || 0) * 100 + Number(parts[2] === '' ? 1 : parts[2] || 0) * 10 + Number(parts[3]);
}

const DATE = /(?<!\d)(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]|(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g;
function dateParts(match) {
  const year = match[1] || match[4] || '';
  const day = [match[2] || match[5], match[3] || match[6]].map(v => v.padStart(2, '0')).join('-');
  const iso = (year || '2000') + '-' + day;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(iso) ? { year, day } : null;
}

const EVENT = /^([\p{Script=Han}\da-z·]{0,48}?)(团员代表大会|学生代表大会|党员代表大会|代表大会|团代会|学代会|党代会|论坛|峰会|研讨会|年会|交流会|报告会|大会|会议|活动)/iu;
const GENERIC = new Set(['大会', '活动', '会议']);
const ACTION = /^(?:在[^，,。；]{1,24}?)?(?:隆重|胜利|顺利|成功|正式|盛大|圆满)?(?:召开|举行|举办|开幕|开展)/;
function subject(name) {
  const edition = name.match(EDITION);
  const base = name.replace(EDITION, '').replace(/[（()）]/g, '').replace(/^(?:19|20)\d\d年?/, '');
  if (EDITION.test(base)) return null;
  const match = base.match(EVENT);
  if (!match || match[0] !== base) return null;
  let [, stem, kind] = match;
  if (kind === '代表大会') {
    if (/^(中国共产主义青年团|共青团)/.test(stem)) kind = '团代会';
    else if (/^中国共产党/.test(stem)) kind = '党代会';
  }
  kind = ({ 团员代表大会: '团代会', 学生代表大会: '学代会', 党员代表大会: '党代会' })[kind] || kind;
  stem = stem.replace(/^(中国共产主义青年团|共青团|中国共产党)/, '')
    .replace(/^(我校|我院|本校|学校|本次|此次|本届|本期|本场|该)$/, '');
  return { name, kind, stem, unit: edition && (edition[2] || '届'), number: edition && editionNumber(edition[1]) };
}

// 只解析标题或导语的主活动，过滤往届回顾、报名、分会场、发布信息及区间日期。
function eventClaim(raw, heading) {
  let text = compact(raw).replace(/^[【\[][^】\]]{1,12}[】\]]|^.{1,10}[|｜]/, '').replace(/[。！!]+$/, '');
  if (/回顾|追溯|往届|历届|上届|上一[次届期]|上期|去年|曾于|此前|当年|以来|筹备|报名|发布|报道|消息|预告|拟于|将于|计划|分论坛|闭幕|为期|暨|[“”「」]/.test(text)) return null;
  const dates = [...text.matchAll(DATE)];
  if (dates.length > 1 || /[日号][-—~至到、]|[月日~-]\d+日至/.test(text)) return null;
  // 页眉中的独立日期或标题前缀不能当作活动日。
  let date = dates[0] && dateParts(dates[0]);
  if (date) {
    date.found = dates[0][0];
    const before = text.slice(0, dates[0].index);
    const after = text.slice(dates[0].index + date.found.length).replace(/^(上午|下午|中午|晚上|晚)/, '');
    if (/^(活动|举办|开幕|会议)(日期|时间)[:：为]?$/.test(before) && !after) return { raw, date };
    if (before && !before.endsWith('于')) return null;
    if (!before && !/^[，,]/.test(after) && (heading || !/[日号]$/.test(date.found))) date = null;
    text = before.replace(/于$/, '') + after.replace(/^[，,]/, '');
  }
  text = text.replace(/^(近日|日前|当天|当日|今天|昨日)[，,]?/, '');
  const action = text.match(/^(?:我校|我院|学校|学院|[\p{Script=Han}]{2,14}(?:大学|学院|中学))?(?:成功|隆重)?(?:举办|举行|召开|开展)了?/u);
  const active = action && !EVENT.test(action[0]) ? action : null;
  if (active) text = text.slice(active[0].length);
  const match = text.match(EVENT);
  if (!match || /回顾|参加|出席|提及|介绍|来自|祝贺|迎接|关于|指出|表示|发言|总结|展望|举行|举办|召开|^在/.test(match[1])) return null;
  let name = match[0];
  const suffix = text.slice(name.length).match(/^[（(]?第[零〇一二两三四五六七八九十百\d]{1,5}[届期][）)]?/);
  if (suffix) name += suffix[0];
  const tail = text.slice(name.length);
  const held = active || ACTION.test(tail);
  if (!held && !(heading && /^(?:圆满落幕|纪实|侧记)?$/.test(tail))) return null;
  const event = subject(name);
  if (!event || /^(专题|主题|系列|分组|学术|平行|圆桌|配套|同期|另[一外]|相关|专场|其他|首场)$/.test(event.stem)) return null;
  return { ...event, raw, date: held ? date : null };
}

function eventClaims(title, lines) {
  const heading = eventClaim(title, true);
  const lead = lines.slice(0, 4).map(line => eventClaim(line, /^#{1,6}\s/.test(line))).filter(Boolean);
  return [
    ...(heading ? [{ ...heading, target: 'title' }] : []),
    ...lead.map(claim => ({ ...claim, target: 'body' })),
  ];
}

function findEventDates(title, markdown, eventName) {
  const lead = [];
  for (const line of sentences(markdown)) {
    lead.push(line);
    if (lead.length === 4) break;
  }
  const expected = eventClaim(string(eventName), true);
  return eventClaims(title, lead).filter(claim => claim.date && (
    !expected?.kind || GENERIC.has(expected.kind) || !claim.kind || GENERIC.has(claim.kind)
    || (claim.kind === expected.kind && !differentStem(claim.stem, expected.stem))
  ));
}

function differentStem(a, b) {
  if (!a || !b || a.includes(b) || b.includes(a)) return false;
  // 简称可能只保留全称中不连续的几个字。
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  for (const ch of long) if (ch === short[i]) i++;
  return i !== short.length;
}

function checkEvents(draft, sources, add) {
  const refs = sources.flatMap(source => {
    const { report, lines } = source;
    const claims = eventClaims(string(report.title), lines);
    const label = eventClaim(string(report.eventName), true);
    if (label && lines.length) claims.push({ ...label, metadata: true });
    return claims.map(claim => ({ ...claim, report }));
  });
  const named = refs.filter(ref => ref.kind && !GENERIC.has(ref.kind))
    .sort((a, b) => Number(!!a.metadata) - Number(!!b.metadata));
  const kind = unique(named.map(ref => ref.kind));
  const specific = named.filter(ref => ref.stem.length >= 2);
  const full = specific.sort((a, b) => b.stem.length - a.stem.length)[0];
  if (named.length && (!kind || specific.some(ref => differentStem(ref.stem, full.stem)))) return;
  const numbered = named.filter(ref => ref.number);
  const number = unique(numbered.map(ref => ref.number));
  const unit = unique(numbered.map(ref => ref.unit));
  if (numbered.length && (!number || !unit)) return;

  // 活动日期只取结构化字段或明确的举办句。原文日期与字段冲突也放弃比较。
  const dates = refs.filter(ref => ref.date && !ref.metadata && !ref.report.summaryOnly && !ref.report.stale
    && (!ref.stem || ref.kind === kind));
  for (const { report, lines } of sources) {
    const iso = string(report.eventDate);
    const parts = iso.match(/^(\d{4})-(\d\d)-(\d\d)$/);
    if (!parts || !lines.length) continue;
    const date = dateParts(parts);
    if (!date) continue;
    dates.push({ raw: '活动档案日期 ' + iso, date, metadata: true, evidenceSource: 'activity_record' });
  }
  const day = unique(dates.map(ref => ref.date.day));
  const years = dates.filter(ref => ref.date.year);
  const year = unique(years.map(ref => ref.date.year));

  for (const claim of draft) {
    const { raw, date, target } = claim;
    if (kind && claim.kind && !GENERIC.has(claim.kind)) {
      if (claim.kind !== kind) {
        if (claim.kind !== '代表大会' && kind !== '代表大会' && (claim.number || claim.stem.length >= 2)) {
          const ref = full || named[0];
          add('activity_name', claim.name, ref.name, '请核对活动全称', raw, ref, target);
        }
        continue;
      }
      if (full && differentStem(claim.stem, full.stem)) {
        const schools = [claim.stem, full.stem].every(s => /(?:大学|学院|学校|中学)$/.test(s));
        if (schools || (claim.stem.length >= 2 && full.stem.length >= 2 && (claim.number || !/代会$/.test(kind)))) {
          add('activity_name', claim.name, full.name, '请核对活动全称', raw, full, target);
        }
        continue;
      }
      if (number && claim.number && claim.unit === unit && claim.number !== number) {
        add('activity_edition', claim.name, numbered[0].name, '请核对活动届次或期次', raw, numbered[0], target);
        // 已匹配同一活动主体且有举办动作时，日期与届次是两条独立陈述。
        if (!claim.stem || !full) continue;
      }
    }
    if (!date || !day || (years.length && !year)) continue;
    if (claim.stem && claim.kind !== kind) continue;
    const wrongYear = date.year && year && date.year !== year;
    if (date.day !== day || wrongYear) {
      // Only cite an original that explicitly supplies the part in dispute.
      const dated = dates.find(ref => !ref.metadata && (!wrongYear || ref.date.year === year))
        || dates.find(ref => ref.metadata);
      const expect = year ? year + '-' + day : dated.date.found;
      const message = dated.metadata ? `请核对活动举办日期（活动档案：${expect}）` : '请核对活动举办日期';
      add('activity_date', date.found, expect, message, raw, dated, target);
    }
  }
}

// 同一人可以兼任不同类别的职务。只在同类职务中比正副、代表身份或明确的对调。
const ROLE_GROUPS = [
  ['党委副书记', '党委书记', '团委副书记', '团委书记', '副校长', '校长', '副院长', '院长'],
  ['副书记', '书记'],
  ['副主任', '主任'], ['副教授', '教授'], ['副研究员', '研究员'],
  ['学生代表', '教师代表', '校友代表', '企业代表', '青年代表', '团员代表', '委员代表'],
];
const roles = new RegExp(ROLE_GROUPS.flat().join('|'), 'g');
const groupOf = role => ROLE_GROUPS.find(group => group.includes(role));
const NAME = /^[\p{Script=Han}]{2,4}$/u;
const SURNAME = /^[赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦马苗方俞任袁柳鲍史唐费薛雷贺倪汤滕殷罗毕郝安常傅齐康余顾孟黄穆萧尹姚邵汪祁毛戴宋熊纪舒董梁杜阮蓝闵季贾江童郭林钟徐邱高夏蔡田樊胡霍万卢莫房解应丁邓洪包左石崔吉龚程邢裴陆翁段侯龙黎白廖叶曾谭肖赖文易武向付温欧于梅杭辛靳岳刘邵丁龚马兰邝严]/;
const HISTORICAL_SPEECH = /回顾|往届|历届|上[届期]|去年|当年|此前|曾于|曾在|[12]\d{3}年(?:前|时)/;
const SPEECH = /(?:在(?:致辞|讲话|发言|演讲|报告|交流|分享|致词)(?:中|时)|随后|还|则|也)?(?:明确|特别|进一步)?(?:表示|指出|强调|提出|提到|谈到|说道|说|认为|呼吁|要求|分享道|介绍道|寄语|坦言)/;
const AFTER_NAME = /(?:出席|参加|到场|主持|致辞|致词|讲话|发言|作|发表|宣读|带领|应邀|为|向|与|和|等|在|上台|代表|介绍|围绕|分享|受邀|到会|参会|[，,、。：:（(]|$)/;

function plausibleName(name, known) {
  if (/^(?:他|她|它|其|本人|大家|他们|她们|与会者|发言人|代表|嘉宾)$/.test(name)) return false;
  return NAME.test(name) && (known.has(name) ||
    (SURNAME.test(name) && name.length <= 3 && !/(?:代表|老师|同学|教授|院长|校长|书记|主任|主席|先生|女士|团队|领导|嘉宾|专家|表示|随后|一起|分别|等人|本人|大家|学校|学院|大学|青年|学生|记者|党委|成员|我们|有关|[与和及等也则还在])$/.test(name)));
}

function people(raw, known) {
  const text = compact(raw);
  const bindings = [];
  // 仅取直接相邻的职务和姓名，不把“王明介绍了李华的职务”关联到王明。
  for (const match of text.matchAll(roles)) {
    const role = match[0];
    const left = text.slice(Math.max(0, match.index - 36), match.index).split(/[，,、：:。]/).pop();
    if (/原|曾任|时任|前任|历任|兼任|担任|当选|受聘|代理|常务|名誉|名叫/.test(left)) continue;
    const right = text.slice(match.index + role.length, match.index + role.length + 24);
    const stop = right.search(SPEECH);
    const end = right.search(AFTER_NAME);
    let name = right.slice(0, stop < 0 ? end : Math.min(stop, end));
    let scope = left;
    if (!name && plausibleName(left, known)) {
      name = left;
      scope = '';
    }
    if (!plausibleName(name, known)) continue;
    const org = scope.match(/([\p{Script=Han}]{2,16}(?:大学|学院|中学|学校|中心|研究院|委员会|公司|协会|部门|处|系))校?$/u)?.[1] || '';
    bindings.push({ role, name, org, raw, phrase: left === name ? name + role : role + name });
  }

  const speeches = [];
  function record(label, content) {
    // Attributed words from another occasion or someone else's quotation cannot resolve this speaker.
    if (HISTORICAL_SPEECH.test(label) || /转述|引用|援引|代为/.test(label) || /引用|转述|正如|曾说|所说/.test(content)) return;
    const parts = label.split(roles);
    const candidate = parts.at(-1) || parts[0];
    const ambiguous = /[、与及和]|共同|分别/.test(label) || !plausibleName(candidate, known);
    const body = content.replace(/^[，,：:]/, '').replace(/^[“「"]([^”」"]+)[”」"].*$/, '$1');
    const clauses = body.replace(/[。：:！!？?、；;“”「」"]/g, '').split(/[，,]/);
    const key = clauses.join('');
    if (key.length < 8 || !/[\p{Script=Han}]{4}/u.test(key)) return;
    const org = parts.length > 1 ? parts[0] : '';
    speeches.push({ name: ambiguous ? null : candidate, org, key, clauses, raw });
  }
  const front = text.match(SPEECH) || text.match(/[:：](?=[“「"])/);
  if (front && !/^[“「"]/.test(text)) {
    // “某某作表态发言，表示……”只沿同一句的明确发言动作向前找姓名。
    const prefix = text.slice(0, front.index);
    const label = prefix
      .replace(/(?:作|做)了?(?:表态|交流|主题|代表)?发言[，,]$/, '')
      .split(/[，,：:]/).pop();
    if (!HISTORICAL_SPEECH.test(prefix)) record(label, text.slice(front.index + front[0].length));
  }
  const reverse = text.match(/^[“「"]([^”」"]+)[”」"][，,]?([^，,。]{2,36})[。！]?$/);
  if (reverse) {
    const verb = reverse[2].match(SPEECH);
    if (verb) record(reverse[2].slice(0, verb.index), reverse[1]);
  }
  return { bindings, speeches };
}

// 同一键有不同取值时标为歧义。稿件中的每条陈述只需查询一次索引。
function consensus(items, key, field) {
  const index = new Map();
  for (const item of items) {
    const id = item[key];
    if (!index.has(id)) index.set(id, item);
    else if (index.get(id)?.[field] !== item[field]) index.set(id, null);
  }
  return index;
}

function checkPeople(draft, sources, known, add, sourceMaterials) {
  const bindings = [], speeches = [];
  for (const { report, lines } of sources) {
    for (const item of people(string(report.title), known).bindings) bindings.push({ ...item, report });
    for (const line of lines) {
      const parsed = people(line, known);
      for (const item of parsed.bindings) bindings.push({ ...item, report });
      if (!report.summaryOnly && !report.stale) {
        for (const item of parsed.speeches) speeches.push({ ...item, report });
      }
    }
  }
  for (const material of sourceMaterials || []) {
    for (const line of sentences(string(material))) {
      for (const speech of people(line, known).speeches) {
        speeches.push({ ...speech, evidenceSource: 'writing_material' });
      }
    }
  }
  const byPerson = consensus(bindings, 'name', 'role');
  const byOrg = consensus(bindings.filter(item => item.org), 'name', 'org');
  // 长引文允许截至完整分句。截取和全文共用归属索引，异名同句一并弃用。
  const excerpts = [];
  for (const speech of speeches) {
    let length = 0;
    for (const clause of speech.clauses.slice(0, -1)) {
      length += clause.length;
      if (clause && length >= 18 && length < speech.key.length) {
        excerpts.push({ ...speech, key: speech.key.slice(0, length) });
      }
    }
  }
  const bySpeech = new Map();
  for (const speech of [...speeches, ...excerpts]) {
    const current = bySpeech.get(speech.key);
    if (current === undefined) bySpeech.set(speech.key, speech);
    else if (!current || current.name !== speech.name || (current.org && speech.org && current.org !== speech.org)) {
      bySpeech.set(speech.key, null);
    } else if (speech.evidenceSource === 'writing_material' && current.evidenceSource !== 'writing_material') {
      bySpeech.set(speech.key, { ...speech, org: speech.org || current.org });
    } else if (!current.org && speech.org) {
      bySpeech.set(speech.key, { ...current, org: speech.org });
    }
  }
  const posts = new Map();
  for (const { role, report } of bindings) {
    if (!posts.has(report)) posts.set(report, new Set());
    posts.get(report).add(role);
  }
  for (const { line, target } of draft) {
    const parsed = people(line, known);
    for (const claim of parsed.bindings) {
      const ref = byPerson.get(claim.name);
      if (!ref || ref.role === claim.role) continue;
      const institution = byOrg.get(claim.name);
      if (institution === null || (institution && claim.org && institution.org !== claim.org)) continue;
      const { role } = ref;
      const samePost = role.replace('副', '') === claim.role.replace('副', '');
      const swap = posts.get(ref.report).has(claim.role);
      const representative = [role, claim.role].every(value => /^(学生|教师)代表$/.test(value));
      if (!samePost && !representative && !(swap && groupOf(role) === groupOf(claim.role))) continue;
      add('activity_role', claim.phrase, ref.phrase, '请核对嘉宾职务或身份', line, ref, target);
    }
    for (const claim of parsed.speeches) {
      const ref = bySpeech.get(claim.key);
      if (ref === undefined) continue;
      const differentOrg = ref?.org && claim.org && ref.org !== claim.org;
      if (!ref?.name || !claim.name || differentOrg || byOrg.get(claim.name) === null) {
        if (sourceMaterials) add('activity_speaker_uncertain', claim.name || claim.raw, undefined,
          '发言人存在歧义，请核对署名和原始记录', line, undefined, target);
      } else if (ref.name !== claim.name) {
        const message = ref.evidenceSource === 'writing_material'
          ? `请核对这段发言的归属（原始材料署名：${ref.name}）` : '请核对这段发言的归属';
        add('activity_speaker', claim.name, ref.name, message, line, ref, target);
      }
    }
  }
}

function excerpt(raw, anchor) {
  if (raw.length <= 160) return raw;
  const start = Math.max(0, Math.min(raw.length - 158, raw.indexOf(anchor) - 30));
  return (start ? '…' : '') + raw.slice(start, start + 158) + (start + 158 < raw.length ? '…' : '');
}

function scopedReportSources(reports) {
  // 不截断报道后再推断一致性，以免遗漏另一篇中的反证。人工材料仍可独立核对。
  if (!Array.isArray(reports) || reports.length > 32) return [];
  const sources = [];
  let budget = 320000;
  for (const report of reports) {
    if (!report || !report.assetId) continue;
    const text = string(report.text);
    if (string(report.title).length > 400 || string(report.eventName).length > 200 || (budget -= text.length) < 0) return [];
    if (text.trim() || string(report.title).trim()) sources.push({ report, lines: [...sentences(text)] });
  }
  return new Set(sources.map(({ report }) => report.eventId)).size > 1 ? [] : sources;
}

function checkActivityClaims({ title, markdown, reports = [], personNames, sourceMaterials } = {}) {
  const sources = scopedReportSources(reports);
  if (!sources.length && !sourceMaterials?.length) return [];
  const known = new Set(Array.isArray(personNames) ? personNames.slice(0, 200).filter(n => typeof n === 'string' && NAME.test(n)) : []);
  const heading = string(title).slice(0, 300);
  const lines = [...sentences(string(markdown).slice(0, 24000)
    .replace(/!\[[^\]\n]{0,300}\]\([^\n)]{0,1024}\)|https?:\/\/\S+/g, ''))];
  const issues = [], seen = new Set();
  function add(type, found, expect, message, raw, ref, target) {
    const key = [target, type, found, expect].join('|');
    if (seen.has(key) || issues.length >= MAX_ISSUES) return;
    seen.add(key);
    issues.push({ type, target, found, message, snippet: excerpt(raw, found),
      ...(expect !== undefined && { expect }),
      ...(ref?.report && { assetId: ref.report.assetId }),
      ...(ref?.evidenceSource && { evidenceSource: ref.evidenceSource }),
      ...(ref && { evidence: excerpt(ref.raw, ref.name || expect) }) });
  }
  checkEvents(eventClaims(heading, lines), sources, add);
  const draft = [{ line: heading, target: 'title' }, ...lines.map(line => ({ line, target: 'body' }))];
  checkPeople(draft, sources, known, add, sourceMaterials);
  return issues;
}

module.exports = { checkActivityClaims, findEventDates };
