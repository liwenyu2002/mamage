const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assertCaptionFrames } = require('./verify_container_runtime');

const width = 320;
const height = 240;

function stroke(frame, x, y, w, h) {
  for (let row = y; row < y + h; row++) frame.fill(235, row * width + x, row * width + x + w);
}

function glyphFrames() {
  const frames = Array.from({length:3}, () => Buffer.alloc(width * height));
  stroke(frames[0], 120, 117, 80, 6);
  stroke(frames[1], 120, 117, 80, 6);
  stroke(frames[1], 157, 85, 6, 70);
  stroke(frames[2], 130, 89, 60, 6);
  stroke(frames[2], 136, 116, 48, 6);
  stroke(frames[2], 120, 144, 80, 6);
  return frames;
}

test('hard subtitle validation accepts three distinct Chinese stroke patterns', () => {
  assertCaptionFrames(Buffer.concat(glyphFrames()));
});

test('hard subtitle validation rejects missing frames or an unburned caption', () => {
  const frames = glyphFrames();
  assert.throws(() => assertCaptionFrames(Buffer.concat(frames.slice(1))), /one decoded frame per hard subtitle/);
  frames[1].fill(0);
  assert.throws(() => assertCaptionFrames(Buffer.concat(frames)), /十 has no visible pixels/);
});

test('hard subtitle validation rejects tofu or a solid replacement block in any cue', () => {
  const tofu = Buffer.alloc(width * height);
  stroke(tofu, 130, 90, 60, 4);
  stroke(tofu, 130, 146, 60, 4);
  stroke(tofu, 130, 90, 4, 60);
  stroke(tofu, 186, 90, 4, 60);
  const block = Buffer.alloc(width * height);
  stroke(block, 130, 90, 60, 60);
  for (const replacement of [tofu,block]) {
    for (let index = 0; index < 3; index++) {
      const frames = glyphFrames();
      frames[index] = replacement;
      assert.throws(() => assertCaptionFrames(Buffer.concat(frames)), /Hard subtitle [一十三] must have/);
    }
  }
});

test('hard subtitle validation rejects a repeated valid glyph', () => {
  const frames = glyphFrames();
  frames[2] = frames[0];
  assert.throws(() => assertCaptionFrames(Buffer.concat(frames)), /三 must have 3 separate/);
});
