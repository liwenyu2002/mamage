function idsFromRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => row && typeof row === 'object' ? row.id : row)
    .filter(id => typeof id === 'string' ? Boolean(id.trim()) : Number.isFinite(id)).map(String);
}

function percentile(values, percent) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * percent) - 1)];
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function latencyStats(runs) {
  const values = runs.map(run => run.elapsedMs).filter(value => Number.isFinite(value) && value >= 0);
  return { measured: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95) };
}

function validateDataset(dataset) {
  if (dataset?.schemaVersion !== 1 || !Array.isArray(dataset.corpusPhotoIds) || !Array.isArray(dataset.queries)) {
    throw Error('Expected schemaVersion=1, corpusPhotoIds and queries');
  }
  const corpus = new Set(idsFromRows(dataset.corpusPhotoIds));
  if (!corpus.size || corpus.size !== dataset.corpusPhotoIds.length) throw Error('Corpus IDs must be unique and nonempty');
  const queryIds = new Set();
  for (const query of dataset.queries) {
    if (!query.id || queryIds.has(String(query.id))) throw Error('Query IDs must be unique and nonempty');
    queryIds.add(String(query.id));
    for (const [id, grade] of Object.entries(query.grades || {})) {
      if (!corpus.has(id) || !Number.isInteger(grade) || grade < 0 || grade > 3) throw Error('Grades must reference corpus IDs and use integers 0..3');
    }
    for (const key of ['allowedPhotoIds', 'excludedPhotoIds']) {
      const values = query[key];
      if (values === undefined) continue;
      const ids = idsFromRows(values);
      if (!Array.isArray(values) || ids.length !== values.length || ids.some(id => !corpus.has(id))) {
        throw Error(`${key} must contain corpus IDs`);
      }
    }
    if (query.judgmentsComplete === true && Object.keys(query.grades || {}).length !== corpus.size) {
      throw Error('Complete judgments must explicitly grade every corpus photo, including zero grades');
    }
  }
  return corpus;
}

function evaluatePhotoSearch(dataset, results) {
  const corpus = validateDataset(dataset);
  const queries = new Map(dataset.queries.map(query => [String(query.id), query]));
  const runs = (Array.isArray(results) ? results : []).filter(result => !result.type || result.type === 'case').map(result => {
    const query = queries.get(String(result.id));
    if (!query) throw Error(`Missing judgments for query ${result.id}`);
    const resultRows = result.list ?? result.photoIds;
    const rawIds = idsFromRows(resultRows);
    const ids = [...new Set(rawIds)];
    const outsideCorpus = ids.filter(id => !corpus.has(id));
    const grades = query.grades || {};
    const top10 = ids.slice(0, 10);
    const positiveIds = Object.keys(grades).filter(id => grades[id] > 0);
    const judgedTop10 = top10.filter(id => Object.hasOwn(grades, id));
    const responseOk = !result.error && (result.status === undefined || result.status === 200)
      && Array.isArray(resultRows) && rawIds.length === resultRows.length;
    const measurable = query.judgmentsComplete === true && !outsideCorpus.length && responseOk;
    const hasRelevant = positiveIds.length > 0;
    const hitsAt10 = top10.filter(id => grades[id] > 0).length;
    const hitsAt50 = ids.slice(0, 50).filter(id => grades[id] > 0).length;
    const dcg = values => values.reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
    const ideal = dcg(Object.values(grades).sort((a, b) => b - a).slice(0, 10));
    const allowed = query.allowedPhotoIds === undefined ? null : new Set(idsFromRows(query.allowedPhotoIds));
    const excluded = new Set(idsFromRows(query.excludedPhotoIds));
    const hardViolations = ids.filter(id => (allowed && !allowed.has(id)) || excluded.has(id));
    return {
      id: String(result.id), query: query.q, category: query.category || 'uncategorized', responseOk,
      returned: Array.isArray(resultRows) ? resultRows.length : 0, duplicateIds: rawIds.length - ids.length, outsideCorpus,
      judgmentsComplete: query.judgmentsComplete === true,
      judgedTop10: judgedTop10.length, returnedTop10: top10.length,
      precisionAt10: measurable && hasRelevant ? hitsAt10 / 10 : null,
      recallAt50: measurable && hasRelevant ? hitsAt50 / positiveIds.length : null,
      ndcgAt10: measurable && ideal > 0 ? dcg(top10.map(id => grades[id] || 0)) / ideal : null,
      correctEmpty: measurable && !hasRelevant ? ids.length === 0 : null,
      hardConstraintsMeasured: responseOk && (allowed !== null || query.excludedPhotoIds !== undefined),
      hardViolationIds: hardViolations,
      elapsedMs: typeof result.elapsedMs === 'number' ? result.elapsedMs : null,
      cached: result.search?.cached === true,
      relaxed: result.search?.relaxed === true,
    };
  });
  const byQuery = new Map();
  for (const run of runs) {
    if (!byQuery.has(run.id)) byQuery.set(run.id, []);
    byQuery.get(run.id).push(run);
  }
  const groups = [...byQuery.values()];
  const queryMeans = key => groups.map(group => mean(group.map(run => run[key]).filter(Number.isFinite))).filter(Number.isFinite);
  const precision = queryMeans('precisionAt10');
  const constraints = groups.filter(group => group.some(run => run.hardConstraintsMeasured));
  const empty = groups.filter(group => group.some(run => typeof run.correctEmpty === 'boolean'));
  return {
    schemaVersion: 1,
    note: 'Precision@10 uses a fixed denominator of 10. Each measured query has equal weight. A query fails its constraints if any measured run violates them. Ranking metrics require complete judgments.',
    summary: {
      runs: runs.length, responseErrors: runs.filter(run => !run.responseOk).length,
      aggregation: 'per-query', expectedQueries: queries.size, attemptedQueries: byQuery.size,
      missingQueryIds: [...queries.keys()].filter(id => !byQuery.has(id)),
      fullyJudgedQueries: groups.filter(group => group.some(run => run.responseOk && run.judgmentsComplete && !run.outsideCorpus.length)).length,
      measuredPrecisionQueries: precision.length,
      precisionAt10: mean(precision), recallAt50: mean(queryMeans('recallAt50')), ndcgAt10: mean(queryMeans('ndcgAt10')),
      hardConstraintQueries: constraints.length,
      hardConstraintViolationRate: mean(constraints.map(group => Number(group.some(run => run.hardConstraintsMeasured && run.hardViolationIds.length)))),
      emptyQueriesMeasured: empty.length,
      falsePositiveEmptyQueries: empty.filter(group => group.some(run => run.correctEmpty === false)).length,
      latency: { cold: latencyStats(runs.filter(run => !run.cached)), warm: latencyStats(runs.filter(run => run.cached)) },
    },
    runs,
  };
}

module.exports = { evaluatePhotoSearch };
