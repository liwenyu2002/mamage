const fs = require('node:fs');

const options = ['-oBatchMode=yes', '-oConnectTimeout=10', '-oStrictHostKeyChecking=yes'];
const multiplex = ['-o', 'ControlMaster=auto', '-o', 'ControlPersist=60'];
const destination = /^(?:[\w.][\w.-]*@)?[\w.][\w.-]*$/;

// Keep workstation-specific hosts out of the repository and remote release data.
function schoolJump(run, env = process.env) {
  let jump = env.MAMAGE_SCHOOL_JUMP;
  if (jump === undefined) {
    try {
      jump = run('git',['config','--local','--get','mamage.schoolJump'],
        {encoding:'utf8',stdio:['ignore','pipe','inherit']}).replace(/\r?\n$/, '');
    } catch (error) {
      if (error.status !== 1) throw error;
      return '';
    }
  }
  return jump === 'direct' ? '' : jump;
}

function privateDirectory(stat) {
  return stat.isDirectory() && stat.uid === process.geteuid() && (stat.mode & 0o777) === 0o700;
}

function prepareControl(run) {
  if (process.platform === 'win32') return null;
  let dir;
  try {
    // Probe the client once, without loading host configuration or opening a connection.
    const config = run('ssh', ['-G', '-F', '/dev/null', ...options, ...multiplex, 'localhost'],
      {encoding:'utf8', stdio:['ignore','pipe','ignore'], timeout:3000});
    if (!/^controlmaster auto$/m.test(config) || !/^controlpersist 60$/m.test(config)) return null;
    // macOS TMPDIR can exceed sun_path even before OpenSSH adds its temporary suffix.
    dir = fs.mkdtempSync('/tmp/mamage-ssh-');
    const identity = fs.lstatSync(dir);
    if (privateDirectory(identity)) return {dir, socket:dir + '/s', identity};
  } catch { /* No multiplexing support or no private temporary storage. */ }
  if (dir) {
    try { fs.rmdirSync(dir); } catch { /* Never remove unexpected contents. */ }
  }
  return null;
}

function checkedSocket({dir, socket, identity}) {
  const current = fs.lstatSync(dir);
  if (!privateDirectory(current) || current.dev !== identity.dev || current.ino !== identity.ino) {
    throw Error('Unsafe SSH control directory');
  }
  const file = fs.lstatSync(socket, {throwIfNoEntry:false});
  if (file && (!file.isSocket() || file.uid !== current.uid || file.nlink !== 1)) {
    throw Error('Unsafe SSH control socket');
  }
  return file;
}

function createReleaseSSH(host, run, jump = '') {
  if (typeof host !== 'string' || !destination.test(host)) {
    throw Error('Invalid deployment target');
  }
  if (typeof jump !== 'string' || (jump && !destination.test(jump))) throw Error('Invalid school jump');
  // Only a TCP stream passes through the jump host. The two independent SSH
  // connections must both match known host keys, including on reconnect.
  const secure = ['-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oForwardAgent=no'];
  const route = jump ? [...secure,'-oConnectTimeout=70','-oServerAliveInterval=20','-oServerAliveCountMax=4',
    '-oProxyCommand=ssh '+secure.join(' ')+' -Snone -oConnectTimeout=38 -W %h:%p '+jump] : options;
  const session = jump ? ['-o','ControlMaster=auto','-o','ControlPersist=1200'] : multiplex;
  let control;
  let closed = false;

  function execute(command, opts) {
    if (closed) throw Error('Release SSH session closed');
    if (control === undefined) control = prepareControl(run);
    // -S none also prevents an inherited ControlPath from selecting a user's master.
    if (!control) return run('ssh', [...route, '-Snone', host, command], opts);
    checkedSocket(control);
    return run('ssh', [...route, ...session, '-o', 'ControlPath=' + control.socket, host, command], opts);
  }

  const ssh = (command, input) => execute(command,
    input === undefined ? {} : {input, stdio:['pipe','inherit','inherit']});
  const read = command => execute(command,
    {encoding:'utf8', stdio:['ignore','pipe','inherit'], maxBuffer:32*1024**2, timeout:jump ? 150000 : 60000});

  function close() {
    if (closed) return;
    closed = true;
    if (!control) return;
    try {
      const socket = checkedSocket(control);
      if (socket) {
        try {
          run('ssh', ['-F', '/dev/null', ...options, '-o', 'ControlPath=' + control.socket, '-O', 'exit', host],
            {stdio:'ignore', timeout:3000});
        } catch { /* The master may have expired between the check and exit. */ }
        const stale = checkedSocket(control);
        if (stale && stale.dev === socket.dev && stale.ino === socket.ino) fs.rmSync(control.socket, {force:true});
      }
      fs.rmdirSync(control.dir);
    } catch { /* Never follow a replacement or hide a deployment error during cleanup. */ }
  }

  return {ssh, read, close};
}

module.exports = { createReleaseSSH, schoolJump };
