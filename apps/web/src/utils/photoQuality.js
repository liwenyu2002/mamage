import { readPhotoTags } from './photoTags';

export const AI_QUALITY_TAGS = ['AI rejected', 'AI recommended', 'AI medium'];

export function getPhotoAiScore(photo) {
  const value = photo?.aiScore ?? photo?.ai_score;
  if (value == null || String(value).trim() === '') return null;
  const score = Number(value);
  return Number.isFinite(score) ? score : null;
}

export function getPhotoAiQuality(photo) {
  const raw = photo?.aiQuality ?? photo?.ai_quality;
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

export function getPhotoAiLabel(photo, tags = readPhotoTags(photo?.tags)) {
  const tier = getPhotoAiQuality(photo)?.tier;
  if (['rejected', 'recommended', 'medium'].includes(tier)) return tier;
  if (tags.includes('AI rejected') || tags.includes('不推荐')) return 'rejected';
  if (tags.includes('AI recommended')) return 'recommended';
  if (tags.includes('AI medium') || tags.includes('中等')) return 'medium';
  const score = getPhotoAiScore(photo);
  if (score === null) return null;
  if (score <= 40) return 'rejected';
  return score >= 75 ? 'recommended' : 'medium';
}

export function rankSimilarPhotos(group, photos) {
  const scored = group.map(id => ({ id: String(id), score: getPhotoAiScore(photos[id]) }))
    .filter(item => item.score !== null);
  const topIds = new Set(), lowerIds = new Set();
  if (scored.length >= 2) {
    const highest = scored.reduce((max, item) => Math.max(max, item.score), -Infinity);
    for (const { id, score } of scored) {
      if (score === highest) topIds.add(id);
      else if (photos[id].tags !== undefined && !readPhotoTags(photos[id].tags).includes('推荐')) lowerIds.add(id);
    }
  }
  return { topIds, lowerIds };
}

export function getAISelectionLabel(label) {
  if (label === 'recommended') return 'AI推荐';
  if (label === 'medium') return 'AI中等';
  if (label === 'rejected') return 'AI不推荐';
  return '';
}

export function getAISelectionColor(label) {
  if (label === 'recommended') return '#16a34a';
  if (label === 'medium') return '#f59e0b';
  if (label === 'rejected') return '#dc2626';
  return '#64748b';
}

// AI 选片 2.0：0-100 综合分与质量详情（dims/flags/reason）随照片元数据下发
export function formatAiQualityTooltip(quality, score) {
  if (!quality) return '';
  const parts = [];
  if (score !== null) parts.push(`综合 ${score} 分`);
  const d = quality.dims || {};
  const dimText = [
  d.sharpness !== undefined ? `锐度${d.sharpness}` : null,
  d.exposure !== undefined ? `曝光${d.exposure}` : null,
  d.composition !== undefined ? `构图${d.composition}` : null,
  d.subject !== undefined ? `主体${d.subject}` : null,
  d.moment !== undefined ? `瞬间${d.moment}` : null,
  d.aesthetics !== undefined ? `美感${d.aesthetics}` : null].
  filter(Boolean).join(' · ');
  if (dimText) parts.push(dimText);
  if (Array.isArray(quality.flags) && quality.flags.length) parts.push(`缺陷：${quality.flags.join('、')}`);
  if (quality.reason) parts.push(quality.reason);
  return parts.join('\n');
}
