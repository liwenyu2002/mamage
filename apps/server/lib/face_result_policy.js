const CURRENT_FACE_REVISION = 'face-policy-20261009-v2';
const LEGACY_BLOCKED_STATUS = 'legacy_blocked';
const INACTIVE_STATUSES = new Set(['rejected', 'deleted', LEGACY_BLOCKED_STATUS]);
// A copy inherits the human decision, but only a new review can supply another reference sample.
const PROTECTED_FEEDBACK_KINDS_SQL = "('explicit', 'group', 'inherited')";
const automaticMatches = new Set(['strong_match', 'strong_match_fallback', 'burst_prior', 'auto_create']);
const identityLabels = new Map([
  ['explicit', '人工点选归属'], ['group', '人工分组归属'],
  ['inherited', '沿用原照人工归属'], ['reviewed', '人工归属记录'], ['automatic', '系统自动关联'],
]);

const reviewReasons = new Map([
  ['ambiguous_match', '前两位候选得分接近'],
  ['manual_separation_conflict', '得分接近的候选人物曾被人工分开'],
  ['manual_reference_conflict', '自动匹配结果与人工参考照不一致'],
  ['strong_conflict', '这张合影中另有人脸匹配同一人物'],
  ['weak_match_conflict', '这张合影中另有人脸匹配同一人物'],
  ['weak_match', '候选得分不足以自动确认归属'],
]);

function faceReviewReason(status, personId, decision) {
  return status === 'suspect' && personId == null ? reviewReasons.get(decision) || null : null;
}

function identitySourceFor(face) {
  if (face.unverifiedExplicit) return 'reviewed';
  if (isReviewedFeedback(face) || face.sample_kind === 'inherited') return face.sample_kind;
  return automaticMatches.has(face.clusterDecision) ? 'automatic' : null;
}

function identityLabel(status, source) {
  return status === 'confirmed' ? identityLabels.get(source) || '归属来源未记录' : '候选人物待核对';
}

function isUsableFaceResult(row) {
  return Boolean(row && !INACTIVE_STATUSES.has(row.status));
}

function usableFaceSql(alias = '') {
  if (alias && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('invalid face SQL alias');
  const column = alias ? `${alias}.status` : 'status';
  return `${column} NOT IN ('rejected', 'deleted', '${LEGACY_BLOCKED_STATUS}')`;
}

function isReviewedFeedback(row) {
  return row?.sample_kind === 'explicit' || row?.sample_kind === 'group';
}

module.exports = { CURRENT_FACE_REVISION, LEGACY_BLOCKED_STATUS, PROTECTED_FEEDBACK_KINDS_SQL,
  isUsableFaceResult, usableFaceSql, faceReviewReason, isReviewedFeedback, identitySourceFor, identityLabel };
