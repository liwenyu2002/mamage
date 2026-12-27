const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { checkRecordedRecipes } = require('../deploy/docker/check-api-base.cjs');

const configId = /^sha256:[a-f0-9]{64}$/;
const imageReference = /^(?:[a-zA-Z0-9._/:@-]+@)?sha256:[a-f0-9]{64}$/;

function probeBase() {
  const fs = require('node:fs');
  const {createHash} = require('node:crypto');
  const recipes = {};
  for (const name of ['Dockerfile.api', 'Dockerfile.api.compat']) {
    try {
      recipes[name] = createHash('sha256').update(fs.readFileSync('/opt/mamage-build/' + name)).digest('hex');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  console.log(JSON.stringify({
    compatible: process.env.IMAGE_SIMILARITY_CPU_BACKEND === 'generic',
    recipes,
    lockSHA256: createHash('sha256').update(fs.readFileSync('/app/package-lock.json')).digest('hex'),
  }));
}

function verifySchoolApiBase({reference, receipt, readCandidate, run}) {
  assert.match(reference || '', imageReference, 'School API base must be digest-pinned');
  const format = ['{{json .Id}}', '{{json .Os}}', '{{json .Architecture}}',
    '{{json (index .Config.Labels "org.opencontainers.image.revision")}}'].join('\n');
  const [id, os, architecture, revision] = run('docker', 'image', 'inspect', '--format', format, reference)
    .trim().split('\n').map(line => JSON.parse(line));
  assert.match(id, configId, 'Invalid Docker config ID for School API base');
  if (configId.test(reference)) assert.equal(id, reference, 'School API base config ID mismatch');
  assert.ok(os === 'linux' && architecture === 'amd64', 'School API base must be linux/amd64');
  if (receipt) {
    // Existing api-base.identity format. The operator supplies it through a trusted channel.
    const [expectedId, platform, expectedRevision, ...extra] = fs.readFileSync(receipt, 'utf8').trim().split(/\s+/);
    assert.ok(!extra.length && configId.test(expectedId) && platform === 'linux/amd64' &&
      /^[a-f0-9]{40}$/.test(expectedRevision), 'Invalid API base identity receipt');
    assert.ok(id === expectedId && revision === expectedRevision, 'API base identity receipt does not match the selected image');
  }
  const data = JSON.parse(run('docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
    '--user', '1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--entrypoint', 'node', id,
    '-e', '(' + probeBase.toString() + ')()'));
  assert.equal(data.compatible, true, 'School API base lacks the compatible runtime profile');
  checkRecordedRecipes(name => readCandidate('deploy/docker/' + name), data.recipes);
  const lockSHA256 = createHash('sha256').update(readCandidate('apps/server/package-lock.json')).digest('hex');
  assert.ok(data.lockSHA256 === lockSHA256,
    'School API base lockfile differs from the candidate; preload a verified base built from the candidate lockfile');
  return id;
}

module.exports = { verifySchoolApiBase };
