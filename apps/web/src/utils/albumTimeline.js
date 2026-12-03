export function normalizeTimelineSections(input) {
  let rows = input;
  if (typeof rows === 'string') {
    try { rows = JSON.parse(rows); }
    catch { rows = input.split(/\r?\n/); }
  }
  if (!Array.isArray(rows)) return [];
  return rows.map((row, index) => {
    const section = typeof row === 'string' ? { name: row } : row;
    const id = String(section?.id ?? section?.sectionId ?? section?.timelineSectionId ?? '').trim();
    const name = String(section?.name || section?.title || section?.label || '').trim();
    const order = Number(section?.sortOrder ?? section?.sort_order);
    return { id, key: id || `name:${name}:${index}`, name,
      sectionTime: String(section?.sectionTime || section?.section_time || section?.time || '').trim(),
      sortOrder: Number.isFinite(order) ? order : index };
  }).filter(section => section.name)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

export function getPhotoTimelineSectionId(photo) {
  return String(photo?.timelineSectionId ?? photo?.timeline_section_id ?? photo?.sectionId ?? photo?.section_id ?? '').trim();
}

export function getPhotoTimelineSectionLabel(photo, sections) {
  const label = String(photo?.timelineSectionName || photo?.timeline_section_name || photo?.sectionName || '').trim();
  if (label) return label;
  const id = getPhotoTimelineSectionId(photo);
  return (id && sections?.find(section => section.id === id)?.name) || '';
}
