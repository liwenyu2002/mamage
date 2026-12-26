const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { renderProject } = require('../lib/video_render');
const { buildOffsets, transcriptCaptions, videoCaptionSegments } = require('../lib/editor_shared/videoTimeline.mjs');

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const options = { width: 320, height: 320, fps: 25, preset: 'ultrafast' };

function workDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-render-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function peakBetween(samples, start, end) {
  let peak = 0;
  for (let index = Math.round(start * 48000); index < Math.round(end * 48000); index++) {
    peak = Math.max(peak, Math.abs(samples.readInt16LE(index * 2)));
  }
  return peak;
}

test('export keeps later clips and background audio aligned when the source audio ends early', async t => {
  const dir = workDir(t);
  const input = path.join(dir, 'short-audio.mkv');
  const outputPath = path.join(dir, 'output.mp4');
  execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x320:r=25:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', input,
  ], { timeout: 10000 });
  const firstClip = { assetId: 1, inPoint: 0, outPoint: 1 };
  await renderProject({
    project: {
      clips: [firstClip, { assetId: 1, inPoint: 1, outPoint: 2 }, firstClip],
      audioClips: [{ assetId: 1, inPoint: 0, outPoint: 0.25, timelineStart: 1.5, volume: 1 }],
    },
    assetRows: [{ id: 1, storage_path: input, duration_seconds: 2, has_audio: 1 }],
    options,
    outputPath,
  });

  const samples = execFileSync(ffmpeg, [
    '-v', 'error', '-i', outputPath, '-map', '0:a:0',
    '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1',
  ], { timeout: 10000 });
  assert.ok(peakBetween(samples, 0.05, 0.15) > 1000, 'first shot retains its tone');
  assert.ok(peakBetween(samples, 0.3, 0.45) < 500, 'third shot must not play immediately after the first tone');
  assert.ok(samples.length >= 2.95 * 48000 * 2, 'exported audio spans the full timeline');
  assert.ok(peakBetween(samples, 1.1, 1.35) < 500, 'shot cut from beyond the end of the audio is silent');
  assert.ok(peakBetween(samples, 1.55, 1.7) > 1000, 'A1 plays at its specified timeline position');
  assert.ok(peakBetween(samples, 2.05, 2.15) > 1000, 'third shot starts at its video cut');
});

test('export emits each progress percentage only once', async t => {
  const progress = [];
  await renderProject({
    project: { clips: [{ kind: 'blank', duration: 0.25 }] },
    assetRows: [],
    outputPath: path.join(workDir(t), 'blank.mp4'),
    options,
    onProgress: value => progress.push(value),
  });
  assert.ok(progress.length > 0);
  assert.ok(progress.every(value => value >= 1 && value <= 99));
  assert.deepEqual(progress, [...new Set(progress)].sort((a, b) => a - b));
});

function makeLandscape(dir) {
  const input = path.join(dir, 'landscape.mp4');
  execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=640x360:r=25:d=3',
    '-vf', 'drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', input,
  ], { timeout: 10000 });
  return input;
}

function pixelAt(file, time, x, y) {
  const frame = execFileSync(ffmpeg, [
    '-v', 'error', '-ss', String(time), '-i', file, '-frames:v', '1',
    '-vf', `crop=2:2:${x}:${y}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { timeout: 10000 });
  assert.equal(frame.length, 12, 'expected a decoded video frame at the requested time');
  return [...frame.subarray(0, 3)];
}

test('each portrait cut keeps its own crop position, legacy padding, and camera orientation', async t => {
  const dir = workDir(t);
  const input = makeLandscape(dir);
  const rotated = path.join(dir, 'rotated-phone.mp4');
  execFileSync(ffmpeg, [
    '-v', 'error', '-display_rotation:v:0', '90', '-i', input, '-c', 'copy', rotated,
  ], { timeout: 10000 });
  const outputPath = path.join(dir, 'portrait.mp4');
  const shot = { assetId: 1, inPoint: 0, outPoint: 1 };
  await renderProject({
    project: {
      aspectRatio: '9:16',
      clips: [
        { ...shot, framing: { fit: 'cover', x: 0 } },
        { ...shot, framing: { fit: 'cover', x: 1 } },
        { ...shot, framing: { fit: 'contain', y: 0 } },
        shot,
        { ...shot, assetId: 2, framing: { fit: 'cover' } },
      ],
    },
    assetRows: [input, rotated].map((storage_path, index) => ({ id: index + 1, storage_path, duration_seconds: 3, has_audio: 0 })),
    outputPath,
    options: { preset: 'ultrafast' },
  });
  const { streams: [stream] } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', outputPath,
  ], { encoding: 'utf8', timeout: 10000 }));
  assert.deepEqual([stream.width, stream.height, stream.sample_aspect_ratio], [1080, 1920, '1:1']);
  const red = rgb => rgb[0] > 170 && rgb[2] < 35;
  const blue = rgb => rgb[2] > 170 && rgb[0] < 35;
  const black = rgb => rgb.every(channel => channel < 30);
  assert.ok(red(pixelAt(outputPath, 0.25, 540, 100)), 'left subject fills the canvas through the top');
  assert.ok(blue(pixelAt(outputPath, 1.25, 540, 100)), 'the next shot frames the right subject independently');
  assert.ok(red(pixelAt(outputPath, 2.25, 100, 100)), 'contain permits top alignment');
  assert.ok(black(pixelAt(outputPath, 2.25, 100, 1800)), 'contain keeps the black margin');
  assert.ok(black(pixelAt(outputPath, 3.25, 100, 100)), 'old cuts remain centered with black margins');
  assert.ok(blue(pixelAt(outputPath, 4.25, 540, 100)), '90° camera rotation puts the right half at the top');
  assert.ok(red(pixelAt(outputPath, 4.25, 540, 1800)), '90° camera rotation puts the left half at the bottom');
});

test('picked speech follows trimming, speed and reorder, and corrected Chinese text survives MP4 export', async t => {
  const dir = workDir(t);
  const input = makeLandscape(dir);
  const outputPath = path.join(dir, 'transcript.mp4');
  const cue = { start: 0.5, end: 2, text: '我们来到了会尝', correctedText: '我们来到了会场' };
  const plain = { id: 'plain', sourceId: 'interview', inPoint: 0, outPoint: 1 };
  const quote = { id: 'quote', sourceId: 'interview', inPoint: 1, outPoint: 2.5, speed: 2, transcriptCue: cue };
  const cuts = [plain, quote];
  const manual = [{ start: 0.2, end: 0.45, text: '旧工程字幕' }];
  assert.deepEqual(transcriptCaptions(buildOffsets(cuts)), [{
    clipId: 'quote', start: 1, end: 1.5, originalText: cue.text, clipped: true, text: cue.correctedText,
  }]);
  assert.deepEqual(transcriptCaptions(buildOffsets([quote, plain])).map(({ start, end }) => [start, end]), [[0, 0.5]]);
  const split = [{ ...quote, outPoint: 1.5 }, { ...quote, id: 'right', inPoint: 1.5 }];
  assert.deepEqual(transcriptCaptions(buildOffsets(split)).map(({ start, end }) => [start, end]), [[0, 0.25], [0.25, 0.5]]);
  assert.deepEqual(transcriptCaptions(buildOffsets([{ ...quote, inPoint: 2.1 }])), []);
  const overlap = videoCaptionSegments([{ start: 0.5, end: 1.7, text: '时间线标题' }], transcriptCaptions(buildOffsets(cuts)), 1.75);
  assert.deepEqual(overlap.map(({ start, end, text }) => [start, end, text]), [
    [0.5, 1, '时间线标题'], [1, 1.5, cue.correctedText], [1.5, 1.7, '时间线标题'],
  ]);

  const project = JSON.parse(JSON.stringify({
    sources: [{ id: 'interview', assetId: 1, analysis: { transcript: { segments: [cue, { start: 2.6, end: 3, text: '没有选中的原话' }] } } }],
    tracks: [{ id: 'V1', clips: cuts }, { id: 'T1', clips: manual }],
  }));
  await renderProject({
    project,
    assetRows: [{ id: 1, storage_path: input, duration_seconds: 3, has_audio: 0 }],
    outputPath, options,
  });
  const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { encoding: 'utf8', timeout: 10000 });
  assert.match(srt, /00:00:00,200 --> 00:00:00,450\r?\n旧工程字幕/);
  assert.match(srt, /00:00:01,000 --> 00:00:01,500\r?\n我们来到了会场/);
  assert.doesNotMatch(srt, /没有选中的原话|会尝/);
});
