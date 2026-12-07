function anyTag(...tags) {
  return '(' + tags.map(tag => `COALESCE(JSON_CONTAINS(p.tags, '${JSON.stringify(tag)}'), 0)`).join(' OR ') + ')';
}

function photoContentWhere(contentFilter) {
  if (!['no-faces', 'no-people'].includes(contentFilter)) return '';
  const noPeople = `(${anyTag('无人', '无人物')} AND NOT ${anyTag('人物', '单人', '双人', '多人', '群像', '人像', '背影')})`;
  const positiveEvidence = contentFilter === 'no-faces' ? `(${noPeople} OR ${anyTag('无人脸', '无可见人脸')})` : noPeople;
  // Missing face rows do not imply that an image has been analysed or that it has no faces.
  return `AND p.ai_status = 'done' AND ${positiveEvidence}
    AND NOT ${anyTag('人脸', '正脸', '侧脸', '合影', '自拍', '面部特写')}
    AND NOT EXISTS (SELECT 1 FROM photo_faces cwf WHERE cwf.organization_id <=> p.organization_id AND cwf.photo_id = p.id)`;
}

module.exports = { photoContentWhere };
