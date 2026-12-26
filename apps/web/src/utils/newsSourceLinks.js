// An article link alone is not an identity. Two events can keep different
// confirmed versions of the same URL.
const keyOf = ref => `${ref.eventId}:${ref.assetId}`;
const lines = text => String(text || '').split(/\r?\n/);
const references = form => Array.isArray(form.activitySources) ? form.activitySources.filter(ref => ref?.url) : [];

export function editSourceMaterial(form, material, added = []) {
  const previous = references(form);
  if (!previous.length && !added.length) return { ...form, sourceMaterial: material };
  const links = new Set(lines(material).map(line => line.trim()));
  const saved = new Map();
  // A URL edit must leave the excerpt's version pinned. For tracked material,
  // decide per report so the unchanged B excerpt does not retain deleted A.
  const body = text => lines(text).map(line => line.trim()).filter(line => line && !/^https?:\/\//i.test(line));
  const keptText = material.trim() && body(form.sourceMaterial).some(line => links.has(line));
  for (const ref of previous) {
    const siblingLines = new Set(previous.filter(other => other !== ref)
      .flatMap(other => (other.excerpts || []).flatMap(body)));
    const keptExcerpt = ref.excerpts?.some(excerpt => includesExcerpt(material, excerpt) ||
      body(excerpt).some(line => !siblingLines.has(line) && links.has(line)));
    if (links.has(ref.url) || (ref.excerpts?.length ? keptExcerpt : keptText)) saved.set(keyOf(ref), ref);
  }
  for (const ref of added) {
    if (!ref?.url || (!ref.excerpts && !links.has(ref.url))) continue;
    const prior = saved.get(keyOf(ref));
    saved.set(keyOf(ref), ref.excerpts ? {
      ...ref, excerpts: [...new Set([...(prior?.excerpts || []), ...ref.excerpts])],
    } : ref);
  }
  return { ...form, sourceMaterial: material, activitySources: saved.size ? [...saved.values()] : undefined };
}

const lineText = text => '\n' + lines(text).join('\n') + '\n';
const includesExcerpt = (text, excerpt) => lineText(text).includes('\n' + excerpt + '\n');

function removeExcerpt(text, excerpt) {
  if (!includesExcerpt(text, excerpt)) return text;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const needle = '\n' + excerpt + '\n';
  let value = lineText(text);
  while (value.includes(needle)) value = value.replace(needle, '\n');
  return value.slice(1, -1).replace(/\n/g, newline);
}

export function appendActivityMaterial(form, suffix, added) {
  const existing = form.sourceMaterial || '';
  const prior = new Map(references(form).map(ref => [keyOf(ref), ref]));
  for (const ref of added) {
    const old = prior.get(keyOf(ref));
    if (old && old.version !== ref.version) return null;
  }
  // Exact re-imports (including legacy records) are a no-op for the text.
  let addition = includesExcerpt(existing, suffix.trim()) ? '' : suffix;
  for (const ref of added) {
    const old = prior.get(keyOf(ref));
    if (!old?.excerpts) continue;
    for (const excerpt of ref.excerpts || []) {
      if (old.excerpts.includes(excerpt) && includesExcerpt(existing, excerpt)) addition = removeExcerpt(addition, excerpt);
    }
    if (includesExcerpt(existing, ref.url)) addition = removeExcerpt(addition, ref.url);
  }
  const material = addition.trim() ? existing + (existing ? '\n\n' : '') + addition.trim() : existing;
  return editSourceMaterial(form, material, added);
}

export function detachActivitySource(form, source) {
  const remaining = references(form).filter(ref => keyOf(ref) !== keyOf(source));
  const sharedLink = remaining.some(ref => ref.url === source.url);
  let sourceMaterial = form.sourceMaterial || '';
  for (const excerpt of source.excerpts || []) {
    const shared = remaining.some(ref => ref.excerpts?.some(other => other.includes(excerpt) || excerpt.includes(other)));
    if (!shared) sourceMaterial = removeExcerpt(sourceMaterial, excerpt);
  }
  if (!sharedLink) sourceMaterial = removeExcerpt(sourceMaterial, source.url);
  return { ...form, sourceMaterial, activitySources: remaining.length ? remaining : undefined };
}
