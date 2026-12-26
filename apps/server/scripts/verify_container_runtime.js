const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const captionGlyphs = ['一', '十', '三'];
const frameWidth = 320;
const frameHeight = 240;

function assertCaptionFrames(frames) {
  // Stroke geometry tolerates antialiasing and H.264 rounding while rejecting replacement glyphs.
  const frameSize = frameWidth * frameHeight;
  assert.equal(frames.length, frameSize * captionGlyphs.length, 'Expected one decoded frame per hard subtitle');
  for (const [index, glyph] of captionGlyphs.entries()) {
    const rows = [];
    const bands = [];
    for (let y = 0; y < frameHeight; y++) {
      let left = frameWidth, right = -1;
      for (let x = 0; x < frameWidth; x++) {
        if (frames[index * frameSize + y * frameWidth + x] < 128) continue;
        left = Math.min(left, x);
        right = x;
      }
      if (right < left) continue;
      if (rows.at(-1)?.y !== y - 1) bands.push([]);
      const row = {y,left,right,width:right-left+1};
      rows.push(row);
      bands.at(-1).push(row);
    }
    assert.ok(rows.length, `Hard subtitle ${glyph} has no visible pixels`);
    const width = Math.max(...rows.map(row => row.right)) - Math.min(...rows.map(row => row.left)) + 1;
    assert.ok(width >= 24, `Hard subtitle ${glyph} is too narrow`);
    if (glyph === '十') {
      const quarter = Math.floor(rows.length / 4);
      const ends = [...rows.slice(0,quarter), ...rows.slice(-quarter)];
      const middle = rows.slice(quarter,-quarter);
      assert.ok(bands.length === 1 && quarter >= 6 && width >= rows.length / 2 && width <= 2 * rows.length &&
        ends.every(row => row.width < width / 2) && middle.some(row => row.width >= width * 0.8),
      'Hard subtitle 十 must have a single cross with narrow ends');
    } else {
      const expectedBands = glyph === '一' ? 1 : 3;
      assert.ok(bands.length === expectedBands && bands.every(band => Math.max(...band.map(row => row.width)) >= 4 * band.length),
        `Hard subtitle ${glyph} must have ${expectedBands} separate horizontal stroke(s)`);
    }
  }
}

function verifyHardSubtitles(dir) {
  const env = {...process.env, HOME:dir, XDG_CACHE_HOME:path.join(dir,'.cache')};
  const options = {cwd:dir,env,timeout:30000};
  const font = 'Noto Sans CJK SC';
  const charset = captionGlyphs.map(glyph => glyph.codePointAt(0).toString(16)).join(' ');
  const families = execFileSync('fc-list', ['-f', '%{family[0]}\n', ':charset=' + charset], {...options,encoding:'utf8'});
  assert.ok(families.split('\n').includes(font), `${font} must cover every smoke subtitle character`);
  const captions = captionGlyphs.map((glyph,index) =>
    `${index+1}\n00:00:0${index},000 --> 00:00:0${index},900\n${glyph}\n`).join('\n');
  fs.writeFileSync(path.join(dir,'captions.srt'), captions);
  const video = path.join(dir,'video.mp4');
  execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-f','lavfi','-i',`color=c=black:s=${frameWidth}x${frameHeight}:r=1`,
    '-vf',`subtitles=filename=captions.srt:force_style='FontName=${font},FontSize=88,Alignment=5,Outline=0,Shadow=0'`,
    '-frames:v',String(captionGlyphs.length),'-c:v','libx264','-pix_fmt','yuv420p',video], options);
  const {streams} = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_streams','-of','json',video], {...options,encoding:'utf8'}));
  assert.deepEqual(streams.map(stream => [stream.codec_type,stream.codec_name,stream.width,stream.height]),
    [['video','h264',frameWidth,frameHeight]], 'Expected an H.264 video with no separate subtitle track');
  const frames = execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-i',video,
    '-map','0:v:0','-pix_fmt','gray','-f','rawvideo','pipe:1'], options);
  assertCaptionFrames(frames);
}

async function main() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.getuid(), 1000);
  assert.equal(fs.existsSync('/app/.env'), false);
  assert.equal(fs.existsSync('/app/uploads'), false);
  assert.equal(fs.existsSync('/app/db/mamage_schema_only.sql'), false);
  assert.ok(fs.existsSync('/app/scripts/migrations/20261013_002_album_desktop.sql'));
  assert.ok(fs.readdirSync('/app/scripts/migrations').every(name => !name.startsWith('.')),
    'migration directory must not contain packaging metadata');
  assert.throws(() => fs.writeFileSync('/app/.container-readonly-check', 'not writable'), { code: 'EROFS' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamage-native-smoke-'));
  try {
    const image = path.join(dir, 'image.jpg');
    await require('sharp')({ create: { width: 64, height: 64, channels: 3, background: '#627c9f' } }).jpeg().toFile(image);
    const vector = JSON.parse(execFileSync(process.env.PYTHON_PATH, ['scripts/resnet_feature.py', image],
      { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(vector.length, 2048);
    assert.ok(vector.every(Number.isFinite));
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    assert.ok(Math.abs(norm - 1) < 0.001);
    verifyHardSubtitles(dir);
    const browser = await require('playwright').chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<!doctype html><title>MaMage container smoke</title>');
      assert.equal(await page.title(), 'MaMage container smoke');
    } finally { await browser.close(); }
    console.log(JSON.stringify({ platform: process.platform, architecture: process.arch, uid: process.getuid(),
      readOnlyRoot: true, sharp: 'passed', resnetDimensions: vector.length, ffmpeg: 'passed', hardSubtitles: 'passed', chromium: 'passed' }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { assertCaptionFrames, verifyHardSubtitles };
