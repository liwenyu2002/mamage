const assert = require('node:assert/strict');
const {test} = require('node:test');
const {Readable} = require('node:stream');
const {evidenceKey} = require('../lib/person_visual_evidence');
const mock = (name,exports) => {const id=require.resolve(name);require.cache[id]={id,filename:id,loaded:true,exports};};
process.env.SEARCH_VISUAL_ENABLED='1';
const face={id:12,photoId:101,personId:343,x:0.1,y:0.1,w:0.1,h:0.1,thumbUrl:'/uploads/t.jpg'};
let loads=0; let changed=false; let handler; let infer=async()=>new Map([[12,{binding:'clear',visibility:'clear',colors:['green']}] ]);
let writes=[];
let previousEvidence=new Map();
let distributed = false, query = () => assert.fail('Unexpected SQL'), enqueue = () => assert.fail('Unexpected enqueue');
mock('../db', { pool: { query: (...args) => query(...args) } });
mock('../lib/distributed_runtime',{distributed:()=>distributed,coordinator:{enqueue:(...args)=>enqueue(...args),register:(kind,lane,fn)=>{
  assert.equal(kind,'person-visual');assert.equal(lane,'vision');handler=fn;
}}});
mock('../lib/search_visual_index',{
  loadFaces:async()=>{loads++;return changed&&loads>1 ? [{...face,personId:44}] : [face];},
  readEvidence:async()=>previousEvidence,writeEvidence:async(row,value)=>writes.push({row,value}),
});
mock('../lib/person_visual_inference',{analyzePeople:(...args)=>infer(...args)});
mock('../lib/cos_storage',{keyFromUrlOrPath:()=> 'uploads/t.jpg',isConfigured:()=>true,isSafeKey:()=>true,
  getObject:async()=>({ContentLength:4,Body:Readable.from([Buffer.from('test')])})});
const worker=require('../lib/search_visual_worker');
const job=()=>({photoId:101,personId:343,keys:[evidenceKey(face)],assertions:[]});

test('durable handler validates current source before and after inference, without editing photo or face records',async()=>{
  await handler(job());
  assert.equal(writes.length,1);
  assert.equal(writes[0].value.state,'done');
  assert.deepEqual(writes[0].value.colors,['green']);
  loads=0;writes=[];changed=true;
  await worker.processJob(job());
  assert.equal(writes.length,0,'face reassignment during inference invalidates its evidence');
  changed=false;
});

test('inference failure is stored as failed/unknown, never a negative garment decision',async()=>{
  loads=0;writes=[];infer=async()=>{throw Error('private provider text');};
  await assert.rejects(worker.processJob(job()),/PERSON_VISUAL_ANALYSIS_FAILED/);
  assert.equal(writes.length,1);
  assert.equal(writes[0].value.state,'failed');
  assert.equal(writes[0].value.binding,'uncertain');
  assert.deepEqual(writes[0].value.colors,[]);
  assert.ok(!JSON.stringify(writes).includes('private provider'));
});

test('a failed supplemental question preserves the usable observations already available',async()=>{
  writes=[];
  previousEvidence=new Map([[evidenceKey(face), {state:'done',binding:'clear',colors:['green']}]]);
  try {
    infer=async()=>{throw Error('timeout');};
    await assert.rejects(worker.processJob({...job(),assertions:[{key:'microphone'}]}),/PERSON_VISUAL_ANALYSIS_FAILED/);
    assert.equal(writes.length,0);
  } finally {previousEvidence=new Map();}
});

test('one authorized search checks 128 existing visual tasks in one query and does not enqueue again', async () => {
  distributed = true;
  const groups = Array.from({ length: 128 }, (_, i) => [{ ...face, id: i + 1, photoId: i + 1 }]);
  const reads = [];
  query = async (sql, [keys]) => {
    assert.match(sql, /dedupe_key IN \(\?\)/);
    reads.push(keys);
    return [keys.map((dedupe_key, i) => ({ dedupe_key, status: i < 100 ? 'queued' : i < 120 ? 'running' : 'done' }))];
  };
  try {
    assert.deepEqual(await worker.enqueueSearchBatch(groups), { queued: 120, unavailable: false });
    assert.equal(reads.length, 1);
    assert.equal(new Set(reads[0]).size, 128);
  } finally { distributed = false; }
});

test('only missing visual tasks go through the capacity check; partial failures and abort stay visible', async () => {
  distributed = true;
  const groups = Array.from({ length: 5 }, (_, i) => [{ ...face, id: i + 1, photoId: i + 1 }]);
  const events = [];
  let capacity = 0;
  query = async (sql, params) => {
    if (sql.includes('dedupe_key IN')) {
      events.push('status');
      const [[active, done]] = params;
      return [[{ dedupe_key: active, status: 'running' }, { dedupe_key: done, status: 'done' }]];
    }
    assert.match(sql, /COUNT/);
    events.push('capacity');
    return [[{ total: capacity++ < 2 ? 127 : 128 }]];
  };
  enqueue = async (kind, key, job, options) => {
    assert.equal(kind, 'person-visual');
    assert.equal(options.priority, 50);
    events.push(job.photoId);
    if (job.photoId === 4) throw Error('fixture enqueue failed');
    return true;
  };
  try {
    assert.deepEqual(await worker.enqueueSearchBatch(groups), { queued: 2, unavailable: true });
    assert.deepEqual(events, ['status', 'capacity', 3, 'capacity', 4, 'capacity']);
    const controller = new AbortController();
    query = async () => { controller.abort(); return [[]]; };
    await assert.rejects(worker.enqueueSearchBatch(groups, [], { signal: controller.signal }), { name: 'AbortError' });
  } finally {
    distributed = false;
    enqueue = () => assert.fail('Unexpected enqueue');
  }
});

test('shutdown cancels an active model request and stops accepting more work',async()=>{
  let started;
  const ready=new Promise(resolve=>started=resolve);
  infer=(_buffer,_faces,{signal})=>new Promise((_resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});started();
  });
  const active=worker.processJob(job());
  const failed=assert.rejects(active,/PERSON_VISUAL_ANALYSIS_FAILED/);
  await ready; await worker.stop(); await failed;
  assert.equal(await worker.enqueue([face]),false);
});
