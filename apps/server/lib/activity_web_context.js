// Local context for a single authorized album (or its one bound section).
// Never put the photo rows, their OCR or these references in a provider request.
const { hash } = require('./wechat_monitor_content');
const { date } = require('./activity_values');
const { articleBody } = require('./activity_web_policy');

const compact = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const neutral = /^(?:空镜|签到|合影|集体合影|合照|未分类|照片|现场|会场|花絮|其他|其它|开场|结束|环节\d*)$/;
const heading = /大会|论坛|会议|比赛|大赛|讲堂|讲座|演讲|沙龙|展览|典礼|仪式|峰会|节|运动会|工作坊|研讨|交流会|conference|symposium|workshop|summit/i;

// Only fixed category labels, never arbitrary strings from a photograph.
const topics = [
  ['代表大会', /代表大会|团代会|学代会/], ['论坛', /论坛|峰会/],
  ['讲座', /讲堂|讲座|讲坛/], ['比赛', /比赛|大赛|决赛|颁奖/],
  ['运动会', /运动会/], ['典礼', /典礼/], ['展览', /展览|开幕展/],
];

function albumContext(photos, day = null) {
  const byId = new Map(), sections = new Map(), lines = new Map();
  const thumbnails = new Set();
  for (const photo of photos) {
    if (byId.has(photo.id) || !photo.thumbUrl || thumbnails.has(photo.thumbUrl)) continue;
    thumbnails.add(photo.thumbUrl);
    const { id, sectionId, thumbUrl, day } = photo;
    if (sectionId != null) sections.set(sectionId, compact(photo.sectionName));
    // One sign printed twice in a single photograph is one observation.
    const distinct = new Set((photo.ocrText || '').slice(0, 512).split(/[\n\r|丨。]+/).map(compact));
    for (const text of distinct) {
      if (text.length < 6 || text.length > 64 || !heading.test(text)) continue;
      lines.set(text, (lines.get(text) || 0) + 1);
    }
    byId.set(id, { sectionId, day, ref: hash([id, sectionId, thumbUrl]), version: Number(photo.photoVersion) || 0, legacyVersion: photo.legacyPhotoVersion == null ? null : Number(photo.legacyPhotoVersion) });
  }
  const recurring = [...lines].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])
    .slice(0, 12).map(([text]) => text);
  const agenda = [...new Set([...sections.values()].filter(s => s.length >= 3 && !neutral.test(s)))];
  const topic = topics.find(([, pattern]) => recurring.some(line => pattern.test(line)))?.[0];
  return { byId, sections, recurring, agenda, day, topic };
}

function evidenceRefs(evidence) {
  return Array.isArray(evidence) ? evidence : Array.isArray(evidence?.refs) ? evidence.refs : [];
}

const validSceneId = id => Number.isSafeInteger(id) && id > 0;
const validGroupRevision = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function validScene(values, groupRevision, multiple) {
  if (!Array.isArray(values) || values[0] == null) return false;
  if (multiple === true) return groupRevision == null && values.length === 3 &&
    values[1] != null && values[2] != null && new Set(values).size === 3;
  if (values.length === 1) return validGroupRevision(groupRevision);
  return values.length === 2 && values[1] != null && values[0] !== values[1];
}

// Keep historical reference hashes readable while pinning new comparisons to photo versions.
function evidenceRecord(context, refs, sceneRefs = [], groupRevision = null, multiple = false) {
  const scene = !refs.length && validScene(sceneRefs, groupRevision, multiple);
  const versions = new Map(), sample = [], pins = [];
  for (const [id, { sectionId, day, ref, version }] of context.byId) {
    if (!context.stableIds || context.stableIds.has(id)) sample.push([sectionId, day, ref, version]);
    if (refs.includes(ref) || (scene && validSceneId(id) && sceneRefs.includes(ref))) {
      versions.set(ref, version);
      if (validSceneId(id)) pins.push([id, version]);
    }
  }
  const record = { refs, versions: refs.map(ref => versions.get(ref)), mediaVersion: 1, sample: hash(sample) };
  if (scene && sceneRefs.every(ref => versions.has(ref))) {
    record.sceneRefs = sceneRefs;
    record.sceneVersions = sceneRefs.map(ref => versions.get(ref));
    if (multiple === true) record.sceneSet = true;
    if (validGroupRevision(groupRevision)) record.groupRevision = groupRevision;
  }
  // Only matched positions outside the next sample need a separate lookup.
  // Include versions so an unrelated off-sample edit cannot force a download.
  if (context.rotating && pins.length && pins.length <= 6 &&
      pins.length === (record.sceneRefs || refs).length) record.pins = pins;
  return record;
}

function readRefs(context, evidence) {
  const current = new Map([...context.byId].map(([id, photo]) => [photo.ref, { id, ...photo }]));
  return evidenceRefs(evidence).slice(0, 6).flatMap((ref, i) => {
    const photo = current.get(ref);
    const version = evidence.mediaVersion ? photo?.version : photo?.legacyVersion;
    // Bare arrays predate the media trigger. Every such photo started at
    // version zero. A later replacement can keep the same thumbnail URL.
    const unchanged = Array.isArray(evidence) ? photo?.version === 0 : evidence.versions?.[i] === version;
    return photo && unchanged ? [photo.id] : [];
  });
}

// Validate the entire scene. A missing member of a pair cannot become a single-photo hint.
function readSceneRefs(context, evidence) {
  if (evidence?.mediaVersion !== 1 || !Array.isArray(evidence.refs) || evidence.refs.length) return [];
  const { sceneRefs, sceneVersions, groupRevision } = evidence;
  if (!validScene(sceneRefs, groupRevision, evidence.sceneSet) || !Array.isArray(sceneVersions) || sceneVersions.length !== sceneRefs.length) return [];
  const ids = [];
  for (const [id, photo] of context.byId) {
    const index = sceneRefs.indexOf(photo.ref);
    if (index < 0) continue;
    if (!validSceneId(id) || photo.version !== sceneVersions[index]) return [];
    ids[index] = id;
    if (sceneRefs.every((_, i) => ids[i] != null)) return ids;
  }
  return [];
}

function supportFor(context, plainText, ids, date, sceneIds = [], groupRevision = null, multiple = false) {
  const text = compact(articleBody(plainText));
  const refs = [], sections = new Set(), order = [];
  for (const id of new Set(ids)) {
    const photo = context.byId.get(id);
    if (!photo || (date && photo.day && date !== photo.day)) continue;
    refs.push(photo.ref);
    if (photo.sectionId != null && photo.sectionId !== order.at(-1)) {
      sections.add(photo.sectionId);
      order.push(photo.sectionId);
    }
    if (refs.length === 6) break;
  }
  let steps = 0, pos = 0;
  for (const stage of context.agenda) {
    const at = text.indexOf(stage, pos);
    if (at < 0) continue;
    steps++;
    pos = at + stage.length;
  }
  const sequence = [...context.sections.keys()].filter(id => sections.has(id));
  const inOrder = sequence.length >= 2 && sequence.length === order.length && sequence.every((id, i) => id === order[i]);
  const repeated = context.recurring.some(line => text.includes(line));
  // Only these aggregate observations may be sent to the text verifier.
  const signals = { photos: refs.length, sections: sections.size, inOrder, steps, repeated };
  // An unseen adjacent frame can be just as close to the illustration.
  if (refs.length && context.rotating) signals.sampled = true;
  if (!refs.length && validScene(sceneIds, groupRevision, multiple) && sceneIds.every(validSceneId)) {
    const scene = sceneIds.map(id => context.byId.get(id));
    if (scene.every(photo => photo && (!date || !photo.day || photo.day === date) &&
        photo.sectionId === scene[0].sectionId)) {
      if (multiple === true) signals.similarPhotos = scene.length;
      else signals.scenePhotos = scene.length;
      return { refs, signals, sceneRefs: scene.map(photo => photo.ref) };
    }
  }
  return { refs, signals };
}

function datedEvent(event, context) {
  // A separated YYYYMMDD prefix can supply a missing day. Never forward the
  // numeric prefix or use it to override conflicting album/capture metadata.
  const prefix = /^(20\d\d)(\d\d)(\d\d)[ _-]+(?=\p{L})/u.exec(event.name);
  if (prefix && !event.date && !context.day) {
    const [, year, month, day] = prefix;
    try {
      return { ...event, date: date([year, month, day].join('-')), name: event.name.slice(prefix[0].length) };
    } catch { return event; }
  }
  if (event.date || !context.day) return event;
  const year = String(event.name).match(/(?:19|20)\d\d/);
  return year && year[0] !== context.day.slice(0, 4) ? event : { ...event, date: context.day };
}

module.exports = { albumContext, datedEvent, evidenceRefs, evidenceRecord, readRefs, readSceneRefs, supportFor };
