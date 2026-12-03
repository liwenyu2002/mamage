export const REJECT_MAX = 40;
export const RECOMMEND_MIN = 75;

// In a legacy row with contradictory labels, a recorded defect wins.
export const tierTags = {
  rejected: ['AI rejected', '不推荐'],
  recommended: ['AI recommended'],
  medium: ['AI medium', '中等'],
};
export const AI_QUALITY_TAGS = Object.keys(tierTags).map(tier => 'AI ' + tier);

export function scoreTier(score) {
  if (!Number.isFinite(score)) return null;
  if (score <= REJECT_MAX) return 'rejected';
  return score >= RECOMMEND_MIN ? 'recommended' : 'medium';
}

export function photoQualityTier(tier, tags, score) {
  if (Object.hasOwn(tierTags, tier)) return tier;
  for (const [label, candidates] of Object.entries(tierTags)) {
    if (candidates.some(tag => tags.includes(tag))) return label;
  }
  return scoreTier(score);
}
