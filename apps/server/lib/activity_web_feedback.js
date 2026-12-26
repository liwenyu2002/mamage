const { parsed } = require('./wechat_monitor_content');
const { assess } = require('./activity_web_policy');
const { evidenceRefs } = require('./activity_web_context');

const UNDATED_WINDOW_MS = 48 * 3600000;
const UPDATE = /更新(?:于|时间|说明)|最新进展|后续进展|补充通报|更正说明|\b(?:updated|correction)\s*[:：]/iu;

function samePublication(old, row) {
  if (old.publishedAt && row.publishedAt) return old.publishedAt === row.publishedAt;
  // An editor may exclude a report long after it was discovered. Allow nearby
  // mirrors of that decision, but preserve a newly dated edition of an old story.
  const distance = Math.min(...[old.discoveredAt, old.excludedAt].filter(value => value != null)
    .map(value => Math.abs(Number(row.discoveredAt) - Number(value))));
  if (!Number.isFinite(distance) || distance > UNDATED_WINDOW_MS) return false;
  const dated = old.publishedAt ? old : row;
  const undated = old.publishedAt ? row : old;
  return !dated.publishedAt || Date.parse(dated.publishedAt + 'T00:00:00+08:00') <= Number(undated.discoveredAt);
}

function isRejectedEdition(event, row, { refs, signals }, rejected) {
  if (!rejected.length || row.partial || refs.length < 2 || refs.length !== Number(row.imageCount) ||
      !event.date || UPDATE.test(row.title + '\n' + row.plainText)) return false;
  return rejected.some(old => {
    const original = evidenceRefs(parsed(old.photoRefs, []));
    if (!Array.isArray(original) || original.length !== refs.length || Number(old.imageCount) !== refs.length ||
        !refs.every((ref, index) => ref === original[index]) || !samePublication(old, row) ||
        typeof old.evidence !== 'string' || old.evidence.replace(/[^\p{L}\p{N}]/gu, '').length < 12) return false;
    // The full ordered gallery and the old literal event excerpt must agree.
    // In particular an event day inferred only from publication cannot veto.
    const verdict = { sameEvent: true, index: 0, evidence: old.evidence };
    const options = { requireExactOccurrence: true };
    return Boolean(assess(event, [], old, verdict, signals, options) &&
      assess(event, [], row, verdict, signals, options));
  });
}

module.exports = { isRejectedEdition };
