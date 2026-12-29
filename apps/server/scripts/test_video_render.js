const assert = require('node:assert/strict');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { probeVideo, renderProject } = require('../lib/video_render');
const { buildOffsets, previewTransitionOpacity, tailCaptionRange, transcriptCaptions, videoCaptionSegments } = require('../lib/editor_shared/videoTimeline.mjs');
const { layoutHardCaptions } = require('../lib/video_caption_layout');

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

test('preview fade weights follow FFmpeg black and white xfade curves across 350 ms', () => {
  const input = color => `color=c=${color}:s=16x16:r=1000:d=0.8,format=gbrp`;
  for (const [transition, effect, solidColor] of [['fade', 'fadeblack', 0], ['flash', 'fadewhite', 255]]) {
    const pixels = execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', input('red'), '-f', 'lavfi', '-i', input('blue'),
      '-filter_complex', `[0:v][1:v]xfade=transition=${effect}:offset=0.100:duration=0.350,crop=2:2:6:6`,
      '-frames:v', '451', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ], { timeout: 10000 });
    for (const ms of [0, 18, 35, 53, 70, 105, 140, 175, 245, 315, 350]) {
      const { incoming, solid } = previewTransitionOpacity(transition, ms / 350);
      const expected = [255, 0, 0].map((value, channel) =>
        (value * (1 - solid) + solidColor * solid) * (1 - incoming) + (channel === 2 ? 255 * incoming : 0));
      const frame = (100 + ms) * 12;
      const actual = Array.from(pixels.subarray(frame, frame + 3));
      assert.equal(actual.length, 3);
      assert.ok(actual.every((value, channel) => Math.abs(value - expected[channel]) <= 2),
        `${effect} +${ms} ms: FFmpeg ${actual}, preview ${expected.map(Math.round)}`);
    }
  }
});


function solidAsset(dir, id, color, frequency) {
  const storagePath = path.join(dir, id + '.mkv');
  const args = ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=320x320:r=25:d=2'];
  if (frequency) args.push('-f', 'lavfi', '-i', 'sine=frequency=' + frequency + ':sample_rate=48000:duration=2', '-c:a', 'pcm_s16le');
  execFileSync(ffmpeg, [...args, '-c:v', 'libx264', '-preset', 'ultrafast', storagePath], { timeout: 10000 });
  return { id, storage_path: storagePath, duration_seconds: 2, has_audio: Number(Boolean(frequency)) };
}

function renderPixels(file) {
  return execFileSync(ffmpeg, [
    '-v', 'error', '-i', file, '-map', '0:v:0', '-vf', 'crop=8:8:10:10', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { timeout: 10000 });
}

test('off-grid hard cuts keep the final picture, speech, A1 and subtitles on one timeline', async t => {
  const dir = workDir(t);
  const assetRows = [
    solidAsset(dir, 'red', 'red'), solidAsset(dir, 'blue', 'blue'), solidAsset(dir, 'voice', 'lime', 790),
  ];
  const clips = Array.from({ length: 12 }, (_, index) => ({
    assetId: index % 2 ? 'blue' : 'red', inPoint: 0.015, outPoint: 0.27,
  }));
  clips.push({
    assetId: 'voice', inPoint: 0.2, outPoint: 1.2,
    transcriptCue: { start: 0.2, end: 0.65, text: '最后一段旁白' },
  });
  const outputPath = path.join(dir, 'aligned.mp4');
  await renderProject({
    project: {
      clips, audioClips: [{ assetId: 'voice', inPoint: 0, outPoint: 0.28, timelineStart: 1.5, volume: 0.6 }],
      captions: [{ at: 4, end: 4.06, text: '片尾字幕' }],
    },
    assetRows, outputPath, options,
  });
  const video = renderPixels(outputPath);
  const frameBytes = 8 * 8 * 3;
  assert.equal(video.length / frameBytes, 102, '4.06 seconds occupies 102 frames at 25 fps');
  const pixel = frame => Array.from(video.subarray(frame * frameBytes, frame * frameBytes + 3));
  for (const [index, { start, end }] of buildOffsets(clips).entries()) {
    const channel = index === clips.length - 1 ? 1 : index % 2 ? 2 : 0;
    for (let frame = Math.ceil(start * 25 - 1e-7); frame < Math.ceil(end * 25 - 1e-7); frame++) {
      assert.ok(pixel(frame)[channel] > 235, 'wrong shot on frame ' + frame);
    }
  }
  const samples = execFileSync(ffmpeg, [
    '-v', 'error', '-i', outputPath, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1',
  ], { timeout: 10000 });
  assert.ok(peakBetween(samples, 1.52, 1.65) > 1000, 'A1 starts at its scheduled position');
  assert.ok(peakBetween(samples, 3.01, 3.04) < 500, 'last shot audio has not started');
  assert.ok(peakBetween(samples, 3.08, 3.15) > 1000, 'last shot audio has started');
  const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { encoding: 'utf8', timeout: 10000 });
  assert.match(srt, /00:00:03,060 --> 00:00:03,510\r?\n最后一段旁白/);
  assert.match(srt, /00:00:04,000 --> 00:00:04,060\r?\n片尾字幕/);
});

test('cuts shorter than a frame do not shift later frames or a following transition', async t => {
  const dir = workDir(t);
  const assetRows = [
    solidAsset(dir, 'red', 'red'), solidAsset(dir, 'blue', 'blue'), solidAsset(dir, 'green', 'lime'),
  ];
  const clips = [
    { assetId: 'red', inPoint: 0.021, outPoint: 0.122, speed: 4 },
    { assetId: 'blue', inPoint: 0.021, outPoint: 0.122, speed: 4 },
    { assetId: 'green', inPoint: 0.021, outPoint: 0.122, speed: 4 },
    { assetId: 'blue', inPoint: 0, outPoint: 0.42 },
    { assetId: 'green', inPoint: 0, outPoint: 0.4, transition: 'dissolve' },
  ];
  const outputPath = path.join(dir, 'subframe.mp4');
  const fps = 12;
  await renderProject({ project: { clips }, assetRows, outputPath, options: { ...options, fps } });
  const video = renderPixels(outputPath);
  const frameBytes = 8 * 8 * 3;
  const { end } = buildOffsets(clips).at(-1);
  assert.equal(video.length / frameBytes, Math.ceil(end * fps));
  assert.ok(video[0] > 235 && video[1] < 20, 'frame zero uses the first clip');
  assert.ok(video[frameBytes + 2] > 235 && video[frameBytes + 1] < 20, 'the next frame uses the fourth clip');
  assert.ok(video.at(-2) > 235 && video.at(-1) < 20, 'the last frame uses the final clip');
});

test('hard cuts around chained dissolves preserve single frames and MP4 timing through the tail', async t => {
  const dir = workDir(t);
  const assetRows = [solidAsset(dir, 'red', 'red'), solidAsset(dir, 'blue', 'blue')];
  const singleBlue = { assetId: 'blue', inPoint: 0, outPoint: 0.08, speed: 2 };
  const clips = [
    { assetId: 'red', inPoint: 0, outPoint: 0.23 },
    { assetId: 'blue', inPoint: 0, outPoint: 0.17 },
    { assetId: 'red', inPoint: 0, outPoint: 0.64 },
    { assetId: 'blue', inPoint: 0, outPoint: 0.64, transition: 'dissolve' },
    { assetId: 'red', inPoint: 0, outPoint: 0.64, transition: 'dissolve' },
    singleBlue, { assetId: 'red', inPoint: 0, outPoint: 0.2 }, singleBlue,
  ];
  const outputPath = path.join(dir, 'cuts-and-dissolves.mp4');
  await renderProject({ project: { clips }, assetRows, outputPath, options });
  const { streams, packets } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate:packet=duration_time',
    '-of', 'json', outputPath,
  ], { encoding: 'utf8', timeout: 10000 }));
  assert.equal(streams[0].avg_frame_rate, '25/1');
  assert.equal(packets.length, 49);
  assert.equal(Number(packets.at(-1).duration_time), 0.04);

  // The two 8-frame dissolves meet at frame 26. The last two blue shots last one frame each.
  const video = renderPixels(outputPath);
  const frameBytes = 8 * 8 * 3;
  assert.equal(video.length / frameBytes, 49);
  for (const [frame, blue] of [[5, 0], [6, 255], [9, 255], [10, 0], [22, 128], [26, 255], [30, 128],
    [41, 0], [42, 255], [43, 0], [47, 0], [48, 255]]) {
    const rgb = video.subarray(frame * frameBytes, frame * frameBytes + 3);
    const expected = [255 - blue, 0, blue];
    assert.ok(rgb.every((value, i) => Math.abs(value - expected[i]) < 7),
      `frame ${frame}: got ${Array.from(rgb)}, expected ${expected}`);
  }
});

test('exported dissolve blends every pixel with the preview opacity after an off-grid cut', async t => {
  const dir = workDir(t);
  const assetRows = [solidAsset(dir, 'red', 'red'), solidAsset(dir, 'blue', 'blue')];
  const clips = [
    { kind: 'blank', duration: 0.25 },
    { assetId: 'red', inPoint: 0, outPoint: 0.8 },
    { assetId: 'blue', inPoint: 0, outPoint: 0.8, transition: 'dissolve' },
  ];
  const outputPath = path.join(dir, 'dissolve.mp4');
  await renderProject({ project: { clips }, assetRows, outputPath, options });
  const video = renderPixels(outputPath);
  const frameBytes = 8 * 8 * 3;
  const { start, overlap, end } = buildOffsets(clips).at(-1);
  assert.equal(video.length / frameBytes, Math.ceil(end * 25 - 1e-7));
  for (const frame of [18, 21, 25]) {
    const { incoming } = previewTransitionOpacity('dissolve', (frame / 25 - start) / overlap);
    const expected = [255 * (1 - incoming), 0, 255 * incoming];
    const pixels = video.subarray(frame * frameBytes, (frame + 1) * frameBytes);
    assert.equal(pixels.length, frameBytes);
    assert.ok(pixels.every((value, index) => Math.abs(value - expected[index % 3]) < 7),
      'frame ' + frame + ': got ' + Array.from(pixels.subarray(0, 3)) + ', expected ' + expected);
  }
});

test('overlapping manual captions render the same single-cue intervals as preview', async t => {
  const outputPath = path.join(workDir(t), 'overlap.mp4');
  const captions = [
    { start: 0.2, end: 1.5, text: '第一段' },
    { start: 0.8, end: 1.2, text: '被覆盖的段落' },
    { start: 1.2, end: 1.8, text: '部分重叠段落' },
  ];
  const segments = videoCaptionSegments(captions, [], 2);
  assert.deepEqual(segments.map(({ start, end, text }) => [start, end, text]), [
    [0.2, 1.5, '第一段'], [1.5, 1.8, '部分重叠段落'],
  ]);
  await renderProject({ project: { clips: [{ kind: 'blank', outPoint: 2 }], captions }, assetRows: [], outputPath, options });
  const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { encoding: 'utf8', timeout: 10000 });
  assert.match(srt, /00:00:00,200 --> 00:00:01,500\r?\n第一段/);
  assert.match(srt, /00:00:01,500 --> 00:00:01,800\r?\n部分重叠段落/);
  assert.doesNotMatch(srt, /被覆盖的段落/);
});

test('portrait MP4 keeps a long title and a legacy rounded tail caption in its original text track', async t => {
  const outputPath = path.join(workDir(t), 'long-title.mp4');
  const title = '现场标题与完整正文'.repeat(18) + 'ICAIS2026InternationalConferenceOnAppliedIntelligentSystems';
  const captions = [
    { at: 0, end: 1.5, text: title },
    { at: 3, duration: 3.5, text: '片尾字幕原文' },
  ];
  const duration = 3.003;
  assert.deepEqual(tailCaptionRange(3, 2.8), { start: 2.8, end: 3 });
  assert.equal(tailCaptionRange(3, 2.88), null);
  assert.deepEqual(tailCaptionRange(0.08), { start: 0, end: 0.08 });
  const result = await renderProject({ project: { aspectRatio: '9:16', clips: [{ kind: 'blank', outPoint: duration }], captions },
    assetRows: [], outputPath, options: { ...options, height: 568, burnCaptions: true } });
  assert.equal(result.captionsBurned, false);
  assert.match(result.captionWarning, /字幕超出烧录安全区.*已保留完整可选字幕轨/);
  const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { encoding: 'utf8', timeout: 10000 });
  assert.ok(srt.includes(title));
  assert.match(srt, /00:00:00,000 --> 00:00:01,500/);
  assert.match(srt, /00:00:01,503 --> 00:00:03,003\r?\n片尾字幕原文/);
  assert.equal(captions[1].at, 3, 'legacy draft timing is not overwritten');

  const covered = await renderProject({
    project: { clips: [{ kind: 'blank', outPoint: duration }],
      captions: [{ at: 0, end: duration, text: '整段字幕' }, captions[1]] },
    assetRows: [], outputPath: path.join(path.dirname(outputPath), 'covered.mp4'), options,
  });
  assert.match(covered.captionWarning, /片尾字幕被其他字幕覆盖，原文仍在工程/);
});

test('burn layout fits a title with long tokens without changing the selectable text', () => {
  const text = '现场标题ICAIS2026InternationalConference';
  const segments = [{ start: 0, end: 1.5, text }];
  const layout = layoutHardCaptions(segments, { width: 1080, height: 1920 });
  assert.ok(layout.fontSize <= 17);
  assert.ok(layout.segments[0].text.includes('\n'));
  assert.equal(layout.segments[0].text.replaceAll('\n', ''), text);
  assert.equal(segments[0].text, text);
  assert.equal(layoutHardCaptions([{ text: text.repeat(10) }], { width: 1080, height: 1920 }), null);
});

test('burn layout never inserts a whitespace-only SRT separator inside a cue', () => {
  for (const text of ['一二三四五六 \n下一行', '一二三四五六      下一行']) {
    const segments = [{ start: 0, end: 1, text }];
    const layout = layoutHardCaptions(segments, { width: 1080, height: 1920 });
    assert.equal(layout.segments[0].text, '一二三四五六\n下一行');
    assert.equal(segments[0].text, text);
  }
});

test('portrait title burning keeps its pixels in the safe area when dependencies are available', async t => {
  const outputPath = path.join(workDir(t), 'wrapped-title.mp4');
  const text = '开场标题ICAIS2026Report现场活动记录汇总';
  const result = await renderProject({
    project: { clips: [{ kind: 'blank', outPoint: 2 }], captions: [{ at: 0, end: 1.5, text }] },
    assetRows: [], outputPath, options: { ...options, height: 568, burnCaptions: true },
  });
  const srt = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { encoding: 'utf8', timeout: 10000 });
  assert.ok(srt.includes(text));
  if (!result.captionsBurned) {
    assert.notEqual(process.env.MAMAGE_REQUIRE_LIBASS_TEST, '1', result.captionWarning);
    assert.match(result.captionWarning, /缺少.*已保留可选字幕轨/);
    return;
  }
  const pixels = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.5', '-i', outputPath, '-map', '0:v:0',
    '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { timeout: 10000 });
  const width = 320, height = 568;
  const bright = [];
  for (let index = 0; index < pixels.length; index++) {
    if (pixels[index] > 128) bright.push([index % width, Math.floor(index / width)]);
  }
  assert.ok(bright.length > 150);
  assert.ok(bright.every(([x, y]) => width * 0.1 <= x && x < width * 0.9 && height * 0.07 <= y && y < height * 0.92));
});

test('export keeps a silent gallery picture from an old draft with an invalid A1 clip', async t => {
  const dir = workDir(t);
  const input = path.join(dir, 'silent-gallery.mp4');
  const outputPath = path.join(dir, 'gallery-export.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=128x72:d=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', input], { timeout: 10000 });
  const params = {
    project: {
      clips: [{ sourceId: 'gallery', inPoint: 0, outPoint: 1 }],
      audioClips: [{ sourceId: 'gallery', inPoint: 0, outPoint: 1 }],
    },
    assetRows: [{ id: 'gallery', storage_path: input, duration_seconds: 1, has_audio: 0, source_kind: 'production' }],
    outputPath, options,
  };
  const result = await renderProject(params);
  assert.equal(result.silentGalleryAudioClips, 1);
  assert.equal(params.project.audioClips.length, 1, 'render does not change the old draft');
  assert.equal((await probeVideo(outputPath)).duration, 1);
  const pixel = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:v:0',
    '-vf', 'crop=2:2:159:159', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 10000 });
  assert.ok(pixel[1] > pixel[0] + 80 && pixel[1] > pixel[2] + 80, 'the original green picture remains');
  await assert.rejects(renderProject({ ...params, assetRows: [{ ...params.assetRows[0], source_kind: undefined }] }), /没有音轨/);
});

test('main and A1 audio keep a late source start after trimming, speed and timeline placement', async t => {
  const dir = workDir(t);
  const input = path.join(dir, 'delayed-audio.mkv');
  const outputPath = path.join(dir, 'delayed.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=360x640:r=25:d=2',
    '-itsoffset', '0.6', '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', input], { timeout: 10000 });

  await renderProject({
    project: {
      clips: [{ assetId: 1, inPoint: 0.2, outPoint: 1.8, speed: 2 }, { kind: 'blank', outPoint: 1.8 }],
      audioClips: [{ assetId: 1, inPoint: 0.2, outPoint: 1.8, timelineStart: 1, volume: 1 }],
    },
    assetRows: [{ id: 1, storage_path: input, duration_seconds: 2, has_audio: 1 }], outputPath, options,
  });
  const samples = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:a:0',
    '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'], { timeout: 10000 });
  assert.ok(peakBetween(samples, 0.04, 0.16) < 500, 'sped-up original stays silent before 0.2s');
  assert.ok(peakBetween(samples, 0.25, 0.4) > 1000, 'original starts after the speed-adjusted delay');
  assert.ok(peakBetween(samples, 1.05, 1.35) < 500, 'A1 keeps the gap after placement at 1s');
  assert.ok(peakBetween(samples, 1.45, 1.65) > 1000, 'A1 starts after the remaining source delay');
});

test('bounded probes distinguish direct-upload Opus and truly silent video', async t => {
  const dir = workDir(t);
  for (const hasAudio of [true, false]) {
    const file = path.join(dir, `direct-${hasAudio}.webm`);
    const audio = hasAudio ? ['-f', 'lavfi', '-i', 'sine=d=0.5', '-c:a', 'libopus'] : [];
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:d=0.5',
      ...audio, '-c:v', 'libvpx-vp9', file], { timeout: 10000 });
    const metadata = await probeVideo(file, { timeout: 8000 });
    assert.equal(metadata.hasAudio, hasAudio);
    assert.equal(metadata.width, 64);
  }
});

test('optional Chinese hard captions preserve the selectable stream and report a soft-only fallback', async t => {
  const dir = workDir(t);
  const width = 320;
  const frameSize = width * width;
  const request = {
    project: { clips: [{ kind: 'blank', outPoint: 1.4 }], captions: [
      { start: 0.24, end: 0.56, text: '井' },
      { start: 0.8, end: 1.16, text: '田' },
    ] },
    assetRows: [], options,
  };
  const soft = path.join(dir, 'soft.mp4');
  const hard = path.join(dir, 'hard.mp4');
  await renderProject({ ...request, outputPath: soft });
  const result = await renderProject({ ...request, outputPath: hard, options: { ...options, burnCaptions: true } });
  const view = (file, args) => execFileSync(ffmpeg, ['-v', 'error', '-i', file, ...args],
    { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  const frames = file => view(file, ['-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']);
  const srt = file => view(file, ['-map', '0:s:0', '-f', 'srt', 'pipe:1']).toString();
  assert.match(srt(hard), /00:00:00,240 --> 00:00:00,560\r?\n井/);
  assert.match(srt(hard), /00:00:00,800 --> 00:00:01,160\r?\n田/);
  assert.equal(srt(hard), srt(soft));
  if (result.captionsBurned) {
    assert.equal(result.captionWarning, undefined);
    const pixels = frames(hard);
    assert.equal(pixels.length, 35 * frameSize);
    const frame = index => pixels.subarray(index * frameSize, (index + 1) * frameSize);
    const intervals = [];
    let activeSince;
    for (let index = 0; index < 35; index++) {
      const visible = frame(index).filter(value => value > 128).length > 25;
      if (visible && activeSince === undefined) activeSince = index;
      if (!visible && activeSince !== undefined) {
        intervals.push([activeSince, index]);
        activeSince = undefined;
      }
    }
    assert.equal(activeSince, undefined, 'the last frame must be free of subtitles');
    assert.equal(intervals.length, 2);
    const expected = [[6, 14], [20, 29]];
    intervals.forEach(([start, end], index) => {
      const [startFrame, endFrame] = expected[index];
      assert.ok(startFrame <= start && start <= startFrame + 1, `caption starts at frame ${start}`);
      assert.ok(endFrame <= end && end <= endFrame + 1, `caption ends at frame ${end}`);
    });
    t.diagnostic(`Visible subtitle intervals: ${intervals.map(([start, end]) => `[${start / 25}, ${end / 25})s`).join(', ')}`);
    const firstGlyph = frame(8);
    const secondGlyph = frame(22);
    const differentPixels = firstGlyph.filter((value, index) => (value > 128) !== (secondGlyph[index] > 128)).length;
    assert.ok(differentPixels > 25, 'the two Han characters render distinct glyph silhouettes');
  } else {
    assert.notEqual(process.env.MAMAGE_REQUIRE_LIBASS_TEST, '1', result.captionWarning);
    assert.match(result.captionWarning, /缺少.*已保留可选字幕轨/);
    assert.ok(frames(hard).equals(frames(soft)));
    t.diagnostic(result.captionWarning);
  }
});

test('a libass-capable export with only Latin glyphs degrades to a Chinese selectable stream', async t => {
  const dir = workDir(t);
  const nativeFilters = execFileSync(ffmpeg, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 10000 });
  const actualLibass = /^\s*\S+\s+subtitles\s+V->V/m.test(nativeFilters);
  let latinFont;
  try {
    latinFont = execFileSync('fc-match', ['-f', '%{file}', 'Liberation Mono,Menlo,DejaVu Sans Mono:lang=en'],
      { encoding: 'utf8', timeout: 5000 }).trim();
  } catch { /* The default test environment can run without fontconfig. */ }
  if (!latinFont) {
    assert.notEqual(process.env.MAMAGE_REQUIRE_LIBASS_TEST, '1', 'fontconfig and a Latin test font are required');
    return t.skip('fontconfig or Latin fixture font unavailable');
  }
  const fonts = path.join(dir, 'fonts');
  fs.mkdirSync(fonts);
  fs.symlinkSync(latinFont, path.join(fonts, path.basename(latinFont)));
  const config = path.join(dir, 'fonts.conf');
  fs.writeFileSync(config, `<?xml version="1.0"?><fontconfig><dir>${fonts}</dir><cachedir>${dir}/font-cache</cachedir></fontconfig>`);
  const env = { ...process.env, FONTCONFIG_FILE: config };
  const list = charset => execFileSync('fc-list', ['-f', '%{family[0]}\n', `:charset=${charset}`],
    { encoding: 'utf8', timeout: 5000, env }).trim();
  assert.ok(list('41'), 'the isolated configuration has a Latin font');
  assert.equal(list('73b0'), '', 'the configured font is missing 现');
  if (actualLibass) {
    env.FFMPEG_PATH = ffmpeg;
  } else {
    assert.notEqual(process.env.MAMAGE_REQUIRE_LIBASS_TEST, '1', 'the FFmpeg build must provide libass');
    const wrapper = path.join(dir, 'ffmpeg-fixture');
    // Keep the font fallback test active with ordinary FFmpeg builds that lack libass.
    fs.writeFileSync(wrapper, '#!/bin/sh\nif [ "$2" = "-filters" ]; then\n  printf " .. subtitles V->V Add subtitles\\n"\nelse\n  exec "$TEST_REAL_FFMPEG" "$@"\nfi\n', { mode: 0o700 });
    env.FFMPEG_PATH = wrapper;
    env.TEST_REAL_FFMPEG = ffmpeg;
  }
  const outputPath = path.join(dir, 'captions.mp4');
  const params = {
    project: { clips: [{ kind: 'blank', outPoint: 1 }], captions: [{ start: 0.1, end: 0.8, text: '现场采访' }] },
    assetRows: [], outputPath, options: { ...options, burnCaptions: true },
  };
  const { stdout } = await promisify(execFile)(process.execPath, ['-e',
    'require(process.argv[1]).renderProject(JSON.parse(process.argv[2])).then(result => console.log(JSON.stringify(result)))',
    require.resolve('../lib/video_render'), JSON.stringify(params)], {
    timeout: 10000, env,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.captionsBurned, false);
  assert.match(result.captionWarning, /缺少可用字幕字体或中文字形/);
  const text = execFileSync(ffmpeg, ['-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', 'pipe:1'],
    { timeout: 10000 }).toString();
  assert.match(text, /现场采访/);
  const frame = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.35', '-i', outputPath, '-map', '0:v:0',
    '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { timeout: 10000 });
  assert.equal(frame.length, 320 * 320);
  assert.ok(!frame.some(value => value > 128), 'the video must not contain missing-glyph boxes');
});

function shortAudioAsset(dir) {
  const input = path.join(dir, 'short-audio.mkv');
  execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x320:r=25:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', input,
  ], { timeout: 10000 });
  return { id: 1, storage_path: input, duration_seconds: 2, has_audio: 1 };
}

test('export keeps later clips and background audio aligned when the source audio ends early', async t => {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'output.mp4');
  const firstClip = { assetId: 1, inPoint: 0, outPoint: 1 };
  await renderProject({
    project: {
      clips: [firstClip, { assetId: 1, inPoint: 1, outPoint: 2 }, firstClip],
      audioClips: [{ assetId: 1, inPoint: 0, outPoint: 0.25, timelineStart: 1.5, volume: 1 }],
    },
    assetRows: [shortAudioAsset(dir)],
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

test('consecutive cuts beyond the source audio retain their full audio stream duration', async t => {
  const dir = workDir(t);
  const outputPath = path.join(dir, 'silent-cuts.mp4');
  const silent = { assetId: 1, inPoint: 1, outPoint: 2 };
  await renderProject({
    project: { clips: [silent, silent, { assetId: 1, inPoint: 0, outPoint: 1 }] },
    assetRows: [shortAudioAsset(dir)], outputPath, options,
  });
  // A raw PCM decode can return all samples even when the MP4 timestamps collapse.
  const duration = Number(execFileSync(ffprobe, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', outputPath,
  ], { encoding: 'utf8', timeout: 10000 }));
  assert.ok(Math.abs(duration - 3) < 0.025, `expected a 3s audio stream, got ${duration}s`);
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
