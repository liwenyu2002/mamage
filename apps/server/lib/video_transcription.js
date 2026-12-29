const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FFMPEG_PATH = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const DEFAULT_WHISPER_ROOT = path.join(os.homedir(), 'whisper.cpp');
const DEFAULT_WHISPER_CLI = path.join(DEFAULT_WHISPER_ROOT, 'build', 'bin', 'whisper-cli');
const DEFAULT_WHISPER_MODEL = path.join(DEFAULT_WHISPER_ROOT, 'models', 'ggml-large-v3-q5_0.bin');

function boundedNumber(input, fallback, minimum, maximum) {
  const value = Number(input);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, value));
}

function rounded(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function transcriptConfig(env = process.env) {
  const cli = env.VIDEO_TRANSCRIPT_WHISPER_CLI || DEFAULT_WHISPER_CLI;
  const model = env.VIDEO_TRANSCRIPT_MODEL_PATH || DEFAULT_WHISPER_MODEL;
  const enabled = String(env.VIDEO_TRANSCRIPT_ENABLED || '1') !== '0';
  return {
    enabled,
    serviceURL: String(env.VIDEO_TRANSCRIPT_SERVICE_URL || '').replace(/\/+$/, ''),
    serviceToken: env.VIDEO_TRANSCRIPT_SERVICE_TOKEN || '',
    cli,
    model,
    language: String(env.VIDEO_TRANSCRIPT_LANGUAGE || 'zh').trim() || 'zh',
    threads: Math.round(boundedNumber(env.VIDEO_TRANSCRIPT_THREADS, 4, 1, 12)),
    maxSeconds: boundedNumber(env.VIDEO_TRANSCRIPT_MAX_SECONDS, 7200, 30, 6 * 60 * 60),
    prompt: String(env.VIDEO_TRANSCRIPT_PROMPT || '中关村学院，北京大学，团代会，校园融媒体，学生工作').trim(),
  };
}

function isTranscriptAvailable(config = transcriptConfig()) {
  if (!config.enabled) return false;
  if (config.serviceURL) return config.serviceToken.length >= 32;
  try {
    fs.accessSync(config.cli, fs.constants.X_OK);
    fs.accessSync(config.model, fs.constants.R_OK);
    return fs.statSync(config.cli).isFile() && fs.statSync(config.model).isFile();
  } catch { return false; }
}

async function requestRemoteTranscript(audioPath, config, timeoutMs) {
  const body = fs.createReadStream(audioPath);
  try {
    const response = await fetch(`${config.serviceURL}/transcribe`, {
      method: 'POST', body, duplex: 'half', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'audio/wav', 'Content-Length': String((await fs.promises.stat(audioPath)).size),
        Authorization: `Bearer ${config.serviceToken}`, 'X-MaMage-Language': config.language },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`remote transcription HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > 16 * 1024 * 1024) throw new Error('remote transcription response too large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(payload.transcription)) throw new Error('invalid remote transcription response');
    return payload;
  } finally { body.destroy(); }
}

function commandError(label, code, signal, stderr, timedOut) {
  const suffix = timedOut || signal ? `（${signal || 'timeout'}）` : `（${code}）`;
  return new Error(`${label}失败${suffix}${stderr ? `：${stderr.slice(-700)}` : ''}`);
}

function runCommand(command, args, options = {}) {
  const timeoutMs = Math.max(15000, Number(options.timeoutMs) || 120000);
  const label = options.label || path.basename(command);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-1024 * 1024); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(commandError(label, code, signal, stderr, timedOut));
    });
  });
}

function parseOffset(value) {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number / 1000 : null;
}

function parseWhisperTimestamp(value) {
  const matched = String(value || '').trim().match(/^(\d+):(\d{2}):(\d{2})(?:[,.](\d{1,3}))?$/);
  if (!matched) return null;
  const hours = Number(matched[1]) || 0;
  const minutes = Number(matched[2]) || 0;
  const seconds = Number(matched[3]) || 0;
  const milliseconds = Number(String(matched[4] || '').padEnd(3, '0')) || 0;
  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

function cleanTranscriptText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:[\s\u200B]|[[（(](?:blank[_\s-]*audio|music|silence|静音)[\]）)])+$/i, '')
    .trim();
}

function whisperResult(payload, duration, fullDuration) {
  if (!Array.isArray(payload?.transcription)) throw new Error('invalid transcription result');
  const segments = [], seen = new Set();
  let truncated = false;
  for (const item of payload.transcription) {
    const fullText = cleanTranscriptText(item?.text);
    if (!fullText) continue;
    const start = rounded(parseOffset(item.offsets?.from) ?? parseWhisperTimestamp(item.timestamps?.from) ?? 0);
    if (start >= duration) continue;
    const to = parseOffset(item.offsets?.to) ?? parseWhisperTimestamp(item.timestamps?.to);
    const end = rounded(Math.min(duration, to ?? start));
    // Keep untimed text for search, but skip explicitly empty intervals.
    if (to !== null && end <= start) continue;
    const text = fullText.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
    if (text.length < fullText.length) truncated = true;
    const key = `${start}|${end}|${text}`;
    if (seen.has(key)) continue;
    if (segments.length >= 4000) { truncated = true; break; }
    segments.push({ start, end, text });
    seen.add(key);
  }
  const joined = segments.map(item => item.text).join('\n');
  const text = joined.slice(0, 300000).replace(/[\uD800-\uDBFF]$/, '');
  const complete = duration >= fullDuration && !truncated;
  return {
    status: complete ? (segments.length ? 'done' : 'no-speech') : 'partial',
    segments, text, indexTruncated: text.length < joined.length,
    coverage: { start: 0, end: rounded(duration), duration: rounded(duration), complete, truncated },
  };
}

function transcriptionTimeoutMs(duration) {
  const configured = Number(process.env.VIDEO_TRANSCRIPT_TIMEOUT_MS);
  if (Number.isFinite(configured)) return Math.max(120000, Math.min(4 * 60 * 60 * 1000, configured));
  return Math.max(180000, Math.min(4 * 60 * 60 * 1000, 180000 + Math.ceil(Math.max(0, duration) * 2200)));
}

async function removeIfExists(target) {
  if (!target) return;
  await fs.promises.rm(target, { force: true }).catch(() => null);
}

/**
 * Transcribe a video's first audio stream locally. Failures intentionally return
 * structured status instead of throwing: visual semantics remain useful even
 * when a source has no speech or the ASR runtime is temporarily unavailable.
 */
async function transcribeVideoAudio(input, duration = 0, options = {}) {
  const config = transcriptConfig();
  const fullDuration = Math.max(0, Number(duration) || 0);
  if (!config.enabled || options.enabled === false) return { status: 'disabled', segments: [], text: '' };
  if (!isTranscriptAvailable(config)) {
    return {
      status: 'unavailable',
      provider: 'whisper.cpp',
      model: path.basename(config.model),
      segments: [],
      text: '',
      reason: 'runtime-unavailable', error: 'local whisper runtime unavailable',
    };
  }
  if (fullDuration <= 0) return { status: 'unavailable', segments: [], text: '', reason: 'duration-unavailable', error: 'video duration unavailable' };

  const coverageDuration = Math.min(fullDuration, config.maxSeconds);
  const ownsWorkDir = !options.workDir;
  const workDir = options.workDir || await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mamage-video-transcript-'));
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const audioPath = path.join(workDir, `audio-${id}.wav`);
  const outputBase = path.join(workDir, `transcript-${id}`);
  const outputJsonPath = `${outputBase}.json`;
  try {
    await fs.promises.mkdir(workDir, { recursive: true });
    await runCommand(FFMPEG_PATH, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', input,
      '-t', String(rounded(coverageDuration)),
      // WAV has no source timestamps. Preserve leading silence so cues match the clip clock.
      '-map', '0:a:0', '-vn', '-af', 'aresample=16000:async=1:first_pts=0', '-ac', '1', '-c:a', 'pcm_s16le',
      audioPath,
    ], { label: '提取视频音轨', timeoutMs: transcriptionTimeoutMs(Math.min(coverageDuration, 900)) });
    let payload;
    if (config.serviceURL) {
      payload = await requestRemoteTranscript(audioPath, config, transcriptionTimeoutMs(coverageDuration));
    } else {
      await runCommand(config.cli, [
      '-m', config.model,
      '-f', audioPath,
      '-l', config.language,
      '-t', String(config.threads),
      '-oj',
      '-of', outputBase,
      '-np',
      ...(config.prompt ? ['--prompt', config.prompt] : []),
      ], { label: '本地声音转写', timeoutMs: transcriptionTimeoutMs(coverageDuration) });
      payload = JSON.parse(await fs.promises.readFile(outputJsonPath, 'utf8'));
    }
    return {
      ...whisperResult(payload, coverageDuration, fullDuration),
      provider: 'whisper.cpp',
      model: path.basename(config.model),
      language: config.language,
      generatedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: 'failed',
      provider: 'whisper.cpp',
      model: path.basename(config.model),
      segments: [],
      text: '',
      error: String(error && error.message ? error.message : error).slice(0, 500),
      coverage: {
        start: 0,
        end: 0,
        duration: 0,
        complete: false,
      },
    };
  } finally {
    await Promise.all([removeIfExists(audioPath), removeIfExists(outputJsonPath)]);
    if (ownsWorkDir) await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => null);
  }
}

module.exports = {
  whisperResult,
  isTranscriptAvailable,
  transcriptConfig,
  transcribeVideoAudio,
  requestRemoteTranscript,
};
