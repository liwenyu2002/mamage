const { GiB, bytes, storageBudget, assertStorageBudget, importReservations } = require('./release-capacity.cjs');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { createGunzip } = require('node:zlib');

async function uploadBudget(source, web, values) {
  const count = (flag, input) => execFileSync('tar', [flag, '-'], {
    input, encoding:'utf8', maxBuffer:16 * 1024 ** 2,
  }).split('\n').length;
  let expanded = 0;
  for await (const chunk of Readable.from([web]).pipe(createGunzip())) expanded += chunk.length;
  // Tar stream sizes cover file payloads. Reserve extra blocks per listed
  // entry for allocation rounding and filesystem metadata.
  return {
    payload:source.length + web.length + expanded + (values?.length ?? 0),
    entries:count('-tf',source) + count('-tzf',web) + 2,
  };
}

// Floors estimate unpacked image and build working space. The compatible path
// retains a full base while fetching and compiling the native dependency stack.
const profiles = {
  refresh: {apiFloor:3 * GiB, work:GiB},
  cold: {apiFloor:4 * GiB, work:5 * GiB},
  compatible: {apiFloor:5 * GiB, work:12 * GiB},
};

function planBuildBudget(run, { dockerRoot, storage, archive, sources, apiBase, webBase,
  compatibility, snapshotBytes, attempts = [] }) {
  // The active archive already contains build-attempt.json when the budget is measured.
  const prior = attempts.filter(attempt => attempt.archive !== archive);
  const mode = apiBase ? 'refresh' : compatibility ? 'compatible' : 'cold';
  const {apiFloor, work} = profiles[mode];
  const baseSize = ref => ref ? bytes(run('docker','image','inspect','--format','{{.Size}}',ref).trim(), 'build base size') : 0;
  const sourceSize = directory => bytes(run('du','-sb','--',directory).trim().split(/\s+/)[0], 'staged source size');
  // The caller pins each explicit base to its Docker config ID. Legacy measurements
  // without a base identity can only inform builds without an explicit base.
  const apiBaseId = apiBase || null, webBaseId = webBase || null;
  const previousSize = kind => prior.reduce((largest, attempt) => {
    const matches = kind === 'web'
      ? (attempt.webBaseId ?? null) === webBaseId
      : (attempt.apiBaseId ?? null) === apiBaseId && (!attempt.mode || attempt.mode === mode);
    return matches ? Math.max(largest, attempt.outputs?.[kind]?.size ?? 0) : largest;
  }, 0);
  const api = Math.max(Math.max(apiFloor, baseSize(apiBase)) + 2 * sourceSize(sources.api), previousSize('api'));
  const web = Math.max(Math.max(GiB / 2, baseSize(webBase)) + 2 * sourceSize(sources.web), previousSize('web'));
  const intermediate = mode === 'compatible' ? Math.max(apiFloor, previousSize('api-base')) : 0;
  // Retained attempts are already reflected in df. Reserve a fresh complete build
  // with no credit for deduplication, BuildKit cache hits or speculative cleanup.
  const reservations = [
    {directory:dockerRoot, amount:api + web + work + intermediate, label:'Docker ' + mode + ' build'},
    ...importReservations(storage, archive, api + web, snapshotBytes),
  ];
  return { mode, apiBaseId, webBaseId, retry:prior.length > 0, priorAttempts:prior.map(attempt => attempt.archive),
    api, web, intermediate, work, snapshotBytes, devices:storageBudget(run, reservations) };
}

function assertBuildBudget(budget) {
  assertStorageBudget(budget.devices);
}

module.exports = { planBuildBudget, assertBuildBudget, uploadBudget };
