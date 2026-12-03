const assert = require('node:assert/strict');
if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
  throw Error('Use the isolated workspace database');
}
process.env.MAMAGE_DISTRIBUTED_RUNTIME = '1';
const { pool } = require('../db');
const vision = require('../ai_function/ai_for_tags/ai_for_tags');
const { coordinator } = require('../lib/distributed_runtime');
const handlers = new Map();
coordinator.register = (kind, lane, handler) => handlers.set(kind, handler);
let duringInference;
const sources = [];
vision.getVisionProvider = () => 'local';
vision.headRequest = async () => ({statusCode:200, headers:{'content-type':'image/jpeg'}});
vision.analyzePhoto = vision.analyzeDescriptions = async url => {
  sources.push(url);
  await duringInference?.();
  return {description:'自动摘要', detailedDescription:'新白描', tags:['自动标签']};
};
require('../lib/ai_tags_worker');

async function main() {
  const [created] = await pool.query("INSERT INTO photos (uuid, organization_id, url, description, description_source, tags, tags_source) VALUES (UUID(), 1, '/uploads/a.jpg', '人工图注', 'editor', JSON_ARRAY('人工标签'), 'editor')");
  const id = created.insertId;
  const read = async () => (await pool.query('SELECT ai_status,ai_error,description,detailed_description,tags FROM photos WHERE id=?', [id]))[0][0];
  const refresh = () => handlers.get('photo-description')({photoId:id});
  const analyze = attempt => handlers.get('semantic')({id, force:true}, {attempt});
  const changed = error => error.code === 'AI_SOURCE_CHANGED';

  duringInference = () => pool.query("UPDATE photos SET url='/uploads/A.jpg', detailed_description='替换后的描述' WHERE id=?", [id]);
  await assert.rejects(refresh(), changed);
  assert.equal((await read()).detailed_description, '替换后的描述');
  duringInference = null;
  await refresh();
  assert.ok(sources.at(-1).includes('/uploads/A.jpg'));
  assert.equal((await read()).detailed_description, '新白描');
  await refresh(); // An identical refresh still matches this version.

  for (const outcome of ['result', 'timeout']) {
    duringInference = async () => {
      await pool.query("UPDATE photos SET url=?,ai_status='done',ai_error=NULL,detailed_description='已完成的新版本' WHERE id=?", ['/uploads/' + outcome + '.jpg', id]);
      if (outcome === 'timeout') throw Object.assign(Error('model timeout'), {code:'AI_REQUEST_TIMEOUT'});
    };
    await assert.rejects(analyze(1), outcome === 'result' ? changed : error => error.code === 'AI_REQUEST_TIMEOUT');
    const current = await read();
    assert.equal(current.ai_status, 'done');
    assert.equal(current.ai_error, null);
    assert.equal(current.detailed_description, '已完成的新版本');
    const calls = sources.length;
    await analyze(2);
    assert.equal(sources.length, calls, 'retry of an old job must leave the completed replacement alone');
  }
  duringInference = () => pool.query("UPDATE photos SET description='编辑刚改的图注', tags=JSON_ARRAY('编辑刚改的标签') WHERE id=?", [id]);
  await analyze(1);
  const edited = await read();
  assert.equal(edited.description, '编辑刚改的图注');
  assert.deepEqual(edited.tags, ['编辑刚改的标签']);
  assert.equal(edited.detailed_description, '新白描');
  assert.equal(edited.ai_status, 'done');
  console.log('AI source replacement, retry and concurrent editorial metadata verified in isolated MySQL');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
