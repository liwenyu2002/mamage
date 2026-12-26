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
  // Deleting just a URL does not detach its quoted text from access checks.
  // Pasting a completely new manuscript, or emptying the field, clears old links.
  const body = text => lines(text).map(line => line.trim()).filter(line => line && !/^https?:\/\//i.test(line));
  const keptText = material.trim() && body(form.sourceMaterial).some(line => links.has(line));
  for (const ref of previous) {
    if (links.has(ref.url) || keptText) saved.set(keyOf(ref), ref);
  }
  for (const ref of added) {
    if (ref?.url && links.has(ref.url)) saved.set(keyOf(ref), ref);
  }
  return { ...form, sourceMaterial: material, activitySources: saved.size ? [...saved.values()] : undefined };
}

export function detachActivitySource(form, source) {
  const remaining = references(form).filter(ref => keyOf(ref) !== keyOf(source));
  const sharedLink = remaining.some(ref => ref.url === source.url);
  // Never delete a paragraph or a URL embedded in hand-edited prose.
  const sourceMaterial = sharedLink ? form.sourceMaterial
    : lines(form.sourceMaterial).filter(line => line.trim() !== source.url).join('\n');
  return { ...form, sourceMaterial, activitySources: remaining.length ? remaining : undefined };
}
