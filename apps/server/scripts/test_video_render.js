const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { renderProject } = require('../lib/video_render');

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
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
