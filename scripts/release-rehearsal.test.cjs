const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const {createHash} = require('node:crypto');
const {brotliDecompressSync} = require('node:zlib');

// Run the real CLI orchestration, including the tar paths produced by ci.yml.
// Only external systems are stand-ins. No real git, gh, or ssh command is issued.
test('automatic release rehearses school offline, interrupted, new and current builds',async t=>{
  const root = path.resolve(__dirname,'..');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'release-ci-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const page = '<!doctype html><title>test</title><script defer src="/bundle.a1.js"></script><script src="/bundle.b2.js"></script>';
  fs.writeFileSync(path.join(temp,'index.html'),page);
  fs.writeFileSync(path.join(temp,'bundle.a1.js'),'first');
  fs.writeFileSync(path.join(temp,'bundle.b2.js'),'second');
  const execute = cp.execFileSync;
  const archive = execute('tar',['-C',temp,'-cf','-','.']);
  const web = execute('tar',['-C',temp,'-czf','-','.']);
  const hash = input=>createHash('sha256').update(input).digest('hex');
  const sha = '1'.repeat(40), old = '2'.repeat(40);
  const tips = {origin:old,gitee:old};
  const urls = {origin:'https://github.com/liwenyu2002/mamage', gitee:'https://z.gitee.cn/Levy/MaMage'};
  const calls = [];
  let offline = true, failCI = false, live;
  for (const key of Object.keys(process.env)) if (key.startsWith('MAMAGE_')) {
    const old = process.env[key];
    t.after(()=> {process.env[key] = old;});
    delete process.env[key];
  }
  t.mock.method(cp,'execFileSync',(file,args,options)=>{
    if (file === 'tar') return execute(file,args,options);
    if (file === 'git') {
      switch (args[0]) {
        case 'branch': return 'main';
        case 'config': return 'operator@mini.example\n';
        case 'rev-parse': return sha;
        case 'merge-base': return args[1];
        case 'status': case 'rev-list': return '';
        case 'remote': return urls[args.at(-1)];
        case 'worktree': return 'worktree '+root+'\0HEAD '+sha+'\0branch refs/heads/main\0\0';
        case 'archive': return archive;
        case 'ls-remote': return tips[args[1]]+'\trefs/heads/main';
        case 'push':
          assert.deepEqual(args,['push',args[1],sha+':refs/heads/main']);
          tips[args[1]]=sha;
          calls.push(args[1]);
          return '';
      }
    }
    if (file==='gh' && args[0]==='run') {
      if (args[1]==='list') return JSON.stringify([{databaseId:9,headSha:sha,headBranch:'main',event:'push',
        status:'completed',conclusion:failCI ? 'failure' : 'success'}]);
      if (args[1]==='view') return JSON.stringify({jobs:[{name:'verify',status:'completed',conclusion:'success',
        steps:[{name:'Require Verify suites and release container compatibility',status:'completed',conclusion:'success'}]}]});
      if (args[1]==='download') {
        calls.push('download');
        fs.writeFileSync(path.join(args.at(-1),'web.tar.gz'),web);
        fs.writeFileSync(path.join(args.at(-1),'web.sha256'),hash(web)+'  web.tar.gz\n');
        return '';
      }
    }
    if (file==='ssh') {
      if (args[0]==='-G') return '';
      assert.ok(args.some(a=>a.endsWith(' -W %h:%p operator@mini.example')));
      const command = args.at(-1);
      if (offline) throw Error('school unavailable');
      if (command.includes('test ! -e ~/.mamage-release-window')) return '';
      if (command.includes('auto-open')) calls.push('open');
      else if (command.includes('auto-close')) calls.push('close');
      else if (command.includes('get deployment')) { calls.push('preflight'); return 'no-node'; }
      else if (command.startsWith("sudo -n 'k3s' 'kubectl'")) return JSON.stringify({items:[],spec:{replicas:1,selector:{}}});
      else if (command.includes('for dir in')) return 'no-node\n/home/archive\n/home/stage';
      else if (command.startsWith('printf %s')) return '0';
      else if (command.includes('registerUploadStage')) calls.push('register');
      else if (command.includes('unpackSource')) {
        assert.ok(brotliDecompressSync(options.input).equals(archive));
        calls.push('source');
      } else if (command.includes('cat > web.tar.gz')) {
        assert.ok(web.equals(options.input));
        calls.push('web');
      } else if (command.includes('deploy-kubernetes-remote.cjs')) {
        live = JSON.parse(command.split("'").at(-2));
        assert.equal(live.webSHA256,hash(web));
        calls.push('rollout');
      } else if (!command.includes('test -x')) assert.fail('Unexpected SSH action');
      return '';
    }
    assert.fail('Unexpected '+file+' '+args[0]);
  });
  const {release} = require('./release.cjs');
  t.mock.method(require('./deploy-api-base.cjs'),'verifySchoolApiBase',({reference})=>reference);
  t.mock.method(require('./deploy-kubernetes-capacity.cjs'),'preflightBuildSpace',(_,input)=>
    ({apiBaseId:input.target.base,webBaseId:input.target.webBase}));
  t.mock.method(require('./release-current.cjs'),'currentRelease',(_,e)=>{
    assert.equal(e.sha,sha);
    assert.equal(e.indexSHA256,hash(page));
    assert.deepEqual(e.webEntries,{'bundle.a1.js':hash('first'),'bundle.b2.js':hash('second')});
    assert.equal(e.webSHA256,hash(web));
    assert.equal(e.runId,9);
    calls.push(e.stageId?'proof':'current');
    return Boolean(live && (!e.stageId || live.stageId === e.stageId));
  });
  await assert.rejects(release(root,['--production']),/school unavailable/);
  assert.deepEqual(calls,[]);
  offline = false;
  failCI = true;
  await assert.rejects(release(root,['--production']),/CI failed/);
  assert.deepEqual(calls.splice(0),['origin','gitee']);
  failCI = false;
  assert.equal((await release(root,['--production'])).state,'deployed');
  assert.deepEqual(calls.splice(0),['download','open','preflight','current','register','source','web','rollout','proof','close']);
  assert.equal((await release(root,['--production'])).state,'current');
  assert.deepEqual(calls,['download','open','preflight','current','close']);
});
