const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { targetOptions } = require('./deploy-kubernetes.cjs');
const { createPodImageVerifier } = require('./deploy-kubernetes-image.cjs');
const { cleanStagedSource, candidateTag } = require('./deploy-kubernetes-remote.cjs');
const { registerUploadStage, claimUploadStage } = require('./release-attempts.cjs');
const { currentRelease, schoolEvidence } = require('./release-current.cjs');

const sha = 'a'.repeat(40), stageId = sha + '-1700000000000-' + 'b'.repeat(16);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const target = targetOptions({MAMAGE_DEPLOY_HOST:'fixture'});
const boot = 'document.getElementById("root").textContent="ok"';
const index = '<html><script defer src="/bundle.abc.js"></script><link href="/bundle.123.css" rel="stylesheet"></html>\n';
const expected = {sha, runId:42, webSHA256:hash('bundle'), indexSHA256:hash(index),
  webEntries:{'bundle.abc.js':hash(boot),'bundle.123.css':hash('body{}')},
  target, apiBaseId:target.base, webBaseId:target.webBase};

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamage-current-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os,'homedir',()=>home);
  const root = path.join(home,'mamage-releases',stageId,'source');
  registerUploadStage(stageId);
  const archive = claimUploadStage(home,stageId,root);
  const deploy = path.dirname(path.dirname(archive));
  const pointer = path.join(deploy,'current-kubernetes-release.json');
  const lock = path.join(deploy,'kubernetes-release.lock');
  const write = (file,value) => fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
  const save = (name,value) => write(path.join(archive,name),value);
  const images = {}, tag = candidateTag(sha);
  const publicURL = 'https://fixture.invalid';
  const helm = {name:'school',namespace:'mamage',version:9,info:{status:'deployed'}};
  const data = {
    'get configmap school-mamage-config':{metadata:{resourceVersion:'110'},data:{MAMAGE_RELEASE_SHA:sha}},
    'get configmap school-mamage-web':{metadata:{resourceVersion:'112'}},
    'get secret runtime':'113',
    'get pods':{items:[]},
  };
  for (const component of ['api','web']) {
    const name = 'school-mamage-'+component;
    const config = 'sha256:'+hash(component);
    const manifest = JSON.stringify({config:{digest:config},layers:[]});
    const digest = 'sha256:'+hash(manifest);
    images[component] = {repository:'mamage-'+component,digest,tag,pullPolicy:'Never',dockerConfigId:config};
    data[digest] = manifest;
    const selector = {'app.kubernetes.io/instance':'school','app.kubernetes.io/component':component};
    const owner = (kind,uid) => [{kind,uid,controller:true}];
    const annotations = {'deployment.kubernetes.io/revision':'4'};
    const image = 'mamage-'+component+'@'+digest;
    const spec = {containers:[{name:component,image,imagePullPolicy:'Never'}]};
    if (component==='api') Object.assign(spec.containers[0],{
      env:[{name:'MAMAGE_PUBLIC_URL',value:publicURL}],
      envFrom:[{configMapRef:{name:'school-mamage-config'}},{secretRef:{name:'runtime'}}]
    });
    else {
      spec.initContainers = [{name:'retain-hashed-assets',image,imagePullPolicy:'Never',
        volumeMounts:[{name:'assets',mountPath:'/assets'}]}];
      spec.containers[0].volumeMounts = [
        {name:'config',mountPath:'/etc/nginx/conf.d/default.conf',subPath:'nginx.conf',readOnly:true},
        {name:'assets',mountPath:'/var/cache/mamage-assets',readOnly:true}];
      spec.volumes = [{name:'config',configMap:{name:'school-mamage-web',defaultMode:420}},
        {name:'assets',persistentVolumeClaim:{claimName:'school-mamage-webassets'}}];
    }
    data['get deployment '+name] = {metadata:{uid:name,annotations,generation:3},
      spec:{selector:{matchLabels:selector},replicas:1,template:{spec}},
      status:{observedGeneration:3,replicas:1,updatedReplicas:1,readyReplicas:1,availableReplicas:1}};
    data['get replicasets '+component] = {items:[{metadata:{uid:name+'-rs',annotations,ownerReferences:owner('Deployment',name)}}]};
    const podIP = component==='api' ? '192.0.2.1' : '192.0.2.2';
    const pod = {metadata:{name:name+'-pod',uid:name+'-uid',labels:selector,ownerReferences:owner('ReplicaSet',name+'-rs')},
      spec:{...structuredClone(spec),nodeName:'fixture'},status:{phase:'Running',podIP,conditions:[{type:'Ready',status:'True'}],
        containerStatuses:[{name:component,ready:true,state:{running:{}},imageID:'containerd://'+config}],
        initContainerStatuses:[{name:'retain-hashed-assets',imageID:digest}]}};
    data['get pods'].items.push(pod);
    data['get service '+name] = {spec:{selector:{...selector},ports:[{name:'http',port:component==='api'?8080:80,targetPort:'http'}]}};
    data['get endpointslice '+component] = {items:[{metadata:{uid:name+'-slice',resourceVersion:'121'},
      ports:[{name:'http',port:8080}],endpoints:[{
      addresses:[podIP],conditions:{ready:true},targetRef:{kind:'Pod',uid:pod.metadata.uid,name:pod.metadata.name}
    }]}]};
  }
  const kube = (...args) => {
    const [verb,kind,name,filter] = args;
    if (kind === 'endpointslice' && filter.includes(' in ')) {
      assert.equal(filter,'kubernetes.io/service-name in (school-mamage-api,school-mamage-web)');
      assert.equal(args.at(-1),'jsonpath={range .items[*]}{.metadata.uid}{" "}{.metadata.resourceVersion}{"\\n"}{end}');
      return ['web','api'].flatMap(c => data['get endpointslice '+c].items)
        .map(({metadata:m}) => m.uid+' '+m.resourceVersion+'\n').join('');
    }
    const key = name==='-l' ? [verb,kind,filter.endsWith('api')?'api':'web'] : args.slice(0,kind==='pods'?2:3);
    const value = data[key.join(' ')];
    assert.ok(value, 'Unexpected kubectl '+args.join(' '));
    return typeof value==='string'?value:JSON.stringify(value);
  };
  const budget = {apiBaseId:target.base,webBaseId:target.webBase};
  const evidence = (guards=[]) => schoolEvidence({kube,helm:()=>JSON.stringify(helm),sha,helmRevision:7,
    images,guards,verifyPodImage:createPodImageVerifier(digest=>data[digest]),webAssetsClaim:'school-mamage-webassets',
    budget,publicURL,secretName:'runtime',indexSHA256:hash(index),values:false});
  const legacy = {sha,stageId,archive,images,at:new Date().toISOString(),dataVerified:true,ciRun:42,webSHA256:expected.webSHA256};
  const receipt = {...legacy,...evidence()};
  const publish = value => { save('receipt.json',value); write(pointer,value); };
  save('images.json',images);
  save('build-budget.json',budget);
  save('helm-revision-before.json',{revision:7});
  publish(receipt);
  assert.ok(cleanStagedSource({root,home,sha,stageId,archive,guards:[],retentionHealthy:true}));
  const bin = path.join(home,'.local/bin');
  fs.mkdirSync(bin,{recursive:true});
  fs.symlinkSync(process.execPath,path.join(bin,'node'));
  // Execute the real SSH command in a disposable HOME. No kubectl, curl or sudo is on PATH.
  const state = {data,helm,values:{persistence:{webAssets:{existingClaim:''}}},ready:'{"status":"ready"}',index};
  fs.writeFileSync(path.join(home,'probe.cjs'), `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const {data,helm,values,ready,index,race,httpStatus,missingEntry,style} = JSON.parse(fs.readFileSync('state.json'));
    const kube = ${kube.toString()};
    require('node:child_process').execFileSync = (bin,args) => {
      if (bin==='curl') {
        const url=args.at(-1);
        assert.ok(url.startsWith('https://fixture.invalid/'));
        if (url.endsWith('/bundle.abc.js')) {
          if (missingEntry) throw Error('HTTP 404 for /bundle.abc.js');
          return Buffer.from(${JSON.stringify(boot)} + '200');
        }
        if (url.endsWith('/bundle.123.css')) {
          if (race==='webEndpoint') {
            const slice = data['get endpointslice web'].items[0];
            slice.endpoints.pop();
            slice.metadata.resourceVersion = '122';
          }
          if (race==='apiSlice') data['get endpointslice api'].items.pop();
          return Buffer.from((style ?? 'body{}')+'200');
        }
        if (race==='lock') fs.writeFileSync('mamage-deploy/kubernetes-release.lock','busy');
        if (race==='pointer') fs.writeFileSync('mamage-deploy/current-kubernetes-release.json','{}');
        return Buffer.from((url.endsWith('/api/health/ready')?ready:index)+(httpStatus || '200'));
      }
      assert.equal(bin,'sudo');
      assert.equal(args[0],'-n');
      if (args.includes('helm')) {
        const cmd = args.slice(args.indexOf('helm')+1);
        if (cmd[0]==='get') {
          assert.deepEqual(cmd,['get','values','school','-n','mamage','--revision','9','--all','-o','json']);
          if (values===null) throw Error('private-canary');
          return typeof values==='string' ? values : JSON.stringify(values);
        }
        assert.equal(cmd[0],'status');
        return JSON.stringify(helm);
      }
      if (args[2]==='ctr') return data[args.at(-1)];
      assert.deepEqual(args.slice(1,5),['k3s','kubectl','-n','mamage']);
      return kube(...args.slice(5));
    };
  `);
  const read = command => {
    write(path.join(home,'state.json'),state);
    return execFileSync('/bin/sh',['-ec',command], {cwd:home,encoding:'utf8',stdio:'pipe',
      env:{HOME:home,PATH:bin,NODE_OPTIONS:'--require=./probe.cjs'}});
  };
  return {read,check:opts=>currentRelease(read,{...expected,...opts}),data,helm,state,receipt,legacy,
    pointer,lock,archive,publish,save,evidence};
}

test('school receipt survives source cleanup and proves the exact stage and running config IDs', t => {
  const {check,publish,receipt} = fixture(t);
  assert.equal(check(),true);
  assert.equal(check({stageId}),true);
  assert.equal(check({stageId:sha+'-1700000000000-'+'e'.repeat(16)}),false);
  for (const change of [{sha:'e'.repeat(40)},{runId:43},{indexSHA256:hash('new')},{webSHA256:hash('new')},
    {apiBaseId:'sha256:'+hash('new')},{webBaseId:'sha256:'+hash('new')}]) assert.equal(check(change),false);
  publish({...receipt,privateValues:true});
  assert.equal(check(),false);
  assert.equal(check({stageId}),true);
});

function blocked(check,pattern) {
  assert.throws(check,error => {
    assert.match(String((error.cause || error).stderr),pattern);
    return true;
  });
}

test('missing and legacy receipts allow a normal deployment, malformed evidence never does', t => {
  const {check,pointer,lock,archive,publish,legacy,receipt,save} = fixture(t);
  fs.unlinkSync(pointer);
  assert.equal(check(),false);
  const node = path.resolve(path.dirname(pointer),'../.local/bin/node');
  fs.unlinkSync(node);
  assert.equal(check(),false);
  fs.symlinkSync('missing',lock);
  assert.throws(check);
  fs.symlinkSync(process.execPath,node);
  blocked(check,/Release lock present/);
  fs.unlinkSync(lock);
  publish(legacy);
  assert.equal(check(),false);
  assert.equal(check({stageId}),false);
  // The first receipts predate stage IDs, CI metadata and Docker config IDs.
  const images = {};
  for (const [component,{repository,digest}] of Object.entries(legacy.images)) {
    images[component] = {repository,digest,tag:'release-'+sha.slice(0,12),pullPolicy:'Never'};
  }
  publish({sha,archive,at:legacy.at,dataVerified:true,images});
  assert.equal(check(),false);
  publish({...receipt,receiptVersion:undefined});
  blocked(check,/Incomplete release receipt/);
  publish({...receipt,archive:path.dirname(archive)+'/other/'+path.basename(archive)});
  blocked(check,/Unexpected release archive/);
  publish(receipt);
  save('receipt.json',{...receipt,ciRun:9});
  blocked(check,/pointer and receipt disagree/);
  publish(receipt);
  save('attention.json',{});
  blocked(check,/needs attention/);
  fs.unlinkSync(path.join(archive,'attention.json'));
  save('images.json',{});
  blocked(check,/Image archive mismatch/);
  fs.writeFileSync(pointer,'{');
  blocked(check,/SyntaxError/);
});

test('receipt, parent and archive must be private and free of symlinks and hard links', t => {
  const {check,pointer,archive} = fixture(t);
  for (const [file,mode,pattern] of [[pointer,0o640,/unsafe release evidence/],
    [path.join(archive,'receipt.json'),0o604,/unsafe release evidence/],
    [archive,0o750,/Unsafe release archive/],[path.dirname(archive),0o770,/Unsafe release staging/]]) {
    const original = fs.statSync(file).mode & 0o777;
    fs.chmodSync(file,mode);
    blocked(check,pattern);
    fs.chmodSync(file,original);
  }
  fs.linkSync(pointer,pointer+'.copy');
  blocked(check,/unsafe release evidence/);
  fs.unlinkSync(pointer+'.copy');
  fs.renameSync(pointer,pointer+'.old');
  fs.symlinkSync(pointer+'.old',pointer);
  blocked(check,/unsafe release evidence/);
  fs.unlinkSync(pointer);
  fs.renameSync(pointer+'.old',pointer);
  fs.renameSync(archive,archive+'.old');
  fs.symlinkSync(archive+'.old',archive);
  blocked(check,/Unsafe release archive/);
});

test('Helm, config, runtime version, HTTP checks and concurrent publication fail closed', t => {
  const {check,data,helm,state,evidence,lock} = fixture(t);
  helm.version++;
  assert.throws(evidence,/Helm revision/);
  blocked(check,/Helm revision/);
  helm.version--;
  helm.info.status = 'pending-upgrade';
  blocked(check,/Helm revision/);
  helm.info.status = 'deployed';
  data['get secret runtime'] = '114';
  blocked(check,/configuration changed/);
  data['get secret runtime'] = '113';
  data['get configmap school-mamage-config'].data.MAMAGE_RELEASE_SHA = 'c'.repeat(40);
  blocked(check,/API config revision/);
  data['get configmap school-mamage-config'].data.MAMAGE_RELEASE_SHA = sha;
  state.ready = '{"status":"not-ready"}';
  blocked(check,/API is not ready/);
  state.ready = '{"status":"ready"}';
  state.index = index.trim();
  blocked(check,/Web index changed/);
  state.index = index;
  state.httpStatus = '302';
  blocked(check,/Unexpected HTTP status/);
  delete state.httpStatus;
  state.race = 'lock';
  blocked(check,/Release lock present/);
  fs.unlinkSync(lock);
  state.race = 'pointer';
  blocked(check,/pointer changed/);
});

for (const phase of ['proof','current']) {
  test(phase+' rejects endpoint drift during the last public HTTP probe', t => {
    const {check,state} = fixture(t);
    const probe = () => check(phase==='proof' ? {stageId} : {});
    assert.equal(probe(),true);
    for (const race of ['webEndpoint','apiSlice']) {
      state.race = race;
      assert.throws(probe, error => {
        assert.match(error.message,phase==='proof' ? /版本可能已上线/ : /本次未上传或切换/);
        assert.match(String(error.cause.stderr),/EndpointSlices changed/);
        return true;
      });
    }
  });

  test(phase+' must reject a public 404 for the only entry script despite matching HTML and a ready API', t => {
    const {check,state,receipt,publish} = fixture(t);
    state.index = '<div id="root"></div><script defer src="/bundle.abc.js"></script>';
    const indexSHA256 = hash(state.index);
    publish({...receipt,indexSHA256});
    const probe = () => check({indexSHA256,webEntries:{'bundle.abc.js':hash(boot)},stageId:phase==='proof' ? stageId : undefined});
    assert.equal(probe(),true);
    state.missingEntry = true;
    blocked(probe,/HTTP 404 for .*bundle.abc.js/);
  });
}

test('an HTML fallback or an empty response cannot stand in for an entry stylesheet', t => {
  const {check,state} = fixture(t);
  state.style = index;
  blocked(check,/Web entry content differs/);
  state.style = '';
  blocked(check,/Empty Web entry/);
});

test('only local build entries can be read or probed and at least one script is mandatory', () => {
  const {webEvidence} = require('./release-web.cjs');
  for (const src of ['https://example.org/a.js','//example.org/bundle.a.js','/../bundle.a.js','/bundle.a.js?x']) {
    const files = [];
    assert.throws(() => webEvidence(file => {
      files.push(file);
      return '<script src="'+src+'"></script>';
    }),/Unexpected Web entry/);
    assert.deepEqual(files,['index.html']);
  }
  assert.throws(() => webEvidence(() => '<script>void 0</script>'), /Invalid Web entry count/);
});

test('reject mixed workloads, stale owners, missing or foreign endpoints and invalid image proofs', t => {
  const {check,data} = fixture(t);
  const api = data['get pods'].items[0], web = data['get pods'].items[1];
  const service = data['get service school-mamage-api'].spec;
  const deployment = data['get deployment school-mamage-web'];
  const template = deployment.spec.template.spec;
  const slice = data['get endpointslice web'].items[0];
  for (const [object,key,value,pattern] of [
    [deployment.status,'readyReplicas',0,/Deployment not settled/],
    [template.containers[0],'image','mamage-web:old',/Unexpected image/],
    [template.volumes[0].configMap,'name','old-web',/Web config/],
    [web.spec.containers[0].volumeMounts[0],'subPath','other.conf',/Web config/],
    [web.spec.volumes,1,{name:'assets',emptyDir:{}},/Web assets/],
    [template.initContainers[0].volumeMounts[0],'readOnly',true,/Web assets/],
    [web.spec.containers[0].volumeMounts[1],'name','other',/Web assets/],
    [api.spec.containers[0],'image','mamage-api:old',/Unexpected image/],
    [api.metadata.ownerReferences[0],'uid','old',/stale Pod/],
    [api.status.containerStatuses[0],'ready',false,/stale Pod/],
    [api.status.containerStatuses[0],'imageID','sha256:'+hash('old'),/Unexpected running image/],
    [web.status.initContainerStatuses[0],'imageID','sha256:'+hash('other'),/Unexpected running image/],
    [service,'selector',{...service.selector,'mamage.io/release-guard':sha},/Service selector/],
    [slice,'endpoints',[],/Missing ready endpoint/],
    [slice,'endpoints',[...slice.endpoints,{...slice.endpoints[0],targetRef:{uid:'old'}}],/Unexpected endpoint/],
    [slice.endpoints[0].conditions,'ready',false,/Unexpected endpoint/],
    [slice.endpoints[0],'addresses',['192.0.2.99'],/Unexpected endpoint/],
  ]) {
    const original = object[key];
    object[key] = value;
    blocked(check,pattern);
    object[key] = original;
  }
  data['get pods'].items.push({metadata:{name:'school-mamage-web-release-12345678'}});
  blocked(check,/Release guard present/);
});

test('before recording success, verify both Services with only the current detached guards', t => {
  const {evidence,check,data} = fixture(t);
  const guards = ['api','web'].map(c=>'school-mamage-'+c+'-release-'+sha.slice(0,8));
  for (const name of guards) data['get pods'].items.push({metadata:{name,labels:{
    'app.kubernetes.io/instance':'release-guard','mamage.io/release-guard':sha
  }}});
  assert.equal(evidence(guards).receiptVersion,1);
  blocked(check,/Release guard present/);
  const endpoints = data['get endpointslice web'].items[0].endpoints;
  const web = endpoints.pop();
  assert.throws(()=>evidence(guards),/Missing ready endpoint: school-mamage-web/);
  endpoints.push(web);
  const api = data['get pods'].items[0];
  api.status.conditions[0].status = 'False';
  assert.throws(()=>evidence(guards),/Unready or stale Pod: school-mamage-api/);
  api.status.conditions[0].status = 'True';
  assert.throws(()=>evidence(guards.slice(1)),/Release guard present/);
  data['get pods'].items.at(-1).metadata.labels['app.kubernetes.io/instance'] = 'school';
  assert.throws(()=>evidence(guards),/Release guard present/);
});

test('API revision must agree with the receipt in the template and the running Pod', t => {
  const {check,data,evidence} = fixture(t);
  for (const spec of [data['get deployment school-mamage-api'].spec.template.spec, data['get pods'].items[0].spec]) {
    const env = spec.containers[0].env;
    env.push({name:'MAMAGE_RELEASE_SHA',value:'b'.repeat(40)});
    assert.throws(evidence,/API release revision/);
    blocked(check,/API release revision/);
    blocked(()=>check({stageId}),/API release revision/);
    env.pop();
    env.push({name:'MAMAGE_RELEASE_SHA',valueFrom:{fieldRef:{fieldPath:'metadata.name'}}});
    assert.throws(evidence,/API release revision/);
    env.pop();
    env.push({name:'MAMAGE_RELEASE_SHA',value:sha});
    assert.equal(check(),true);
    env.pop();
  }
});

test('database targets must come from envFrom in both template and running API', t => {
  const {check,data} = fixture(t);
  const template = data['get deployment school-mamage-api'].spec.template.spec;
  const pod = data['get pods'].items[0].spec;
  for (const [spec,name] of [[template,'DB_NAME'],[pod,'DB_HOST'],[pod,'DB_PORT']]) {
    const env = spec.containers[0].env;
    env.push({name,value:name==='DB_PORT' ? '3307' : 'other'});
    blocked(check,/database override/);
    env.pop();
  }
});

test('use the recorded Helm revision for custom Web claims and never print values', t => {
  const {check,data,state} = fixture(t);
  const template = data['get deployment school-mamage-web'].spec.template.spec;
  const pod = data['get pods'].items[1].spec;
  state.values.persistence.webAssets.existingClaim = 'shared-assets';
  blocked(check,/Web assets/);
  for (const spec of [template,pod]) spec.volumes[1].persistentVolumeClaim.claimName = 'shared-assets';
  assert.equal(check({stageId}),true);
  for (const value of [null,'private-canary',{}]) {
    state.values = value;
    assert.throws(check,error => {
      const stderr = String((error.cause || error).stderr);
      assert.match(stderr,/Cannot verify Web asset claim/);
      assert.doesNotMatch(stderr,/private-canary/);
      return true;
    });
  }
});

test('terminal Pods do not count as replicas but cannot appear in endpoints', t => {
  const {check,data} = fixture(t);
  const pods = data['get pods'].items;
  const old = structuredClone(pods[0]);
  Object.assign(old.metadata,{name:'old',uid:'old'});
  old.status = {phase:'Failed',reason:'Evicted'};
  pods.push(old);
  assert.equal(check(),true);
  old.status = {phase:'Succeeded'};
  assert.equal(check(),true);
  const endpoints = data['get endpointslice api'].items[0].endpoints;
  endpoints.push({...endpoints[0],targetRef:{name:'old',kind:'Pod',uid:'old'}});
  blocked(check,/Unexpected endpoint/);
  endpoints.pop();
  old.status.phase = 'Pending';
  blocked(check,/Unexpected Pod count/);
});

test('require one ready endpoint per Pod and Service address family, in either slice order', t => {
  const {check,data} = fixture(t);
  const service = data['get service school-mamage-api'].spec;
  const status = data['get pods'].items[0].status;
  status.podIPs = [{ip:status.podIP},{ip:'2001:db8::1'}];
  const slices = data['get endpointslice api'].items;
  slices[0].addressType = 'IPv4';
  service.ipFamilies = ['IPv4'];
  assert.equal(check(),true);
  service.ipFamilies.push('IPv6');
  blocked(check,/Missing ready endpoint/);
  const v6 = structuredClone(slices[0]);
  v6.metadata.uid = 'api-v6';
  v6.addressType = 'IPv6';
  v6.endpoints[0].addresses = [status.podIPs[1].ip];
  slices.push(v6);
  assert.equal(check({stageId}),true);
  slices.reverse();
  assert.equal(check(),true);
  slices.push(v6);
  blocked(check,/Unexpected endpoint/);
  slices.pop();
  v6.endpoints[0].addresses = ['2001:db8::2'];
  blocked(check,/Unexpected endpoint/);
  v6.endpoints[0].addresses = [status.podIP];
  blocked(check,/Unexpected endpoint/);
});

test('a second replica must have its own ready endpoint and verified runtime image', t => {
  const {check,data} = fixture(t);
  const deployment = data['get deployment school-mamage-api'];
  deployment.spec.replicas = 2;
  Object.assign(deployment.status,{replicas:2,updatedReplicas:2,readyReplicas:2,availableReplicas:2});
  const second = structuredClone(data['get pods'].items[0]);
  Object.assign(second.metadata,{uid:'second',name:'api-2'});
  second.status.podIP = '192.0.2.3';
  data['get pods'].items.push(second);
  blocked(check,/Missing ready endpoint/);
  const slice = structuredClone(data['get endpointslice api'].items[0]);
  slice.metadata.uid = 'api-second';
  slice.endpoints[0].addresses = [second.status.podIP];
  Object.assign(slice.endpoints[0].targetRef,{uid:second.metadata.uid,name:second.metadata.name});
  data['get endpointslice api'].items.push(slice);
  assert.equal(check(),true);
  second.status.containerStatuses[0].imageID = 'sha256:'+hash('old');
  blocked(check,/Unexpected running image/);
});

test('invalid input, unexpected SSH output and permission errors cannot authorize a skip', () => {
  const read = () => assert.fail('Invalid input reached SSH');
  assert.throws(()=>currentRelease(read,{...expected,stageId:stageId+"'; exit 0"}),/Invalid release stage/);
  assert.throws(()=>currentRelease(read,{...expected,target:{...target,profile:'custom'}}),/reserved/);
  assert.throws(()=>currentRelease(()=>'',expected),/Invalid current release response/);
  assert.throws(()=>currentRelease(()=>{throw Error('Permission denied');},expected),/Permission denied/);
});
