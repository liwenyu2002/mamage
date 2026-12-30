// Maintenance uses the same host lock and retention implementation as a successful release.
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const {targetOptions} = require('./deploy-kubernetes.cjs');
const commands = {
  plan:'release-retention.cjs',
  'plan-failed':'release-retention.cjs --plan-failed',
  apply:'release-retention.cjs --apply',
  restore:'release-retention.cjs --restore',
};
const action = process.argv[2];
if (!Object.hasOwn(commands,action)) throw Error('Use plan, plan-failed, apply or restore');
const {host,namespace,release} = targetOptions();
if (host!=='ubuntu@10.1.131.37'||namespace!=='mamage'||release!=='school') throw Error('School target required');
const scripts = ['deploy-kubernetes','check-publish','release-retention','release-capacity','release-attempts','verify-release-backup'].map(file=>'scripts/'+file+'.cjs');
const input = execFileSync('tar',['-cf','-',...scripts,'apps/server/scripts/video-publications-schema.cjs'],
  {cwd:path.resolve(__dirname,'..'),env:{...process.env,COPYFILE_DISABLE:'1'}});
const {createReleaseSSH,schoolJump} = require('./release-ssh.cjs');
const run = (file,args,opts) => execFileSync(file,args,{cwd:path.resolve(__dirname,'..'),stdio:'inherit',...opts});
const transport = createReleaseSSH(host,run,schoolJump(run));
try {
  transport.ssh(`set -eu
umask 077
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
cd "$dir"
tar --warning=no-unknown-keyword -xf -
~/.local/bin/node scripts/${commands[action]}`,input);
} finally { transport.close(); }
