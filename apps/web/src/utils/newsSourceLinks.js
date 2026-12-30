// An article link alone is not an identity. Two events can keep different
// confirmed versions of the same URL.
const keyOf = ref => `${ref.eventId}:${ref.assetId}`;
const lines = text => String(text || '').split(/\r?\n/);
const references = form => Array.isArray(form.activitySources) ? form.activitySources.filter(ref => ref?.url) : [];

// ActivityLookup separates the source line from its heading and optional
// archived body. Only an exact whole-block deletion can disambiguate copies.
function deletedCopy(previous, before, after) {
  if (!before || after.length >= before.length || previous.length < 2) return;
  const urls = new Set(previous.map(ref => ref.url));
  if (urls.size === previous.length) return;
  const compact = text => lines(text).map(line => line.trim()).filter(Boolean).join('\n');
  const oldText = compact(before), newText = compact(after);
  for (const url of urls) {
    const copies = previous.filter(ref => ref.url === url);
    if (copies.length < 2 || !after.includes(url) ||
        copies.some(ref => !ref.version || !ref.excerpts?.[0] || ref.excerpts.length > 2)) continue;
    if (lines(oldText).filter(line => line === url).length !== copies.length ||
        lines(newText).filter(line => line === url).length !== copies.length - 1) continue;
    const blocks = copies.map(({ excerpts: [head, body] }) => compact([head, url, body].join('\n')));
    if (new Set(blocks).size !== blocks.length || !blocks.every(block => uniqueExcerpt(oldText, block))) continue;
    const index = blocks.findIndex(block => !includesExcerpt(newText, block));
    if (index >= 0 && removeExcerpt(oldText, blocks[index]) === newText &&
        blocks.every((block, i) => i === index || includesExcerpt(newText, block))) return copies[index];
  }
}

export function editSourceMaterial(form, material, added = []) {
  const previous = references(form);
  if (!previous.length && !added.length) return { ...form, sourceMaterial: material };
  const links = new Set(lines(material).map(line => line.trim()));
  const saved = new Map();
  const removed = deletedCopy(previous, form.sourceMaterial, material);
  // A URL edit must leave the excerpt's version pinned. For tracked material,
  // decide per report so the unchanged B excerpt does not retain deleted A.
  const body = text => lines(text).map(line => line.trim()).filter(line => line && !/^https?:\/\//i.test(line));
  const keptText = material.trim() && body(form.sourceMaterial).some(line => links.has(line));
  for (const ref of previous) {
    if (ref === removed) continue;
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
const paragraphs = excerpts => (excerpts || []).flatMap(excerpt => lines(excerpt).join('\n').split(/\n(?:[ \t]*\n)+/)).filter(Boolean);

function uniqueExcerpt(text, excerpt) {
  const value = lineText(text);
  const needle = '\n' + excerpt + '\n';
  const first = value.indexOf(needle);
  return first >= 0 && value.indexOf(needle, first + 1) === -1;
}

function removeExcerpt(text, excerpt) {
  if (!includesExcerpt(text, excerpt)) return text;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const needle = '\n' + excerpt + '\n';
  let value = lineText(text);
  while (value.includes(needle)) value = value.replace(needle, '\n');
  return value.slice(1, -1).replace(/\n/g, newline);
}

// The preview and the writer must count an exact re-import only once.
export function hasActivityMaterial(text, suffix) {
  return includesExcerpt(text, suffix.trim());
}

// An intact selection can belong to both sources. The library may prefix its title.
function samePublishedExcerpt(clip, ref, excerpt) {
  return clip.kind === 'material' && ref.url && clip.url === ref.url &&
    (clip.text === excerpt || (!clip.omitTitle && clip.text === clip.title + '\n\n' + excerpt));
}

export function sharedActivityText(form, clip) {
  return references(form).some(ref => ref.excerpts?.some(text =>
    samePublishedExcerpt(clip, ref, text) && uniqueExcerpt(form.sourceMaterial, text)));
}

export function appendActivityMaterial(form, suffix, added, clips = []) {
  const existing = form.sourceMaterial || '';
  const prior = new Map(references(form).map(ref => [keyOf(ref), ref]));
  for (const ref of added) {
    const old = prior.get(keyOf(ref));
    if (old && old.version !== ref.version) return null;
  }
  // Exact re-imports (including legacy records) are a no-op for the text.
  let addition = hasActivityMaterial(existing, suffix) ? '' : suffix;
  for (const ref of added) {
    const old = prior.get(keyOf(ref));
    const selected = ref.excerpts?.[0];
    if (added.length === 1 && ref.excerpts?.length === 1 &&
        clips.some(clip => samePublishedExcerpt(clip, ref, selected)) && uniqueExcerpt(existing, selected)) {
      addition = removeExcerpt(addition, selected);
    }
    if (!old?.excerpts) continue;
    for (const excerpt of ref.excerpts || []) {
      if (old.excerpts.includes(excerpt) && includesExcerpt(existing, excerpt)) addition = removeExcerpt(addition, excerpt);
    }
    if (includesExcerpt(existing, ref.url)) addition = removeExcerpt(addition, ref.url);
  }
  const material = addition.trim() ? existing + (existing ? '\n\n' : '') + addition.trim() : existing;
  return editSourceMaterial(form, material, added);
}

export function detachActivitySource(form, source, clips = []) {
  const remaining = references(form).filter(ref => keyOf(ref) !== keyOf(source));
  const sharedLink = remaining.some(ref => ref.url === source.url);
  const shared = source.excerpts?.filter(text => clips.some(clip => samePublishedExcerpt(clip, source, text)));
  const otherParagraphs = remaining.flatMap(ref => paragraphs(ref.excerpts)).concat(paragraphs(shared));
  const unknownSources = remaining.some(ref => !ref.excerpts?.length);
  const removedParagraphs = new Set(paragraphs(source.excerpts));
  let sourceMaterial = form.sourceMaterial || '';
  let keptUncertain = !removedParagraphs.size;
  for (const paragraph of removedParagraphs) {
    if (otherParagraphs.includes(paragraph)) continue;
    // An edited, partially shared or repeated paragraph cannot be attributed safely.
    if (unknownSources || otherParagraphs.some(other => other.includes(paragraph) || paragraph.includes(other)) ||
        !uniqueExcerpt(sourceMaterial, paragraph)) {
      keptUncertain = true;
    } else sourceMaterial = removeExcerpt(sourceMaterial, paragraph);
  }
  if (!sharedLink && includesExcerpt(sourceMaterial, source.url)) {
    if (uniqueExcerpt(sourceMaterial, source.url)) sourceMaterial = removeExcerpt(sourceMaterial, source.url);
    else keptUncertain = true;
  }
  return {
    form: { ...form, sourceMaterial, activitySources: remaining.length ? remaining : undefined },
    keptUncertain: keptUncertain && Boolean(sourceMaterial.trim()),
  };
}
