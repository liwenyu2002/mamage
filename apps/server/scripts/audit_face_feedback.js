// Read-only evaluation of the reviewed reference layer. Never export names or vectors.
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const { parseArgs } = require('node:util');
const { pool } = require('../db');
const { buildFeedbackReferences, prepareReferenceScores, scorePreparedReferences, normalize, pairKey, embeddingKey } = require('../lib/face_feedback');
const { verifiedReferenceRows, referenceHistory } = require('../lib/face_review_history');
const { isReviewedFeedback } = require('../lib/face_result_policy');
const { classifyIdentityMatch, matchMargin } = require('../lib/face_matching');
const { getOrgFaceClusterConfig, MIN_THRESHOLD, MAX_THRESHOLD } = require('../lib/face_cluster_config');

// A copied photo can have a new ID and URL. Keep connected copies on one side of the split.
function photoFamilies(samples) {
  const parent = new Map();
  function root(key) {
    let current = key;
    while (parent.has(current)) current = parent.get(current);
    if (current !== key) parent.set(key, current);
    return current;
  }
  for (const sample of samples) {
    const photo = root('photo:' + sample.photo_id);
    const keys = [];
    if (sample.vec) keys.push(embeddingKey(sample, sample.vec));
    if (sample.asset_key) keys.push('asset:' + sample.asset_key);
    if (sample.source_photo_id) keys.push('photo:' + sample.source_photo_id);
    for (const key of keys) {
      const other = root(key);
      if (photo !== other) parent.set(other, photo);
    }
  }
  return id => root('photo:' + id);
}

function reviewedSamples(rows) {
  return rows.filter(isReviewedFeedback).map(row => ({ ...row, vec: normalize(row.normalized_embedding) }));
}

function abstentionCounts() {
  return { noCandidates: 0, belowThreshold: 0, separatedPeople: 0, nearTie: 0 };
}

// Report how concentrated the reviewed decisions are without printing person, album or photo IDs.
function decisionSpread() {
  const people = new Map(), albums = new Set(), families = new Set(), wrongAlbums = new Set(), recipients = new Set();
  let unknownAlbum = 0;
  return {
    add(sample, outcome, assignedId) {
      const person = Number(sample.person_id);
      if (!people.has(person)) people.set(person, { n: 0, correct: 0, wrong: 0 });
      const counts = people.get(person);
      counts.n++;
      if (outcome !== 'abstained') counts[outcome]++;
      families.add(sample.family);
      if (sample.project_id == null) unknownAlbum++;
      else albums.add(sample.project_id);
      if (outcome === 'wrong') {
        recipients.add(assignedId);
        if (sample.project_id != null) wrongAlbums.add(sample.project_id);
      }
    },
    summary() {
      const counts = [...people.values()];
      const meanRate = field => counts.length ? counts.reduce((sum, row) => sum + row[field] / row.n, 0) / counts.length : null;
      return {
        people: people.size, albums: albums.size, photoFamilies: families.size, missingAlbumQueries: unknownAlbum,
        mostQueriesForOnePerson: counts.reduce((max, row) => Math.max(max, row.n), 0),
        peopleWithWrongAssignment: counts.filter(row => row.wrong).length, distinctWrongRecipients: recipients.size,
        albumsWithWrongAssignment: wrongAlbums.size, meanCorrectRatePerPerson: meanRate('correct'), meanWrongRatePerPerson: meanRate('wrong'),
      };
    },
  };
}

function prepareProfiles(references) {
  return [...references].map(([personId, refs]) => {
    const explicit = refs.filter(ref => ref.sample_kind === 'explicit');
    const effective = explicit.length ? explicit : refs;
    return {
      personId, scores: prepareReferenceScores(refs), evidence: explicit.length ? 'explicit' : 'groupOnly',
      families: new Set(effective.map(ref => ref.family)).size,
      albums: effective.every(ref => ref.project_id != null) ? new Set(effective.map(ref => ref.project_id)).size : null,
    };
  });
}

function rankProfiles(sample, profiles) {
  return profiles.map(profile => ({ ...profile, score: scorePreparedReferences(sample.vec, profile.scores) ?? -1 }))
    .sort((a, b) => b.score - a.score);
}

function compareReviewOrder(a, b) {
  const event = row => Number(row.review_event_id ?? row.event_id) || Infinity;
  return event(a) - event(b) || a.photo_id - b.photo_id || a.face_id - b.face_id;
}

function matchOutcome(best, personId) {
  if (!best) return 'abstained';
  return best.personId === Number(personId) ? 'correct' : 'wrong';
}

function reviewFollowup(decisions, outside, settings, report) {
  const events = new Map();
  const errors = [];
  for (const decision of decisions) {
    const event = decision.sample.review_event_id;
    if (!event) { report.missingReviewEvent++; continue; }
    report.verifiedQueries++;
    if (event !== Number(decision.sample.event_id)) report.inheritedReviewEvent++;
    events.set(event, (events.get(event) || 0) + 1);
    if (decision.outcome === 'wrong') errors.push(decision);
  }
  report.albumReviewBatches += events.size;
  for (const size of events.values()) report.largestReviewBatch = Math.max(report.largestReviewBatch, size);
  if (!errors.length) return;
  report.albumsWithWrong++;
  report.wrongQueries += errors.length;
  const [first] = errors.sort((a, b) => compareReviewOrder(a.sample, b.sample));
  const seed = first.sample;
  const firstEvent = seed.review_event_id;
  report.wrongAlbumReviewBatches += new Set(errors.map(entry => entry.sample.review_event_id)).size;
  report.wrongInFirstErrorBatch += errors.filter(entry => entry.sample.review_event_id === firstEvent).length;
  const later = decisions.filter(({sample}) => sample.review_event_id > firstEvent && sample.family !== seed.family);
  if (!later.length) return;
  report.albumsWithFollowup++;
  const profiles = prepareProfiles(buildFeedbackReferences([...outside, seed]));
  for (const {sample, outcome} of later) {
    const {best} = classifyIdentityMatch(rankProfiles(sample, profiles), settings);
    const transition = outcome + '.' + matchOutcome(best, sample.person_id);
    report.transitions[transition] = (report.transitions[transition] || 0) + 1;
    report.laterQueries++;
  }
}

function seedAlbum(queries, outside, report) {
  const selected = new Map();
  const ordered = [...queries].sort(compareReviewOrder);
  for (const row of ordered) {
    if (!selected.has(row.family)) selected.set(row.family, row);
    if (selected.size === report.maxSeedsPerAlbum) break;
  }
  const excluded = queries.filter(row => selected.has(row.family)).length;
  report.excludedQueries += excluded;
  if (excluded === queries.length) {
    report.albumsWithoutTest++;
    return null;
  }
  report.albumsCompared++;
  report.seedFacesUsed += selected.size;
  return { selected, profiles:prepareProfiles(buildFeedbackReferences([...outside, ...selected.values()])) };
}

function countTransition(transitions, cohort, current, proposed) {
  const key = [cohort, current, proposed].join('.');
  transitions[key] = (transitions[key] || 0) + 1;
}

function evaluateSamples(samples, { holdout, threshold, separations, margin = matchMargin(), compareThreshold, compareMargin, albumSeeds = 0, afterCorrection = false }, familyOf) {
  const usable = samples.filter(sample => sample.vec && (holdout !== 'album' || sample.project_id != null));
  const metrics = { references: usable.length, explicit: samples.filter(s => s.sample_kind === 'explicit').length,
    evaluated: 0, correct: 0, wrong: 0, abstained: 0, insufficientOtherPhotos: 0, skipped: 0,
    skippedReasons: { invalidOrMissingEmbedding: 0, missingAlbum: 0 },
    abstentionReasons: { known: abstentionCounts(), openSet: abstentionCounts() },
    openSet: { evaluated: 0, wrong: 0, abstained: 0 },
    assignedByReference: { explicit: { correct: 0, wrong: 0 }, groupOnly: { correct: 0, wrong: 0 } } };
  if (afterCorrection) metrics.correctionFollowup = {
    verifiedQueries:0, missingReviewEvent:0, inheritedReviewEvent:0, albumReviewBatches:0, largestReviewBatch:0,
    albumsWithWrong:0, wrongQueries:0, wrongAlbumReviewBatches:0, wrongInFirstErrorBatch:0,
    albumsWithFollowup:0, laterQueries:0, transitions:{},
  };
  if (albumSeeds) metrics.albumSeeding = { maxSeedsPerAlbum:albumSeeds, albumsCompared:0, albumsWithoutTest:0,
    seedFacesUsed:0, excludedQueries:0, evaluated:0, albumsWithNewWrong:0, albumsWithNewCorrect:0, largestGainInOneAlbum:0, transitions:{} };
  if (compareThreshold != null || compareMargin != null) metrics.comparison = { threshold: compareThreshold ?? threshold,
    margin: compareMargin ?? margin, transitions: {} };
  for (const sample of samples) {
    if (sample.sample_kind !== 'explicit') continue;
    if (!sample.vec) metrics.skippedReasons.invalidOrMissingEmbedding++;
    else if (holdout === 'album' && sample.project_id == null) metrics.skippedReasons.missingAlbum++;
  }
  metrics.trueReferenceSupport = Object.fromEntries(['correct', 'wrong', 'abstained'].map(outcome => [outcome, {
    explicit: 0, groupOnly: 0, onePhotoFamily: 0, oneAlbum: 0, belowThreshold: 0, outsideTopTwo: 0,
  }]));
  const spread = { known: decisionSpread(), openSet: decisionSpread() };
  const splits = new Map();
  for (const sample of usable) {
    sample.family = familyOf(sample.photo_id);
    const key = holdout === 'album' ? sample.project_id : sample.family;
    if (!splits.has(key)) splits.set(key, []);
    splits.get(key).push(sample);
  }
  for (const held of splits.values()) {
    const queries = held.filter(row => row.sample_kind === 'explicit');
    if (!queries.length) continue;
    const blocked = new Set(held.map(row => row.family));
    const outside = usable.filter(row => !blocked.has(row.family));
    const references = buildFeedbackReferences(outside);
    const prepared = prepareProfiles(references);
    const seeded = albumSeeds ? seedAlbum(queries, outside, metrics.albumSeeding) : null;
    const decisions = afterCorrection ? [] : null;
    let newWrong = false, newlyCorrect = 0;
    for (const sample of queries) {
      const ranked = rankProfiles(sample, prepared);
      const { best, feedbackConflict, ambiguous } = classifyIdentityMatch(ranked, { threshold, margin, separations });
      const personId = Number(sample.person_id);
      const known = references.has(personId);
      const cohort = known ? 'known' : 'openSet';
      const tally = known ? metrics : metrics.openSet;
      const outcome = matchOutcome(best, personId);
      if (decisions) decisions.push({sample, outcome});
      if (seeded && !seeded.selected.has(sample.family)) {
        const alternative = classifyIdentityMatch(rankProfiles(sample, seeded.profiles), {threshold, margin, separations});
        const after = matchOutcome(alternative.best, personId);
        countTransition(metrics.albumSeeding.transitions, cohort, outcome, after);
        metrics.albumSeeding.evaluated++;
        if (after === 'wrong' && outcome !== 'wrong') newWrong = true;
        if (after === 'correct' && outcome !== 'correct') newlyCorrect++;
      }
      tally.evaluated++;
      if (known) {
        const rank = ranked.findIndex(candidate => candidate.personId === personId);
        const actual = ranked[rank], counts = metrics.trueReferenceSupport[outcome];
        counts[actual.evidence]++;
        if (actual.families === 1) counts.onePhotoFamily++;
        if (actual.albums === 1) counts.oneAlbum++;
        if (actual.score < threshold) counts.belowThreshold++;
        if (rank >= 2) counts.outsideTopTwo++;
      }
      spread[cohort].add(sample, outcome, best?.personId);
      if (metrics.comparison) {
        const alternative = classifyIdentityMatch(ranked, { threshold:metrics.comparison.threshold, margin:metrics.comparison.margin, separations }).best;
        countTransition(metrics.comparison.transitions, cohort, outcome, matchOutcome(alternative, personId));
      }
      if (best) {
        tally[outcome]++;
        metrics.assignedByReference[best.evidence][outcome]++;
      } else {
        tally.abstained++;
        const reasons = tally === metrics ? metrics.abstentionReasons.known : metrics.abstentionReasons.openSet;
        if (!ranked.length) reasons.noCandidates++;
        else if (feedbackConflict) reasons.separatedPeople++;
        else if (ambiguous) reasons.nearTie++;
        else reasons.belowThreshold++;
      }
    }
    if (decisions) reviewFollowup(decisions, outside, {threshold, margin, separations}, metrics.correctionFollowup);
    if (newWrong) metrics.albumSeeding.albumsWithNewWrong++;
    if (newlyCorrect) {
      metrics.albumSeeding.albumsWithNewCorrect++;
      metrics.albumSeeding.largestGainInOneAlbum = Math.max(metrics.albumSeeding.largestGainInOneAlbum, newlyCorrect);
    }
  }
  metrics.decisionSpread = { known: spread.known.summary(), openSet: spread.openSet.summary() };
  metrics.insufficientOtherPhotos = metrics.openSet.evaluated;
  metrics.skipped = metrics.explicit - metrics.evaluated - metrics.openSet.evaluated;
  return metrics;
}

function evaluateGroup(rows, options) {
  const samples = reviewedSamples(rows);
  return evaluateSamples(samples, options, photoFamilies(samples));
}

async function main({ organization, holdout = 'photo', evidence = 'verified', compareThreshold, compareMargin, albumSeeds, afterCorrection = false } = {}) {
  try {
    if (afterCorrection && (holdout !== 'album' || evidence !== 'verified')) {
      throw Error('Use --after-correction with --holdout=album and verified review evidence');
    }
    if (albumSeeds !== undefined) {
      albumSeeds = Number(albumSeeds);
      if (holdout !== 'album' || !Number.isInteger(albumSeeds) || albumSeeds < 1 || albumSeeds > 3) {
        throw Error('Use --album-seeds=1, 2 or 3 with --holdout=album');
      }
    }
    if (compareThreshold !== undefined) {
      compareThreshold = Number(compareThreshold);
      if (!Number.isFinite(compareThreshold) || compareThreshold < MIN_THRESHOLD || compareThreshold > MAX_THRESHOLD) {
        throw new Error('Comparison threshold is outside the supported recognition range');
      }
    }
    if (compareMargin !== undefined) {
      compareMargin = Number(compareMargin);
      if (!Number.isFinite(compareMargin) || matchMargin(compareMargin) !== compareMargin) {
        throw new Error('Comparison margin is outside the supported recognition range');
      }
    }
    if (!['verified','recorded'].includes(evidence)) throw new Error('Use --evidence=verified or --evidence=recorded');
    if (!['photo', 'album'].includes(holdout)) throw new Error('Use --holdout=photo or --holdout=album');
    if (organization !== undefined && (!/^[1-9]\d*$/.test(String(organization)) || !Number.isSafeInteger(Number(organization)))) {
      throw new Error('Use a positive integer with --organization');
    }
    const params = organization === undefined ? [] : [Number(organization)];
    const orgClause = params.length ? ' WHERE organization_id = ?' : '';
    const [rows] = await pool.query(`SELECT f.organization_id, f.face_id, f.event_id, f.person_id, f.photo_id, f.sample_kind,
      f.normalized_embedding, f.model_name, f.model_version, p.project_id, SHA2(NULLIF(p.url,''),256) AS asset_key,
      CASE WHEN p.source_attribution->>'$.sourceOrganizationId' = f.organization_id
        AND p.source_attribution->>'$.copiedAt' IS NOT NULL THEN COALESCE(p.source_attribution->>'$.localSourcePhotoId',
          CASE WHEN COALESCE(p.source_attribution->>'$.type','') <> 'external_import' THEN p.source_attribution->>'$.sourcePhotoId' END)
        END AS source_photo_id
      FROM face_identity_feedback f JOIN photos p ON p.id=f.photo_id AND p.organization_id=f.organization_id
      WHERE f.person_id IS NOT NULL AND f.sample_kind IN ('explicit','group')
      ${params.length ? 'AND f.organization_id = ?' : ''} ORDER BY f.id`, params);
    const [events] = await pool.query('SELECT action, COUNT(*) AS count FROM face_feedback_events' + orgClause + ' GROUP BY action', params);
    const [pairs] = await pool.query('SELECT organization_id, person_low_id, person_high_id FROM face_person_separations' + orgClause, params);
    const verified = evidence === 'verified' ? verifiedReferenceRows(rows, await referenceHistory(pool, params[0])) : null;
    const organizations = new Map();
    for (const sample of reviewedSamples(verified?.samples || rows)) {
      if (verified && (afterCorrection || albumSeeds)) sample.review_event_id = verified.reviewEventByFace.get(Number(sample.face_id));
      if (!organizations.has(sample.organization_id)) organizations.set(sample.organization_id, []);
      organizations.get(sample.organization_id).push(sample);
    }
    const report = [];
    const margin = matchMargin();
    for (const [orgId, samples] of organizations) {
      const { matchThreshold: threshold } = await getOrgFaceClusterConfig(orgId);
      const separations = new Set(pairs.filter(row => row.organization_id === orgId).map(row => pairKey(row.person_low_id, row.person_high_id)));
      const familyOf = photoFamilies(samples);
      const groups = new Map();
      for (const sample of samples) {
        const group = JSON.stringify([orgId, sample.model_name, sample.model_version ?? null, sample.vec?.length ?? null]);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(sample);
      }
      for (const [group, members] of groups) {
        report.push({ group, threshold, margin, ...evaluateSamples(members, { holdout, threshold, margin, separations, compareThreshold, compareMargin, albumSeeds, afterCorrection }, familyOf) });
      }
    }
    console.log(JSON.stringify({ holdout, evidence, verifiedSources:verified?.evidence, events, separationPairs: pairs.length, groups: report,
      note: 'Reviewed reference layer only. Open-set queries have no eligible reference for the correct person.' }, null, 2));
  } finally { await pool.end(); }
}

if (require.main === module) {
  const { values } = parseArgs({ options: { organization: { type: 'string' }, holdout: { type: 'string' }, evidence: { type: 'string' }, 'compare-threshold': {type:'string'}, 'compare-margin': {type:'string'}, 'album-seeds': {type:'string'}, 'after-correction': {type:'boolean'} } });
  main({...values, afterCorrection:values['after-correction'], albumSeeds:values['album-seeds'], compareThreshold:values['compare-threshold'], compareMargin:values['compare-margin']}).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { main, evaluateGroup };
