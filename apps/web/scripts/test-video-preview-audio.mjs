import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharesPreviewClock } from '../src/utils/videoPreviewAudio.mjs';

test('the preview shares a media clock only for a fully aligned A1 region', () => {
  const video = { clip: { inPoint: 10, speed: 1 }, start: 2, end: 8, overlap: 0 };
  const audio = { inPoint: 11, outPoint: 14, timelineStart: 3 };
  assert.equal(sharesPreviewClock(audio, video, undefined, 8), true);
  assert.equal(sharesPreviewClock({ ...audio, outPoint: 19 }, video, undefined, 8), true, 'export stops at the timeline end');
  assert.equal(sharesPreviewClock({ ...audio, outPoint: 19 }, video, undefined, 10), false);
  assert.equal(sharesPreviewClock({ ...audio, inPoint: 12 }, video, undefined, 8), false);
  assert.equal(sharesPreviewClock({ ...audio, timelineStart: 1 }, video, undefined, 8), false);
  assert.equal(sharesPreviewClock(audio, { ...video, clip: { ...video.clip, speed: 2 } }, undefined, 8), false);
  assert.equal(sharesPreviewClock(audio, { ...video, overlap: 0.35 }, undefined, 8), false);
  assert.equal(sharesPreviewClock(audio, video, { overlap: 0.35 }, 8), false);
});
