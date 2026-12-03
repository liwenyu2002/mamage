const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareRoughCutSources } = require('../lib/editor_shared/roughCutSources.mjs');
const { generateRoughCut } = require('../ai_function/ai_for_video/ai_for_video');

const phrase = '我终于听到了它的声音';
const brief = '保留采访里「' + phrase + '」这句原话。';
function interview() {
  const segments = Array.from({ length: 100 }, (_, i) => ({
    start: i, end: i + 0.9, text: i === 94 ? phrase : '回答第 ' + i + ' 个问题。',
  }));
  return { id: 'interview', duration: 120, url: '/private-interview.webm', productionProjectId: 'B', aiQuality: { tier: 'recommended', reason: '人声清晰' },
    analysis: { transcript: { status: 'partial', text: segments.map(c => c.text).join(''), segments,
      coverage: { start: 0, end: 100, complete: false } }, global: { detailedSummary: '现场采访' } } };
}

test('a bounded, repeatable rough-cut payload retains the requested quote and its actual coverage', () => {
  const sources = [...Array.from({ length: 65 }, (_, i) => ({ id: String(i), duration: 5, projectId: 'A' })), interview()];
  const { sources: compact, eligibleCount } = prepareRoughCutSources(sources, brief);
  assert.equal(eligibleCount, 66);
  assert.equal(compact.length, 60);
  const source = compact[1], { transcript, global } = source.analysis;
  assert.equal(source.id, 'interview');
  assert.equal(source.aiScore, null);
  assert.equal(source.aiQuality, 'recommended · 人声清晰');
  assert.equal(source.url, undefined);
  assert.equal(transcript.text, undefined);
  assert.equal(transcript.coverage.complete, false);
  assert.equal(transcript.coverage.end, 100);
  assert.equal(transcript.segments.length, 8);
  assert.deepEqual(transcript.segments.find(c => c.text === phrase), { start: 94, end: 94.9, text: phrase });
  assert.deepEqual([transcript.segments[0].start, transcript.segments.at(-1).start], [0, 99]);
  assert.deepEqual(prepareRoughCutSources(compact, brief).sources, compact);
  assert.equal(global.totalSemantic, '现场采访');
  assert.equal(global.detailedSummary, undefined);
  const old = { duration: 10, analysis: { global: { spokenHighlights: [
    { start: 1, end: 2, text: '旧版摘句' }, { start: 8, end: 20, text: '越界' }, { text: '无时间码' },
  ] } } };
  const speech = prepareRoughCutSources([old], '').sources[0].analysis.transcript;
  assert.equal(speech.status, 'unknown');
  assert.deepEqual(speech.segments, [{ start: 1, end: 2, text: '旧版摘句' }]);
});

test('model receives timestamped interview evidence and unusable model clips are labelled as local fallback', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = [];
    for await (const part of req) body.push(part);
    requests.push(JSON.parse(Buffer.concat(body)));
    const clip = requests.length === 1 ? { sourceId: 'interview', start: 94, end: 94.9 } : { sourceId: 'interview', start: -20, end: 3 };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ clips: [clip] }) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const previous = [process.env.AI_TEXT_API_KEY, process.env.AI_TEXT_BASE_URL];
  process.env.AI_TEXT_API_KEY = 'fixture-only';
  process.env.AI_TEXT_BASE_URL = 'http://127.0.0.1:' + server.address().port + '/v1';
  t.after(() => ['AI_TEXT_API_KEY', 'AI_TEXT_BASE_URL'].forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name];
    else process.env[name] = previous[i];
  }));
  const input = { sources: [{ id: 'other', duration: 10 }, interview()], brief, targetDuration: 5 };
  const result = await generateRoughCut(input);
  assert.equal(result.provider, 'model');
  const prompt = JSON.parse(requests[0].messages.at(-1).content);
  assert.equal(prompt.sources[1].analysis.transcript.segments.length, 8);
  assert.ok(prompt.sources[1].analysis.transcript.segments.some(c => c.start === 94 && c.text === phrase));
  const fallback = await generateRoughCut(input);
  assert.equal(fallback.provider, 'heuristic');
  assert.equal(fallback.model, null);
  const [quote, next] = fallback.plan.clips;
  assert.deepEqual([quote.sourceId, quote.start, quote.end], ['interview', 94, 94.9]);
  assert.match(quote.reason, new RegExp(phrase));
  assert.equal(next.transition, 'cut');
});
