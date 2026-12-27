const normalize = value => typeof value === 'string' ? value.replace(/\r\n/g, '\n') : '';

// ActivityLookup stores the text before and (for an archive) after the URL.
// Only remove intact blocks. A partial match could leave edited report text
// behind with its access check detached.
function withoutReports(text, sources) {
  if (!sources.length) return null;
  const ranges = [];
  for (const source of sources) {
    const url = normalize(source?.url);
    const excerpts = source?.excerpts;
    if (!/^https?:\/\/\S+$/i.test(url) || !Array.isArray(excerpts) || !excerpts.length || excerpts.length > 2 ||
        excerpts.some(part => !normalize(part).trim())) return null;
    const at = text.indexOf(url);
    if (at < 0 || text.indexOf(url, at + 1) !== -1) return null;
    const [head, body] = excerpts.map(normalize);
    const prefix = head + (text[at - 2] === '\n' ? '\n\n' : '\n');
    const block = prefix + url + (body ? '\n\n' + body : '');
    const start = at - prefix.length, end = start + block.length;
    if (start < 0 || !text.startsWith(block, start) || (start && text[start - 1] !== '\n') ||
        (end < text.length && text[end] !== '\n')) return null;
    ranges.push({ start, end });
  }
  const kept = [];
  let from = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (start < from) return null;
    kept.push(text.slice(from, start));
    from = end;
  }
  kept.push(text.slice(from));
  return kept.map(part => part.replace(/^\n{1,2}|\n{1,2}$/g, '')).filter(Boolean).join('\n\n');
}

export function redactWechatActivityMaterial(draft) {
  const { formValues, publicationClips } = draft;
  const activitySources = formValues?.activitySources;
  const sources = Array.isArray(activitySources) ? activitySources : [];
  // Recovery writes an explicit [] alongside the blocked job. A missing
  // legacy field or a previous gallery failure alone cannot establish that.
  const previous = draft.channelJobs?.wechat_article;
  const redacted = Array.isArray(activitySources) && !activitySources.length &&
    previous?.errorCode === 'ACTIVITY_SOURCE_UNAVAILABLE' && ['activity', 'scope'].includes(previous.sourceKind);

  const text = normalize(formValues?.sourceMaterial);
  const urls = sources.map(source => normalize(source?.url).trim()).filter(Boolean);
  const reportLines = sources.flatMap(source => [source?.title, ...(Array.isArray(source?.excerpts) ? source.excerpts : [])])
    .flatMap(part => normalize(part).split('\n')).map(line => line.trim()).filter(Boolean);
  // An all-reports import can have an event heading outside the excerpt ranges.
  const overlaps = value => value.includes('以下报道供核实活动事实。') || urls.some(url => value.includes(url)) ||
    reportLines.some(line => value.includes(line));
  const linked = clip => urls.includes(normalize(clip?.url).trim());
  const clips = Array.isArray(publicationClips) ? publicationClips : [];
  const sameReport = clips.some(clip => clip?.kind === 'material' && linked(clip));
  const notes = redacted ? text : sameReport ? null : withoutReports(text, sources);
  const uncertain = notes === null || overlaps(notes);
  const material = uncertain ? text : notes;
  const lines = '\n' + material + '\n';
  const ranges = [];
  const kept = clips.filter(clip => {
    if (clip?.kind === 'style') return true;
    const fragment = normalize(clip?.text);
    if (clip?.kind !== 'material' || !fragment.trim() || typeof clip.title !== 'string' ||
        typeof clip.platformName !== 'string' || (uncertain && (linked(clip) || overlaps(fragment)))) return false;
    const needle = '\n' + fragment + '\n';
    const start = lines.indexOf(needle);
    if (start < 0 || lines.indexOf(needle, start + 1) !== -1) return false;
    if (uncertain) ranges.push({ start, end: start + fragment.length });
    return true;
  });

  // Legacy or edited sources: copy only surviving independent whole clips,
  // in the editor's current order. Never repopulate from citation metadata.
  let sourceMaterial = material;
  if (uncertain) {
    sourceMaterial = '';
    let from = 0;
    for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
      if (start >= from && sourceMaterial) sourceMaterial += '\n\n';
      sourceMaterial += text.slice(Math.max(start, from), end);
      from = Math.max(from, end);
    }
  }
  return { ...draft, formValues: { ...formValues, sourceMaterial, activitySources: [] },
    ...(publicationClips && { publicationClips: kept }) };
}
