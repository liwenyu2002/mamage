const fs = require('node:fs');
const path = require('node:path');

const probe = {
  name: 'mamage-ci-offline-overlay-probe',
  version: '1.0.0',
  resolved: 'https://registry.invalid/mamage-ci-offline-overlay-probe-1.0.0.tgz',
};

function addUncachedDependency(manifest, lock) {
  const key = 'node_modules/' + probe.name;
  if (Object.hasOwn(manifest.dependencies, probe.name) || Object.hasOwn(lock.packages, key)) {
    throw Error('Offline refresh fixture dependency already exists');
  }
  manifest.dependencies[probe.name] = probe.version;
  lock.packages[''].dependencies[probe.name] = probe.version;
  lock.packages[key] = {version:probe.version, resolved:probe.resolved};
}

function stageUncachedRefresh(destination, source = path.resolve(__dirname, '../..')) {
  const files = [
    'apps/server/package.json',
    'apps/server/package-lock.json',
    'apps/server/scripts/verify_container_runtime.js',
    'deploy/docker/Dockerfile.api',
    'deploy/docker/Dockerfile.api.compat',
    'deploy/docker/Dockerfile.api.refresh',
    'deploy/docker/check-api-base.cjs',
  ];
  for (const file of files) {
    const target = path.join(destination, file);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.copyFileSync(path.join(source,file), target, fs.constants.COPYFILE_EXCL);
  }
  const manifest = path.join(destination,'apps/server/package.json');
  const lock = path.join(destination,'apps/server/package-lock.json');
  const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
  const manifestJson = read(manifest);
  const lockJson = read(lock);
  addUncachedDependency(manifestJson, lockJson);
  fs.writeFileSync(manifest, JSON.stringify(manifestJson));
  fs.writeFileSync(lock, JSON.stringify(lockJson));
}

if (require.main === module) stageUncachedRefresh(process.argv[2]);
module.exports = { probe, addUncachedDependency, stageUncachedRefresh };
