const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { quote, targetOptions } = require('./deploy-kubernetes.cjs');
const { merge, assertReleaseMigrations } = require('./deploy-kubernetes-remote.cjs');
test('deployment uses the school cluster, validates targets and only accepts immutable native bases', () => {
  assert.equal(targetOptions({}).host, 'ubuntu@10.1.131.37');
  for (const env of [{ MAMAGE_DEPLOY_HOST: 'host;exit' }, { MAMAGE_NAMESPACE: '../db' }, { MAMAGE_COMPAT_BASE_IMAGE: 'api:latest' }]) {
    assert.throws(() => targetOptions(env));
  }
  assert.equal(targetOptions({ MAMAGE_COMPAT_BASE_IMAGE: 'sha256:' + 'a'.repeat(64) }).base, 'sha256:' + 'a'.repeat(64));
});
test('shell quoting preserves literal arguments without expansion and release values merge without mutation', () => {
  const value = "a'$(echo untrusted); b";
  assert.equal(execFileSync('sh', ['-c', `printf %s ${quote(value)}`], { encoding: 'utf8' }), value);
  const before = { images: { api: { digest: 'old' }, web: { digest: 'keep' } }, config: { MODEL: 'keep' } };
  const next = merge(before, { images: { api: { digest: 'new' } }, backup: { enabled: true } });
  assert.equal(next.images.web.digest, 'keep'); assert.equal(before.images.api.digest, 'old');
  assert.equal(next.config.MODEL, 'keep'); assert.equal(next.backup.enabled, true);
});
test('release captures effective Helm defaults, not just explicitly overridden values', () => {
  const source = fs.readFileSync(require.resolve('./deploy-kubernetes-remote.cjs'), 'utf8');
  assert.match(source, /helm\('get', 'values', options.release, '-n', options.namespace, '--all', '-o', 'json'\)/);
});

test('preflight checks the candidate migration list against the live database ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-release-schema-'));
  try {
    const write = name => fs.writeFileSync(path.join(dir, name), '');
    assert.throws(() => assertReleaseMigrations([], dir), /No migration files/);
    write('old.sql');
    write('.hidden.sql');
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql'], dir));
    write('new.SQL');
    assert.throws(() => assertReleaseMigrations(['old.sql'], dir), /new\.SQL/);
    assert.doesNotThrow(() => assertReleaseMigrations(['old.sql', 'new.SQL', 'later.sql'], dir));
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

test('publish requires a successful main push for the exact revision and both mirror tips', () => {
  const { verifiedRun, checkTips } = require('./deploy-kubernetes.cjs');
  const sha = 'a'.repeat(40);
  const run = { databaseId:123, headSha:sha, headBranch:'main', event:'push', status:'completed', conclusion:'success' };
  assert.equal(verifiedRun([run],sha),123);
  for (const mismatch of [{status:'in_progress'}, {event:'pull_request'}, {headBranch:'dev'}, {headSha:'b'.repeat(40)}]) {
    assert.equal(verifiedRun([{...run,...mismatch}],sha),null);
  }
  assert.throws(()=>verifiedRun([{...run,conclusion:'failure'},run],sha), /failed/);
  assert.throws(()=>checkTips(sha,[sha,'b'.repeat(40)]),/mirror/);
  assert.throws(()=>checkTips(sha,[sha]),/mirror/);
  assert.doesNotThrow(()=>checkTips(sha,[sha,sha]));
});

test('release images only serve candidate sources and verify every static file before import', () => {
  const web = fs.readFileSync(path.resolve(__dirname,'../deploy/docker/Dockerfile.web.release'),'utf8');
  const api = fs.readFileSync(path.resolve(__dirname,'../deploy/docker/Dockerfile.api.refresh'),'utf8');
  const script = fs.readFileSync(require.resolve('./deploy-kubernetes-remote.cjs'),'utf8');
  assert.match(web, /RUN rm -rf \/usr\/share\/nginx\/html\b[^]*USER 101[^]*COPY release-web\//);
  assert.match(api, /find \/app -mindepth 1 -maxdepth 1 ! -name node_modules [^]*COPY --chown=node:node apps\/server\//);
  assert.match(script, /assert\.equal\(imageFiles, artifactFiles[^]*'ctr', 'images'/);
});
