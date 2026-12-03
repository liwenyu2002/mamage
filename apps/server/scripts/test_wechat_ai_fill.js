const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

test('template fills preserve partial responses and stop the model HTTP request at the deadline', async () => {
  let reply = { title: '推文', values: { '活动 名称': '科技节', '年份': 2026 } };
  let hang = false, finished = false, hangingResponse;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (hang) {
      hangingResponse = res;
      res.once('close', () => { finished = true; });
      return;
    }
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'```json\n' + JSON.stringify(reply) + '\n```'}}]}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.AI_TEXT_BASE_URL = 'http://127.0.0.1:' + server.address().port + '/v1';
  process.env.AI_TEXT_API_KEY = 'test-only';
  process.env.WECHAT_AI_FILL_TIMEOUT_MS = '5000';
  const { aiFillArticleTemplate } = require('../lib/wechat_ai_fill');
  const fill = () => aiFillArticleTemplate([{key:'活动名称'}, {key:'年份'}], '校内展览');
  try {
    assert.deepEqual((await fill()).values, {活动名称:'科技节', 年份:'2026'});
    reply = {values:['', '2027']};
    assert.deepEqual((await fill()).values, {年份:'2027'});
    reply = {title:{}, digest:['invalid'], values:['上午', '下午']};
    const sameNormalizedKey = await aiFillArticleTemplate([{key:'活动 A'}, {key:'活动A'}], '时间表');
    assert.deepEqual(sameNormalizedKey.values, {'活动 A':'上午', 活动A:'下午'});
    assert.equal(sameNormalizedKey.title, null);
    assert.equal(sameNormalizedKey.digest, null);
    const editorialSlots = [{key:'活动名称'}, {key:'参与者原话'}, {key:'人数'}];
    const brief = '活动名称为科技节，有120人参加。受访者原话：“我想再来看看。”';
    reply = {title:'20人参加科技节',digest:'活动在校园举行。',values:['科技节','我喜欢这个活动。','20人']};
    const held = await aiFillArticleTemplate(editorialSlots, brief);
    assert.deepEqual(held.values, {'活动名称':'科技节'});
    assert.equal(held.title, null);
    assert.deepEqual(held.needsReview.sort(), ['参与者原话','人数','标题'].sort());
    reply = {values:['科技节','我想再来看看。','120人']};
    const supported = await aiFillArticleTemplate(editorialSlots, brief);
    assert.equal(supported.values['参与者原话'], '我想再来看看。');
    assert.equal(supported.values['人数'], '120人');
    assert.deepEqual(supported.needsReview, []);
    reply = {values:['','']};
    assert.deepEqual((await fill()).needsReview, ['活动名称','年份']);
    hang = true;
    await assert.rejects(fill, error => error.message === 'AI_FILL_TIMEOUT' && error.status === 504);
    for (let i = 0; i < 20 && !finished; i++) await delay(25);
    assert.ok(finished, 'The model connection must close after an editorial timeout');
    hang = false;
    for (const values of ['bad format', {}, ['',{}]]) {
      reply = {values};
      await assert.rejects(fill, error => error.message === 'AI_FILL_INVALID_JSON' && error.status === 502);
    }
  } finally {
    if (hangingResponse && !finished) hangingResponse.end('{}');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
