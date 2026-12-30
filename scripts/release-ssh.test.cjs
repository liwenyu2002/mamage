const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { brotliDecompressSync } = require('node:zlib');
const { releasePreflight, uploadReleaseStage, targetOptions } = require('./deploy-kubernetes.cjs');
const { createReleaseSSH } = require('./release-ssh.cjs');

const target = targetOptions({MAMAGE_DEPLOY_PROFILE:'custom', MAMAGE_DEPLOY_HOST:'build@offline-fixture',
  MAMAGE_NAMESPACE:'fixture', MAMAGE_COMPAT_BUILD:'0'});
const supported = 'controlmaster auto\ncontrolpersist 60\n';
const socketOf = args => args.find(arg => arg.startsWith('ControlPath='))?.slice('ControlPath='.length);

function fixture(t, execute, probe = () => supported) {
  const calls = [];
  const session = createReleaseSSH(target.host, (name, args, opts) => {
    const call = {name, args, opts, socket:socketOf(args)};
    calls.push(call);
    if (args.includes('-G')) return probe();
    return execute?.(call);
  });
  t.after(session.close);
  return {...session, calls};
}

function listen(t, socket) {
  const server = net.createServer();
  server.listen(socket);
  t.after(() => server.close());
}

test('one private master covers the actual release guards, JSON reads and binary uploads', t => {
  const {ssh, read, close, calls} = fixture(t, ({args, socket}) => {
    if (args.includes('-O')) return;
    if (!fs.existsSync(socket)) listen(t, socket);
    if (args.at(-1).includes('get deployment')) return 'no-node';
    if (args.at(-1).includes('kubectl')) return JSON.stringify({items:[], spec:{replicas:2, selector:{}}});
  });
  assert.deepEqual(releasePreflight(target, ssh, read), {api:{replicas:2, guards:2}, web:{replicas:2, guards:2}});
  const archive = Buffer.from([0, 255, 128, 1]);
  const web = {bytes:Buffer.from([0, 254]), hash:'a'.repeat(64)};
  const values = Buffer.from('{"fixture":true}');
  uploadReleaseStage(ssh, {stageId:'a'.repeat(40) + '-1700000000000-' + 'b'.repeat(16), archive, web, values,
    budget:{payload:1024, entries:3}});

  const [probe, ...commands] = calls;
  assert.ok(probe.args.includes('-G'));
  assert.equal(probe.args[probe.args.indexOf('-F') + 1], '/dev/null');
  assert.equal(commands.length, 12);
  const socket = commands[0].socket;
  const dir = path.dirname(socket);
  const stat = fs.lstatSync(dir);
  assert.equal(stat.mode & 0o777, 0o700);
  assert.equal(stat.uid, process.geteuid());
  assert.ok(Buffer.byteLength(socket) + 17 < 104); // OpenSSH binds a suffixed path first on macOS.
  for (const {name, args, socket:current} of commands) {
    assert.equal(name, 'ssh');
    assert.equal(args.at(-2), target.host);
    assert.equal(current, socket);
    assert.ok(args.includes('ControlMaster=auto'));
    assert.ok(args.includes('ControlPersist=60'));
    assert.ok(args.includes('-oBatchMode=yes'));
    assert.ok(args.includes('-oConnectTimeout=10'));
    assert.ok(args.includes('-oStrictHostKeyChecking=yes'));
  }
  for (const {opts} of commands.slice(0, 8)) {
    assert.deepEqual(opts, {encoding:'utf8', stdio:['ignore','pipe','inherit'], maxBuffer:32*1024**2, timeout:60000});
  }
  assert.deepEqual(commands[8].opts, {});
  assert.deepEqual(brotliDecompressSync(commands[9].opts.input), archive);
  assert.equal(commands[10].opts.input, web.bytes);
  assert.equal(commands[11].opts.input, values);
  for (const {opts} of commands.slice(9)) assert.deepEqual(opts.stdio, ['pipe','inherit','inherit']);

  close();
  close();
  assert.equal(calls.length, 14);
  const last = calls.at(-1);
  assert.equal(last.socket, socket);
  assert.deepEqual(last.args.slice(-3), ['-O','exit',target.host]);
  assert.equal(last.opts.stdio, 'ignore');
  assert.ok(last.opts.timeout > 0 && last.opts.timeout <= 5000);
  assert.ok(!fs.existsSync(dir));
  assert.throws(() => read('unexpected'), /closed/);
  assert.throws(() => ssh('unexpected'), /closed/);
  assert.equal(calls.length, 14);
});

test('sessions for one alias stay isolated even with a long macOS temporary directory', t => {
  const original = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp/' + 'long'.repeat(40);
  t.after(() => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
  });
  const a = fixture(t);
  const b = fixture(t);
  a.read('one');
  b.read('two');
  const first = a.calls.at(-1).socket;
  const second = b.calls.at(-1).socket;
  assert.notEqual(path.dirname(first), path.dirname(second));
  assert.ok(Buffer.byteLength(first) + 17 < 104);
  listen(t, first);
  listen(t, second);
  a.close();
  assert.ok(fs.lstatSync(second).isSocket());
  b.close();
  assert.ok(!fs.existsSync(path.dirname(second)));
});

test('unsupported clients use direct calls without consulting an existing master or creating a directory', t => {
  const mkdir = t.mock.method(fs, 'mkdtempSync');
  for (const probe of [() => { throw Error('unknown option'); }, () => 'controlmaster auto\n']) {
    const {ssh, read, close, calls} = fixture(t, ({args}) => args.at(-1), probe);
    const input = Buffer.alloc(0);
    assert.equal(ssh('upload', input), 'upload');
    assert.equal(read('read'), 'read');
    close();
    assert.equal(calls.length, 3);
    assert.equal(calls[1].opts.input, input);
    for (const {args} of calls.slice(1)) {
      assert.deepEqual(args.slice(0,-1), ['-oBatchMode=yes','-oConnectTimeout=10','-oStrictHostKeyChecking=yes','-Snone',target.host]);
    }
  }
  assert.equal(mkdir.mock.callCount(), 0);
});

test('denied or unusable temporary storage disables multiplexing without leaking the directory', t => {
  let dir;
  const mkdir = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', prefix => {
    if (dir) throw Object.assign(Error('denied'), {code:'EACCES'});
    dir = mkdir(prefix);
    t.after(() => { if (fs.existsSync(dir)) fs.rmdirSync(dir); });
    fs.chmodSync(dir, 0);
    return dir;
  });
  for (const command of ['unusable','denied']) {
    const {read, close, calls} = fixture(t, () => 'ok');
    assert.equal(read(command), 'ok');
    close();
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes('-Snone'));
    assert.ok(!fs.existsSync(dir));
  }
});

test('a failed write is never replayed and an expired or unresponsive master cannot mask it', t => {
  const failure = Error('upload interrupted');
  const {ssh, close, calls} = fixture(t, ({args, socket}) => {
    if (args.includes('-O')) throw Error('master unavailable');
    listen(t, socket);
    throw failure;
  });
  assert.throws(() => {
    try { ssh('write once', Buffer.from('fixture')); } finally { close(); }
  }, error => error === failure);
  assert.equal(calls.filter(call => call.args.includes('write once')).length, 1);
  assert.ok(!fs.existsSync(path.dirname(calls[1].socket)));
});

test('a rejected host key stops the first read without retrying or closing an unrelated master', t => {
  const failure = Error('Host key verification failed');
  const {read, close, calls} = fixture(t, () => { throw failure; });
  assert.throws(() => read('inspect'), error => error === failure);
  close();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.at(-1), 'inspect');
  assert.ok(!fs.existsSync(path.dirname(calls[1].socket)));
});

test('reject invalid destinations and avoid any work for unused sessions', t => {
  for (const host of ['', '-V', '-oProxyCommand', 'build@-V', 'a@b@c', 'a;exit', 'bad\nhost', undefined]) {
    assert.throws(() => createReleaseSSH(host, assert.fail), /Invalid deployment target/);
  }
  const {close, calls} = fixture(t);
  close();
  close();
  assert.deepEqual(calls, []);
});

test('a substituted socket or exposed directory cannot redirect a command or master shutdown', t => {
  const other = fixture(t);
  other.ssh('start');
  const existing = other.calls.at(-1).socket;
  listen(t, existing);
  for (const change of ['symlink','permissions']) {
    const {ssh, read, close, calls} = fixture(t);
    ssh('start');
    const socket = calls.at(-1).socket;
    const dir = path.dirname(socket);
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    if (change === 'symlink') fs.symlinkSync(existing, socket);
    else fs.chmodSync(dir, 0o755);
    assert.throws(() => read('blocked'), /Unsafe/);
    close();
    assert.equal(calls.length, 2);
    assert.ok(fs.lstatSync(existing).isSocket());
  }
});

test('school hop is local to the checkout, opt-in and can be overridden without editing SSH configuration', () => {
  const { schoolJump } = require('./release-ssh.cjs');
  const config = (file,args,opts) => {
    assert.equal(file,'git');
    assert.deepEqual(args,['config','--local','--get','mamage.schoolJump']);
    assert.equal(opts.encoding,'utf8');
    return 'operator@mini.example\n';
  };
  assert.equal(schoolJump(config,{}),'operator@mini.example');
  assert.equal(schoolJump(assert.fail,{MAMAGE_SCHOOL_JUMP:'mini'}),'mini');
  assert.equal(schoolJump(assert.fail,{MAMAGE_SCHOOL_JUMP:'direct'}),'');
  assert.equal(schoolJump(()=>{throw Object.assign(Error(),{status:1});},{}),'');
  assert.throws(()=>schoolJump(()=>{throw Object.assign(Error('config unavailable'),{status:128});},{}),/config unavailable/);
});

test('one verified jump is retained for reads, staging and deployment even without a control socket', () => {
  for (const support of [supported,'']) {
    const calls = [];
    const session = createReleaseSSH(target.host,(file,args,opts)=>{
      if (args.includes('-G')) return support;
      calls.push({file,args,opts});
    },'operator@mini.example');
    try {
      session.read('inspect');
      session.ssh('send',Buffer.from('fixture'));
      session.ssh('switch');
    } finally {session.close();}
    assert.equal(calls.length,3);
    for (const {file,args} of calls) {
      assert.equal(file,'ssh');
      assert.equal(args.at(-2),target.host);
      const proxy = args.find(arg=>arg.startsWith('-oProxyCommand='));
      assert.match(proxy,/^\-oProxyCommand=ssh .* -W %h:%p operator@mini\.example$/);
      for (const option of ['-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oForwardAgent=no']) {
        assert.ok(proxy.includes(option) && args.includes(option));
      }
      assert.ok(args.includes('-oConnectTimeout=175'));
      assert.ok(proxy.includes('-oConnectTimeout=145'));
    }
    assert.ok(calls[0].opts.timeout >= 235000);
    assert.deepEqual(calls[1].opts.input,Buffer.from('fixture'));
  }
});

test('only an opted-in repository with one canonical HTTPS push URL can use the GitHub relay', () => {
  const {githubViaSchoolJump} = require('./release-ssh.cjs');
  const enabled = (flag,remote) => githubViaSchoolJump((file,args)=>{
    assert.equal(file,'git');
    if (args[0] === 'config') {
      assert.deepEqual(args,['config','--local','--bool','--get','mamage.githubViaSchoolJump']);
      if (flag == null) throw Object.assign(Error('absent'),{status:1});
      return flag+'\n';
    }
    assert.deepEqual(args,['remote','get-url','--push','--all','origin']);
    return remote+'\n';
  });
  const url = 'https://github.com/liwenyu2002/mamage';
  assert.equal(enabled(true,url+'.git'),true);
  for (const flag of [false,null]) assert.equal(enabled(flag,url),false);
  for (const other of ['git@github.com:liwenyu2002/mamage',url+'-other',url+'\n'+url]) assert.equal(enabled(true,other),false);
});

test('GitHub relay reuses only the private jump, forwards no agent and closes the Unix listener before CI', t => {
  const jump = 'example@mini';
  const calls = [], writes = [];
  let dir, proxy, master;
  const transport = createReleaseSSH(target.host,(file,args) => {
    if (args.includes('-G')) return supported;
    if (file === 'git') {
      writes.push(args);
      throw Error('ambiguous git response');
    }
    if (args.includes('-D')) {
      master = args[args.indexOf('-S')+1];
      proxy = args[args.indexOf('-D')+1];
      dir = path.dirname(master);
      assert.ok(args.includes('-oForwardAgent=no') && args.includes('-oStrictHostKeyChecking=yes'));
      assert.equal(args.at(-1),jump);
      assert.equal(path.dirname(proxy),dir);
      assert.equal(fs.statSync(dir).mode & 0o777,0o700);
      listen(t,master);
      listen(t,proxy);
    } else if (args.includes('-O')) {
      calls.push('close '+args.at(-1));
    } else {
      const socket = socketOf(args);
      if (!fs.existsSync(socket)) listen(t,socket);
      assert.ok(args.some(a=>a.includes('-S'+master+' ')));
      calls.push(args.at(-1));
    }
  },jump,{github:true});
  t.after(transport.close);
  transport.read('check');
  const sha = 'b'.repeat(40);
  assert.throws(()=>transport.github.push(sha),/ambiguous git response/);
  transport.github.finish();
  assert.equal(writes.length,1);
  assert.ok(writes[0].includes('http.https://github.com/.proxy=socks5h://localhost'+proxy));
  assert.ok(writes[0].includes('http.https://github.com/.version=HTTP/1.1'));
  assert.deepEqual(writes[0].slice(-3),['push','origin',sha+':refs/heads/main']);
  assert.ok(!fs.existsSync(proxy));
  assert.ok(fs.existsSync(master));
  assert.throws(()=>transport.github.push(sha));
  assert.equal(writes.length,1);
  transport.read('verify');
  transport.close();
  assert.deepEqual(calls,['check','verify','close '+target.host,'close '+jump]);
  assert.ok(!fs.existsSync(dir));
});

test('a requested private GitHub relay cannot silently fall back to a public listener or another host', t => {
  assert.throws(()=>createReleaseSSH(target.host,assert.fail,'',{github:true}),/jump/);
  const transport = createReleaseSSH(target.host,(file,args)=>{
    if (args.includes('-G')) return '';
    assert.fail('transport must stop before the first command');
  },'mini',{github:true});
  t.after(transport.close);
  assert.throws(()=>transport.read('check'),/private/);
});

test('jump must be one host, never options, shell input or a host chain',()=>{
  for (const bad of ['-F','user@-host','a,other','user@mini host','a:b','a%h','host\n','a@b@c','mini;date','$(date)']) {
    assert.throws(()=>createReleaseSSH(target.host,assert.fail,bad),/Invalid school jump/);
  }
});
