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

function githubViaSchoolJump(run) {
  const opts = {encoding:'utf8',stdio:['ignore','pipe','inherit']};
  try {
    if (run('git',['config','--local','--bool','--get','mamage.githubViaSchoolJump'],opts).trim() !== 'true') return false;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
  return /^https:\/\/github\.com\/liwenyu2002\/mamage(?:\.git)?$/.test(
    run('git',['remote','get-url','--push','--all','origin'],opts).trimEnd());
}

function createReleaseSSH(host, run, jump = '', {github = false} = {}) {
  if (typeof host !== 'string' || !destination.test(host)) {
    throw Error('Invalid deployment target');
  }
  if (typeof jump !== 'string' || (jump && !destination.test(jump))) throw Error('Invalid school jump');
  if (github && !jump) throw Error('GitHub relay requires a configured school jump');
  // Only a TCP stream passes through the jump host. The two independent SSH
  // connections must both match known host keys, including on reconnect.
  const secure = ['-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oForwardAgent=no'];
  const keepAlive = ['-oServerAliveInterval=20','-oServerAliveCountMax=4'];
  const jumpOptions = [...secure,'-oConnectTimeout=145'];
  const session = jump ? ['-o','ControlMaster=auto','-o','ControlPersist=1200'] : multiplex;
  let control, bridge, listener;
  let closed = false;

  // A private Unix socket avoids a TCP listener, global proxy settings and
  // forwarding Git credentials to the jump host. Git still terminates HTTPS.
  function startBridge() {
    if (!control) throw Error('GitHub relay needs a private SSH control directory');
    bridge = {...control, socket:control.dir+'/j'};
    listener = {...control, socket:control.dir+'/git'};
    if (checkedSocket(bridge) || checkedSocket(listener)) throw Error('Unexpected SSH relay socket');
    run('ssh',['-fMN','-S',bridge.socket,...jumpOptions,...keepAlive,'-oControlPersist=180',
      '-oExitOnForwardFailure=yes','-oStreamLocalBindUnlink=no','-D',listener.socket,jump],
    {stdio:['ignore','ignore','inherit'],timeout:175000});
    if (!checkedSocket(bridge) || !checkedSocket(listener)) throw Error('Private GitHub relay unavailable');
  }
  const githubTransport = github && {
    push(sha) {
      if (closed || !listener || !checkedSocket(listener) || !/^[a-f0-9]{40}$/.test(sha))
        throw Error('Invalid GitHub relay or revision');
      run('git',['-c','http.https://github.com/.proxy=socks5h://localhost'+listener.socket,
        '-c','http.https://github.com/.version=HTTP/1.1','push','origin',sha+':refs/heads/main'],
      {timeout:240000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_HTTP_LOW_SPEED_LIMIT:'1',GIT_HTTP_LOW_SPEED_TIME:'65'}});
    },
    finish() {
      if (listener && checkedSocket(listener)) fs.unlinkSync(listener.socket);
      listener = undefined;
    },
  };

  function execute(command, opts) {
    if (closed) throw Error('Release SSH session closed');
    if (control === undefined) {
      control = prepareControl(run);
      if (github) startBridge();
    }
    const relay = bridge && checkedSocket(bridge) ? bridge.socket : 'none';
    const route = jump ? [...secure,'-oConnectTimeout=175',...keepAlive,
      '-oProxyCommand=ssh '+jumpOptions.join(' ')+' -S'+relay+' -W %h:%p '+jump] : options;
    // -S none also prevents an inherited ControlPath from selecting a user's master.
    if (!control) return run('ssh', [...route, '-Snone', host, command], opts);
    checkedSocket(control);
    return run('ssh', [...route, ...session, '-o', 'ControlPath=' + control.socket, host, command], opts);
  }

  const ssh = (command, input) => execute(command,
    input === undefined ? {} : {input, stdio:['pipe','inherit','inherit']});
  const read = command => execute(command,
    {encoding:'utf8', stdio:['ignore','pipe','inherit'], maxBuffer:32*1024**2, timeout:jump ? 235000 : 60000});

  function stopMaster(master, destination) {
    if (!master) return;
    try {
      const socket = checkedSocket(master);
      if (socket) {
        try {
          run('ssh', ['-F', '/dev/null', ...options, '-o', 'ControlPath=' + master.socket, '-O', 'exit', destination],
            {stdio:'ignore', timeout:3000});
        } catch { /* The master may have expired between the check and exit. */ }
        const stale = checkedSocket(master);
        if (stale && stale.dev === socket.dev && stale.ino === socket.ino) fs.rmSync(master.socket, {force:true});
      }
    } catch { /* Never follow a replacement or hide a deployment error during cleanup. */ }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (!control) return;
    if (github) try { githubTransport.finish(); } catch { /* Do not touch a replacement. */ }
    stopMaster(control,host);
    stopMaster(bridge,jump);
    try { checkedSocket(control); fs.rmdirSync(control.dir); } catch { /* Leave unexpected files alone. */ }
  }

  return {ssh, read, close, github:githubTransport};
}

module.exports = { createReleaseSSH, schoolJump, githubViaSchoolJump };
