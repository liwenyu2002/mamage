const { clamp, trackClips, buildOffsets, clipDuration, normalizeTransition, clipFraming, videoCanvas, videoGain, isCaptionAtTail, tailCaptionRange, transcriptCaptions, videoCaptionSegments, renderLimitMessage } = require('./editor_shared/videoTimeline.mjs');
const { renderSourceAssetId } = require('./editor_shared/videoCut.mjs');
const { layoutHardCaptions } = require('./video_caption_layout');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const ffmpegCommand = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const FFMPEG_PATH = ffmpegCommand.includes('/') ? path.resolve(ffmpegCommand) : ffmpegCommand;
const FFPROBE_PATH = process.env.FFPROBE_PATH || (fs.existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe');

async function probeVideo(filePath, { timeout = 60000 } = {}) {
  const { stdout } = await execFileAsync(FFPROBE_PATH, [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath,
  ], { maxBuffer: 4 * 1024 * 1024, timeout });
  const data = JSON.parse(stdout || '{}');
  const video = (data.streams || []).find((stream) => stream.codec_type === 'video') || {};
  const audio = (data.streams || []).find((stream) => stream.codec_type === 'audio') || null;
  return {
    duration: Number(data.format && data.format.duration) || Number(video.duration) || 0,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    hasAudio: Boolean(audio),
    videoCodec: video.codec_name || null,
    audioCodec: audio && audio.codec_name ? audio.codec_name : null,
    frameRate: video.avg_frame_rate || video.r_frame_rate || null,
  };
}

function atempoChain(speed) {
  let value = clamp(speed || 1, 0.25, 4);
  const filters = [];
  while (value > 2) { filters.push('atempo=2'); value /= 2; }
  while (value < 0.5) { filters.push('atempo=0.5'); value /= 0.5; }
  filters.push(`atempo=${value.toFixed(4)}`);
  return filters.join(',');
}

function trimAudio({ inPoint, outPoint }) {
  const start = inPoint.toFixed(6);
  // Keep the source clock relative to the cut, including silence before its first audio sample.
  return `atrim=start=${start}:end=${outPoint.toFixed(6)},asetpts=PTS-${start}/TB,aresample=48000:async=1:first_pts=0`;
}

const normalizeProjectClips = project => trackClips(project, 'video');

function xfadeTransition(transition) {
  if (transition === 'fade') return 'fadeblack';
  if (transition === 'flash') return 'fadewhite';
  // FFmpeg calls its opacity crossfade "fade". Its "dissolve" switches pixels individually.
  return 'fade';
}

function frameAtOrAfter(time, fps) {
  return Math.ceil(time * fps - 1e-7);
}

const audioSampleAt = time => Math.round(time * 48000);

function framingFilter(clip, { width, height }) {
  const { fit, x, y } = clipFraming(clip);
  const wider = `gte(dar,${width}/${height})`;
  if (fit === 'cover') {
    return `scale=w='if(${wider},2*ceil(${height}*dar/2),${width})':h='if(${wider},${height},2*ceil(${width}/dar/2))',` +
      `setsar=1,crop=${width}:${height}:(iw-ow)*${x}:(ih-oh)*${y}`;
  }
  return `scale=w='if(${wider},${width},max(2,2*floor(${height}*dar/2)))':h='if(${wider},max(2,2*floor(${width}/dar/2)),${height})',` +
    `setsar=1,pad=${width}:${height}:(ow-iw)*${x}:(oh-ih)*${y}:black`;
}

async function buildRenderSpec(project, assetRows, options = {}) {
  const limit = renderLimitMessage(project);
  if (limit) throw new Error(limit);
  const assets = new Map(assetRows.map((row) => [String(row.id), row]));
  const sourceAliases = new Map();
  (Array.isArray(project.sources) ? project.sources : []).forEach((source) => {
    const assetId = renderSourceAssetId(source) || source.id;
    if (assetId !== undefined && assetId !== null) sourceAliases.set(String(source.id), String(assetId));
  });
  const rawClips = normalizeProjectClips(project);
  const clips = [];
  for (const clip of rawClips) {
    if (clip && clip.kind === 'blank') {
      const blankDuration = clipDuration(clip);
      clips.push({
        kind: 'blank', inPoint: 0, outPoint: blankDuration, speed: 1, volume: 0,
        transition: normalizeTransition(clip.transition),
      });
      continue;
    }
    const requestedId = String(clip.assetId || clip.asset_id || sourceAliases.get(String(clip.sourceId)) || clip.sourceId || '');
    const asset = assets.get(requestedId);
    if (!asset?.storage_path || !fs.existsSync(asset.storage_path)) throw new Error('视频片段的素材不可用');
    const duration = Number(asset.duration_seconds) || 0;
    const inPoint = clamp(clip.inPoint !== undefined ? clip.inPoint : clip.start, 0, duration);
    const outPoint = clamp(clip.outPoint !== undefined ? clip.outPoint : clip.end, inPoint, duration);
    if (outPoint - inPoint < 0.08) throw new Error('视频片段在原片中的有效时长不足 0.08 秒');
    clips.push({
      asset,
      framing: clip.framing,
      transcriptCue: clip.transcriptCue,
      inPoint,
      outPoint,
      speed: clamp(clip.speed || 1, 0.25, 4),
      volume: videoGain(clip),
      transition: normalizeTransition(clip.transition),
    });
  }
  if (!clips.length) {
    const error = new Error('工程中没有可渲染的视频片段');
    error.code = 'NO_RENDERABLE_CLIPS';
    throw error;
  }
  let silentGalleryAudioClips = 0;
  const audioClips = trackClips(project, 'audio').flatMap(clip => {
    const requestedId = String(clip.assetId || clip.asset_id || sourceAliases.get(String(clip.sourceId)) || clip.sourceId || '');
    const asset = assets.get(requestedId);
    if (!asset?.storage_path || !fs.existsSync(asset.storage_path)) throw new Error('音频片段的素材不可用');
    if (!Number(asset.has_audio)) {
      // Old drafts may already contain an A1 clip from before gallery audio was verified.
      if (asset.source_kind !== 'production' || asset.has_audio !== 0) throw new Error('选取的素材没有音轨');
      silentGalleryAudioClips++;
      return [];
    }
    const duration = Number(asset.duration_seconds) || 0;
    const inPoint = clamp(clip.inPoint !== undefined ? clip.inPoint : clip.start, 0, duration);
    const outPoint = clamp(clip.outPoint !== undefined ? clip.outPoint : clip.end, inPoint, duration);
    if (outPoint - inPoint < 0.08) throw new Error('音频片段的有效时长不足 0.08 秒');
    return [{ asset, inPoint, outPoint, timelineStart: Math.max(0, Number(clip.timelineStart) || 0), volume: videoGain(clip, 0.35) }];
  });
  return { clips, audioClips, silentGalleryAudioClips, canvas: videoCanvas(project, options) };
}

function srtTime(totalMs) {
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor(totalMs / 60000) % 60;
  const seconds = Math.floor(totalMs / 1000) % 60;
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function captionFileContent(segments) {
  const captions = [];
  for (const segment of segments) {
    const start = Math.round(segment.start * 1000);
    const end = Math.round(segment.end * 1000);
    if (start >= end) continue;
    captions.push(`${captions.length + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${segment.text}\n`);
  }
  return captions.join('\n');
}

async function hardCaptionFilter(content, fontSize) {
  const check = { timeout: 5000, maxBuffer: 4 * 1024 * 1024 };
  const { stdout: filters } = await execFileAsync(FFMPEG_PATH, ['-hide_banner', '-filters'], check).catch(() => ({}));
  if (!/^\s*\S+\s+subtitles\s+V->V/m.test(filters || '')) {
    return { warning: '缺少 FFmpeg libass，已保留可选字幕轨' };
  }
  const required = [...new Set(content.match(/[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu) || [])]
    .map(character => character.codePointAt(0).toString(16));
  // Filter by glyph coverage in fontconfig without returning every installed font's charset.
  const fontArgs = ['-f', '%{family[0]}\n'];
  if (required.length) fontArgs.push(`:charset=${required.join(' ')}`);
  const { stdout: fonts } = await execFileAsync('fc-list', fontArgs, check).catch(() => ({}));
  const family = (fonts || '').split('\n').find(name => /^[\w -]+$/.test(name) && /\w/.test(name));
  if (family) {
    return { filter: `subtitles=filename=burn.srt:force_style='FontName=${family},FontSize=${fontSize},MarginL=46,MarginR=46,MarginV=28,WrapStyle=2'` };
  }
  return { warning: '缺少可用字幕字体或中文字形，已保留可选字幕轨' };
}

async function renderProject({ project, assetRows, outputPath, options = {}, onProgress, signalRef }) {
  const { clips, audioClips, silentGalleryAudioClips, canvas } = await buildRenderSpec(project, assetRows, options);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const args = ['-hide_banner', '-y'];
  clips.forEach((clip) => {
    if (clip.kind === 'blank') {
      const blankDuration = clip.outPoint - clip.inPoint;
      args.push('-f', 'lavfi', '-t', blankDuration.toFixed(3), '-i', `color=c=black:s=${canvas.width}x${canvas.height}:r=${canvas.fps}`);
    } else {
      args.push('-i', path.resolve(clip.asset.storage_path));
    }
  });
  audioClips.forEach((clip) => { args.push('-i', path.resolve(clip.asset.storage_path)); });

  const filters = [];
  const offsets = buildOffsets(clips);
  const frameClock = `settb=AVTB,setpts=round(N/(${canvas.fps}*TB))`;
  const videoParts = [];
  clips.forEach((clip, index) => {
    const { start, end } = offsets[index];
    // Quantize absolute boundaries so short cuts can never accumulate rounding error.
    const startFrame = frameAtOrAfter(start, canvas.fps);
    const endFrame = frameAtOrAfter(end, canvas.fps);
    const frames = endFrame - startFrame;
    if (frames > 0) {
      const sourceStart = clip.inPoint + Math.max(0, startFrame / canvas.fps - start) * clip.speed;
      // Keep the source frame just before the cut available to the CFR sampler.
      // A short decode or a low-frame-rate input can otherwise underfill this slot.
      const sourceClock = clip.kind === 'blank' ? 'setpts=PTS-STARTPTS'
        : `trim=end=${clip.outPoint.toFixed(6)},settb=AVTB,setpts=(PTS-${sourceStart.toFixed(6)}/TB)/${clip.speed.toFixed(4)}`;
      const framing = clip.kind === 'blank' ? 'setsar=1' : framingFilter(clip, canvas);
      filters.push(
        `[${index}:v]${sourceClock},fps=${canvas.fps}:start_time=0:round=up:eof_action=pass,` +
        `tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames},${framing},format=yuv420p,settb=AVTB[v${index}]`
      );
      videoParts.push({ index, startFrame, endFrame });
    }
    const samples = audioSampleAt(end) - audioSampleAt(start);
    if (clip.kind !== 'blank' && Number(clip.asset.has_audio)) {
      // With no samples in the cut, apad emits silence without timestamps.
      // After resampling, one tick is one sample, so N starts each cut at zero.
      filters.push(
        `[${index}:a]${trimAudio(clip)},${atempoChain(clip.speed)},volume=${clip.volume.toFixed(3)},` +
        `apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N[a${index}]`
      );
    } else {
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples}[a${index}]`);
    }
  });

  // Join each run of hard cuts once. Chaining one concat per cut makes early
  // frames pass through every later join, even in a timeline without effects.
  let run = ['v' + videoParts[0].index];
  const joinCuts = label => {
    if (run.length === 1) return run[0];
    // concat infers zero duration for a one-frame input. Rebuild the clock
    // from the absolute frame counts allocated above.
    filters.push(`[${run.join('][')}]concat=n=${run.length}:v=1:a=0,${frameClock}[${label}]`);
    return label;
  };
  for (let slot = 1; slot < videoParts.length; slot++) {
    const { index, startFrame } = videoParts[slot];
    const { start, overlap } = offsets[index];
    const previous = videoParts[slot - 1];
    const canBlend = overlap > 0 && previous.index === index - 1 && startFrame < previous.endFrame;
    if (!canBlend) {
      run.push('v' + index);
      continue;
    }
    let left = joinCuts('cut' + index);
    // FFmpeg 7 drops the frame-rate metadata after setpts. xfade requires
    // two explicit equal rates as well as a shared microsecond time base.
    if (slot > 1) {
      filters.push(`[${left}]fps=${canvas.fps},settb=AVTB[cfr${index}]`);
      left = 'cfr' + index;
    }
    const transition = xfadeTransition(clips[index].transition);
    filters.push(`[${left}][v${index}]xfade=transition=${transition}:duration=${overlap.toFixed(6)}:offset=${start.toFixed(6)},${frameClock}[blend${index}]`);
    run = ['blend' + index];
  }
  const videoLabel = joinCuts('cuts');

  let audioLabel = 'a0';
  const expectedDuration = offsets.at(-1).end;
  for (let index = 1; index < clips.length; index += 1) {
    const { start, overlap } = offsets[index];
    const nextAudioLabel = `ajoin${index}`;
    if (overlap > 0) {
      const samples = audioSampleAt(offsets[index - 1].end) - audioSampleAt(start);
      filters.push(`[${audioLabel}][a${index}]acrossfade=ns=${samples}:c1=tri:c2=tri[${nextAudioLabel}]`);
    } else {
      filters.push(`[${audioLabel}][a${index}]concat=n=2:v=0:a=1[${nextAudioLabel}]`);
    }
    audioLabel = nextAudioLabel;
  }
  filters.push(`[${videoLabel}]null[vbase]`);
  filters.push(`[${audioLabel}]anull[amain]`);
  const mixedInputs = ['[amain]'];
  audioClips.forEach((clip, index) => {
    const inputIndex = clips.length + index;
    const delay = Math.round(clip.timelineStart * 1000);
    filters.push(`[${inputIndex}:a]${trimAudio(clip)},adelay=${delay}:all=1,volume=${clip.volume.toFixed(3)}[bg${index}]`);
    mixedInputs.push(`[bg${index}]`);
  });
  if (mixedInputs.length > 1) filters.push(`${mixedInputs.join('')}amix=inputs=${mixedInputs.length}:duration=first:dropout_transition=2:normalize=0[aout]`);
  else filters.push('[amain]anull[aout]');

  const manualCaptions = trackClips(project, 'caption');
  const captions = videoCaptionSegments(manualCaptions, transcriptCaptions(offsets), expectedDuration);
  const segments = captions.map(segment => ({ ...segment,
    text: String(segment.text).replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n+/g, '\n').trim(),
  }));
  const content = captionFileContent(segments);
  const captionDir = content ? fs.mkdtempSync(path.join(path.resolve(path.dirname(outputPath)), 'captions-')) : null;
  const subtitlePath = captionDir && path.join(captionDir, 'captions.srt');
  const tailStart = tailCaptionRange(expectedDuration)?.start;
  const hiddenTail = manualCaptions.some(caption => isCaptionAtTail(caption.at ?? caption.start, expectedDuration) &&
    String(caption.text || '').trim() && !captions.some(segment => segment.text === caption.text && segment.end > tailStart));
  const captionWarnings = hiddenTail ? ['片尾字幕被其他字幕覆盖，原文仍在工程'] : [];
  let captionsBurned = false;
  try {
    if (subtitlePath) fs.writeFileSync(subtitlePath, content, 'utf8');
    let captionFilter = 'null';
    if (subtitlePath && options.burnCaptions === true) {
      const layout = layoutHardCaptions(segments, canvas);
      if (layout) {
        const result = await hardCaptionFilter(content, layout.fontSize);
        if (result.filter) {
          fs.writeFileSync(path.join(captionDir, 'burn.srt'), captionFileContent(layout.segments), 'utf8');
          captionFilter = result.filter;
          captionsBurned = true;
        } else {
          captionWarnings.push(result.warning);
        }
      } else {
        captionWarnings.push('字幕超出烧录安全区或含复杂标记，已保留完整可选字幕轨');
      }
    }
    if (signalRef?.canceled) throw new Error('渲染已中止');
    const subtitleInputIndex = clips.length + audioClips.length;
    if (subtitlePath) args.push('-f', 'srt', '-i', subtitlePath);
    filters.push(`[vbase]${captionFilter}[vout]`);
    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vout]', '-map', '[aout]',
      // Explicit duration for the last packet also keeps it visible in MP4
      // players when the filter graph no longer advertises its frame rate.
      '-r', String(canvas.fps), '-c:v', 'libx264', '-preset', options.preset || 'veryfast', '-crf', String(clamp(options.crf || 23, 16, 32)),
      '-c:a', 'aac', '-b:a', '192k'
    );
    if (subtitlePath) args.push('-map', `${subtitleInputIndex}:s:0`, '-c:s', 'mov_text', '-metadata:s:s:0', 'language=chi');
    if (captionsBurned) args.push('-disposition:s:0', '0');
    args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', path.resolve(outputPath));

    await new Promise((resolve, reject) => {
      const child = spawn(FFMPEG_PATH, args, { cwd: captionDir || undefined, stdio: ['ignore', 'pipe', 'pipe'] });
      if (signalRef) signalRef.child = child;
      let stderr = '';
      let buffer = '';
      let lastProgress = 0;
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        lines.forEach((line) => {
          const match = line.match(/^out_time_(?:ms|us)=(\d+)/);
          if (!match || !onProgress) return;
          const seconds = Number(match[1]) / 1000000;
          const progress = Math.max(1, Math.min(99, Math.round((seconds / expectedDuration) * 100)));
          if (progress <= lastProgress) return;
          lastProgress = progress;
          onProgress(progress, '正在合成视频');
        });
      });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-12000); });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (signalRef) signalRef.child = null;
        if (code === 0) resolve();
        else reject(new Error(signal ? `渲染已中止（${signal}）` : `FFmpeg 渲染失败（${code}）：${stderr.slice(-3000)}`));
      });
    });
  } finally {
    if (captionDir) await fs.promises.rm(captionDir, { recursive: true, force: true }).catch(() => {});
  }
  return { outputPath, duration: expectedDuration, canvas, captionsBurned,
    captionWarning: captionWarnings.join(' · ') || undefined, silentGalleryAudioClips };
}

module.exports = { probeVideo, renderProject, buildRenderSpec, normalizeProjectClips };
