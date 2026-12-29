const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { buffer } = require('node:stream/consumers');
const { requestRemoteTranscript, transcribeVideoAudio, whisperResult } = require('../lib/video_transcription');

test('transcription preserves the first audio stream delay on the source timeline', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-asr-delay-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'delayed.mka');
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  // A silent second stream pins the container clock at zero without a video fixture.
  try {
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=d=2',
      '-itsoffset', '0.6', '-f', 'lavfi', '-i', 'sine=frequency=800:duration=1',
      '-map', '1:a', '-map', '0:a', '-c:a', 'pcm_s16le', input], { timeout: 10000 });
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('ffmpeg unavailable');
    throw error;
  }
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, VIDEO_TRANSCRIPT_ENABLED: '1', VIDEO_TRANSCRIPT_SERVICE_URL: 'http://asr.invalid',
    VIDEO_TRANSCRIPT_SERVICE_TOKEN: 'x'.repeat(32) };
  let samples;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const wav = await buffer(body);
    samples = wav.subarray(wav.indexOf('data') + 8);
    return Response.json({ transcription: [] });
  });
  const result = await transcribeVideoAudio(input, 2, { workDir: dir });
  assert.equal(result.status, 'no-speech', result.error);
  let onset = 0;
  while (onset < samples.length && Math.abs(samples.readInt16LE(onset)) < 500) onset += 2;
  assert.ok(Math.abs(onset / 32000 - 0.6) < 0.01, `tone started at ${onset / 32000}s`);
});

test('remote transcription streams private audio, bounds responses and cleans up on failures', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mamage-asr-test-'));
  const audio = path.join(dir, 'fixture.wav');
  const wav = Buffer.alloc(128, 1);
  wav.write('RIFF', 0); wav.write('WAVE', 8);
  await fs.writeFile(audio, wav);
  let mode = 'ok';
  const token = 'test-only-remote-transcription-token-12345';
  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, '/transcribe');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers['content-type'], 'audio/wav');
    assert.equal(req.headers['x-mamage-language'], 'zh');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), wav);
    if (mode === 'error') { res.writeHead(503); res.end('sensitive provider internals'); }
    else if (mode === 'invalid') res.end('{"wrong":[]}');
    else if (mode === 'oversized') res.end(Buffer.alloc(16 * 1024 * 1024 + 1, ' '));
    else if (mode === 'hang') return;
    else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ transcription: [{ text: 'fixture' }] })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { serviceURL: `http://127.0.0.1:${server.address().port}`, serviceToken: token, language: 'zh' };
  try {
    assert.equal((await requestRemoteTranscript(audio, config, 5000)).transcription[0].text, 'fixture');
    mode = 'error';
    await assert.rejects(requestRemoteTranscript(audio, config, 5000), { message: 'remote transcription HTTP 503' });
    mode = 'invalid';
    await assert.rejects(requestRemoteTranscript(audio, config, 5000), /invalid remote transcription response/);
    mode = 'oversized';
    await assert.rejects(requestRemoteTranscript(audio, config, 5000), /response too large/);
    mode = 'hang';
    await assert.rejects(requestRemoteTranscript(audio, config, 50), error => error.name === 'TimeoutError');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('marker-only and invisible transcript segments do not count as speech', () => {
  const transcription = ['\u200B　\u200B', '[BLANK_AUDIO] [BLANK_AUDIO]', '（静音）（静音）', '[Music] [silence]']
    .map(text => ({ text, offsets: { from: 0, to: 500 } }));
  const empty = whisperResult({ transcription }, 1, 1);
  assert.equal(empty.status, 'no-speech');
  assert.deepEqual(empty.segments, []);
  assert.equal(empty.text, '');
  transcription.push({ text: '（静音）这里有发言。', offsets: { from: 500, to: 900 } });
  assert.equal(whisperResult({ transcription }, 1, 1).text, '（静音）这里有发言。');
});

test('empty time ranges do not create speech at the coverage boundary', () => {
  const transcription = [
    { text: '零时长', offsets: { from: 300, to: 300 } },
    { text: '倒序', offsets: { from: 800, to: 600 } },
    { text: '下个片段', offsets: { from: 1000, to: 1200 } },
  ];
  assert.equal(whisperResult({ transcription }, 1, 1).status, 'no-speech');
  transcription.push({ text: '片尾', offsets: { from: 999, to: 1100 } });
  const result = whisperResult({ transcription }, 1, 2);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.segments, [{ start: 0.999, end: 1, text: '片尾' }]);
  assert.equal(whisperResult({ transcription: [{ text: '无时间戳的正文' }] }, 1, 1).text, '无时间戳的正文');
});

test('deduplication cannot hide truncation of final punctuation at the segment limit', () => {
  const prefix = '现场，采访'.repeat(200);
  const first = { text: prefix, offsets: { from: 0, to: 1500 } };
  const longer = { ...first, text: prefix + '。' };
  assert.equal(whisperResult({ transcription: [first, first] }, 2, 2).status, 'done');
  for (const transcription of [[first, longer], [longer, first]]) {
    const result = whisperResult({ transcription }, 2, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.coverage.truncated, true);
    assert.equal(result.text, prefix);
  }
});

test('timed speech preserves real repetitions, timestamp fallbacks and partial coverage', () => {
  const first = { text: '好', offsets: { from: null, to: '' }, timestamps: { from: '00:00:00,120', to: '00:00:00,260' } };
  const second = { text: '好', offsets: { from: 330, to: 420 } };
  const result = whisperResult({ transcription: [first, second, first, { text: '越界', offsets: { from: 2001 } }] }, 2, 2);
  assert.equal(result.status, 'done');
  assert.deepEqual(result.segments, [{ start: 0.12, end: 0.26, text: '好' }, { start: 0.33, end: 0.42, text: '好' }]);
  assert.equal(whisperResult({ transcription: [] }, 2, 4).status, 'partial');
  assert.equal(whisperResult({ transcription: [{ text: '[BLANK_AUDIO]' }] }, 2, 2).status, 'no-speech');
  const dense = Array.from({ length: 4001 }, (_, i) => ({ text: '原声'.repeat(40) + i, offsets: { from: i * 100, to: i * 100 + 10 } }));
  const capped = whisperResult({ transcription: dense }, 500, 500);
  assert.equal(capped.coverage.complete, false);
  assert.equal(capped.coverage.truncated, true);
  assert.equal(capped.segments.length, 4000);
  assert.equal(capped.indexTruncated, true);
  assert.ok(capped.segments.at(-1).text.includes('3999'));
  assert.ok(capped.text.length <= 300000);
});
