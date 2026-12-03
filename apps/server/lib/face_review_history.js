// An old merge panel submitted every rendered avatar as an explicit reference.
function verifiedReferenceRows(rows, history) {
  const active = new Map(rows.filter(row => row.sample_kind === 'explicit').map(row => [Number(row.face_id), row]));
  const state = new Map();
  for (const event of history) {
    const id = Number(event.face_id), current = active.get(id);
    if (!current || Number(event.event_id) > Number(current.event_id)) continue;
    const to = Number(event.to_person_id), from = Number(event.from_person_id);
    const previous = state.get(id);
    let reason = null;
    if (to && event.kind === 'explicit') {
      if (event.action === 'label') reason = 'label';
      if (event.action === 'split' && Number(event.is_seed)) reason = 'splitSeed';
      else if (event.action === 'split' && Number(event.is_adjusted) && from !== to) reason = 'splitChoice';
      if (event.action === 'merge' && event.reference_selection === 'manual') reason = 'mergeChoice';
    }
    let reviewEvent = reason ? Number(event.event_id) : null;
    if (!reason && to && previous && (previous.person === to || (event.action === 'merge' && previous.person === from))) {
      reason = previous.reason;
      reviewEvent = previous.reviewEvent;
    }
    state.set(id, {person:to, reason, reviewEvent});
  }
  const evidence = {label:0, splitSeed:0, splitChoice:0, mergeChoice:0, unverified:0};
  const reviewEventByFace = new Map();
  const samples = rows.map(row => {
    if (row.sample_kind !== 'explicit') return row;
    const last = state.get(Number(row.face_id));
    const reason = last?.person === Number(row.person_id) && last.reason;
    evidence[reason || 'unverified']++;
    if (reason) reviewEventByFace.set(Number(row.face_id), last.reviewEvent);
    return reason ? row : {...row, sample_kind:'group', unverifiedExplicit:true};
  });
  return {samples, evidence, reviewEventByFace};
}

async function referenceHistory(db, organization, faceIds) {
  const params = [];
  let filter = '';
  if (organization != null) { filter += ' AND e.organization_id = ?'; params.push(organization); }
  if (faceIds) { filter += ' AND h.face_id IN (?)'; params.push(faceIds); }
  const [events] = await db.query(`SELECT e.id AS event_id, e.action, h.face_id, h.kind,
    h.from_person_id, h.to_person_id, e.details->>'$.referenceSelection' AS reference_selection,
    JSON_CONTAINS(e.details->'$.seedFaceIds', CAST(h.face_id AS JSON)) AS is_seed,
    JSON_CONTAINS(e.details->'$.adjustedFaceIds', CAST(h.face_id AS JSON)) AS is_adjusted
    FROM face_feedback_events e
    JOIN JSON_TABLE(e.details, '$.faces[*]' COLUMNS(
      face_id BIGINT PATH '$.faceId', kind VARCHAR(16) PATH '$.kind',
      from_person_id BIGINT PATH '$.fromPersonId', to_person_id BIGINT PATH '$.toPersonId'
    )) AS h
    JOIN face_identity_feedback f ON f.organization_id=e.organization_id AND f.face_id=h.face_id
      AND f.sample_kind='explicit' AND f.person_id IS NOT NULL AND e.id<=f.event_id
    WHERE e.action IN ('label','split','merge') ${filter}
    ORDER BY e.id`, params);
  return events;
}

async function resolveReferenceRows(db, organization, rows) {
  const explicit = rows.filter(row => row.sample_kind === 'explicit');
  if (!explicit.length) return rows;
  const ids = explicit.map(row => row.face_id).filter(id => id != null);
  if (!ids.length) return verifiedReferenceRows(rows, []).samples;
  return verifiedReferenceRows(rows, await referenceHistory(db, organization, ids)).samples;
}

module.exports = {verifiedReferenceRows, referenceHistory, resolveReferenceRows};
