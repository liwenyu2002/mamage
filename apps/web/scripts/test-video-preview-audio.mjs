import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewAudioWindow, sharesPreviewClock } from '../src/utils/videoPreviewAudio.mjs';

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

test('the preload window bounds upcoming media and keeps overlapping and shared tracks correct', () => {
  const tracks = [
    { key: 'ended', start: 0, end: 0.61, gain: 1 },
    { key: 'shared', start: 0.62, end: 1, gain: 0.5 },
    { key: 'independent', start: 0.62, end: 1.2, gain: 1 },
    ...Array.from({ length: 6 }, (_, i) => ({ key: 'next' + i, start: 1.2 + i * 0.05, end: 2, gain: 1 })),
    { key: 'far', start: 2.62, end: 4, gain: 1 },
  ];
  const shared = new Set(['shared']);
  const primed = previewAudioWindow(tracks, 0, shared);
  assert.equal(primed.sharedGain, 0);
  assert.ok(primed.items.includes(tracks[2]), 'The track at 0.62 s is primed while paused at zero');
  const active = previewAudioWindow(tracks, 0.62, shared);
  assert.deepEqual(active.items.map(track => track.key), ['independent', 'next0', 'next1', 'next2', 'next3']);
  assert.equal(active.sharedGain, 0.5);
  assert.equal(previewAudioWindow(tracks, 1, shared).sharedGain, 0);
});
