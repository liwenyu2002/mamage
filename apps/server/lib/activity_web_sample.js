const { albumSample, referencedPhotos, SAMPLE_LIMIT } = require('./queries/activity_web_album');
const { albumContext, readRefs, readSceneRefs } = require('./activity_web_context');

// Re-load only the positive lookups, never an old gallery or a saved thumbnail
// URL. A stored ID alone supplies no evidence: readRefs/readSceneRefs validate
// its hash and version against the live, scoped photo rows.
function pinnedIds(evidence) {
  const ids = new Set();
  for (const row of evidence) {
    if (row?.mediaVersion !== 1 || !Array.isArray(row.pins) || row.pins.length > 6) continue;
    for (const pin of row.pins) {
      if (Array.isArray(pin) && pin.length === 2 && Number.isSafeInteger(pin[0]) && pin[0] > 0 &&
          Number.isSafeInteger(pin[1]) && pin[1] >= 0) ids.add(pin[0]);
    }
  }
  return ids;
}

async function previousPhotos(db, job, base, ids) {
  const missing = [...ids].filter(id => !base.byId.has(id));
  return missing.length ? referencedPhotos(db, job, missing) : [];
}

// Search terms, OCR and the agenda always come from the same first sample.
// The rotating frame set can contribute only individually verified photos.
function extend(base, extra) {
  if (!extra.length) return base;
  const byId = new Map(base.byId);
  for (const [id, photo] of albumContext(extra).byId) {
    if (!byId.has(id)) byId.set(id, photo);
  }
  return { ...base, byId, stableIds: base.byId };
}

function sampleContext(photos, day) {
  const context = albumContext(photos, day);
  if (photos.length >= SAMPLE_LIMIT) context.rotating = true;
  return context;
}

async function reviewContext(db, job, photos, day, evidence) {
  const base = sampleContext(photos, day);
  if (evidence.some(row => row?.pins?.length)) base.rotating = true;
  return extend(base, await previousPhotos(db, job, base, pinnedIds(evidence)));
}

function keepMatches(selected, previous, context, evidence) {
  // A replaced image must be compared again. Its lookup ID may still be
  // useful even though the old version no longer grants any evidence.
  const keep = pinnedIds(evidence);
  for (const row of evidence) {
    for (const id of [...readRefs(context, row), ...readSceneRefs(context, row)]) keep.add(id);
  }
  for (const photo of previous) {
    if (!keep.has(photo.id) || selected.some(p => p.id === photo.id)) continue;
    // Replace a slot from the same section whenever possible. Do not lose
    // the only frame from a short segment to make room for a different one.
    let index = selected.findIndex(p => p.sectionId === photo.sectionId && !keep.has(p.id));
    if (index < 0) {
      const counts = new Map();
      for (const p of selected) counts.set(p.sectionId, (counts.get(p.sectionId) || 0) + 1);
      index = selected.findIndex(p => counts.get(p.sectionId) > 1 && !keep.has(p.id));
    }
    if (index < 0) index = selected.findIndex(p => !keep.has(p.id));
    if (index >= 0) selected[index] = photo;
  }
}

// Avoid moving the two sides in lockstep. Leave the same illustrations in
// play while each selected section advances past its largest sampling gap.
// Very large or sparse albums should still get new illustrations after 16 visits.
function illustrationPass(photos, round) {
  if (!Number.isSafeInteger(round) || round <= 0) return 0;
  if (photos.length < SAMPLE_LIMIT) return round;
  const sections = new Map();
  for (const { sectionId, sectionTotal } of photos) {
    if (!sections.has(sectionId)) sections.set(sectionId, { total: sectionTotal, count: 0 });
    sections.get(sectionId).count++;
  }
  let visits = 1;
  for (const { count, total } of sections.values()) {
    if (total > count) visits = Math.max(visits, count === 1 ? total : Math.ceil((total - 1) / (count - 1)));
  }
  return Math.floor(round / Math.min(16, visits));
}

// A refresh and a fresh search in one job share the same bounded gallery.
// Delay the second metadata query until an article actually has illustrations.
function createAlbumSample(db, job, photos, day) {
  const base = sampleContext(photos, day);
  let lookup, selected;

  // The group check may narrow the batch. Reuse even missing IDs, but
  // keep pins belonging only to skipped articles out of the comparison.
  async function previous(evidence) {
    const ids = pinnedIds(evidence);
    if (!ids.size) return [];
    if (!lookup || [...ids].some(id => !lookup.ids.has(id))) {
      lookup = { ids, rows: previousPhotos(db, job, base, ids) };
    }
    return (await lookup.rows).filter(photo => ids.has(photo.id));
  }

  async function context(evidence = []) {
    return extend(base, await previous(evidence));
  }

  async function select(evidence) {
    const earlier = await previous(evidence);
    const rotated = base.rotating && job.round > 0 ? await albumSample(db, job, { round: job.round }) : photos;
    const context = extend(base, [...earlier, ...(rotated === photos ? [] : rotated)]);
    if (evidence.length && rotated !== photos) keepMatches(rotated, [...photos, ...earlier], context, evidence);
    return { photos: rotated, context };
  }

  return { base, context, illustrationRound: illustrationPass(photos, job.round),
    gallery: (evidence = []) => (selected ??= select(evidence)) };
}

module.exports = { createAlbumSample, reviewContext };
