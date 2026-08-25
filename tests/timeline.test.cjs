const test = require('node:test');
const assert = require('node:assert/strict');

let timeline = {};
try {
  timeline = require('../js/timeline.js');
} catch (_) {
  // The first TDD run deliberately reaches this branch before the module exists.
}

function makeClock() {
  assert.equal(typeof timeline.createSeekClock, 'function');
  return timeline.createSeekClock();
}

test('v1.3 local offset can keep selecting the 4-second cue after a far seek', () => {
  const stableOffsetSec = 20;
  const initialEffectiveSec = 24 - stableOffsetSec;
  const staleEffectiveSecAfterSeek = 24 - stableOffsetSec;

  assert.equal(initialEffectiveSec, 4);
  assert.equal(staleEffectiveSecAfterSeek, 4);
  assert.notEqual(staleEffectiveSecAfterSeek, 51);
});

test('seek gate hides the old cue until a changed presentation clock arrives', () => {
  const video = {};
  const clock = makeClock();

  assert.equal(clock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1000
  }, video), true);
  assert.equal(clock.effectiveTime(24, video), 4);

  assert.equal(clock.beginSeek({ videoTimeSec: 24, videoToken: video, observedAt: 1100 }), 1);
  assert.equal(clock.effectiveTime(24, video), null);
  assert.equal(clock.snapshot().renderAllowed, false);

  assert.equal(clock.acceptClock({
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1200
  }, video), true);
  assert.equal(clock.effectiveTime(24, video), 51);
  assert.equal(clock.snapshot().renderAllowed, true);
});

test('seek gate rejects an internal clock sampled before the active video reaches the new position', () => {
  const video = {};
  const clock = makeClock();

  clock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1000
  }, video, 24);
  clock.beginSeek({ videoTimeSec: 120, videoToken: video, observedAt: 1100 });

  assert.equal(clock.acceptClock({
    presentationTimeSec: 51,
    videoTimeSec: 51,
    source: 'playback-session',
    observedAt: 1200
  }, video, 120), false);
  assert.equal(clock.snapshot().renderAllowed, false);

  assert.equal(clock.acceptClock({
    presentationTimeSec: 120,
    videoTimeSec: 120,
    source: 'playback-session',
    observedAt: 1300
  }, video, 120), true);
  assert.equal(clock.effectiveTime(120, video), 120);
});

test('a fresh playback-session clock outranks shadow and accessibility clocks', () => {
  const video = {};
  const clock = makeClock();

  assert.equal(clock.acceptClock({
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1000
  }, video), true);
  assert.equal(clock.acceptClock({
    presentationTimeSec: 49,
    videoTimeSec: 24,
    source: 'shadow-progress',
    observedAt: 1100
  }, video), false);
  assert.equal(clock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'accessibility',
    observedAt: 1150
  }, video), false);
  assert.equal(clock.effectiveTime(24, video), 51);
});

test('seek gate rejects the accessibility value observed at seek start and accepts a changed one', () => {
  const video = {};
  const clock = makeClock();

  clock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1000
  }, video);
  clock.beginSeek({
    videoTimeSec: 24,
    videoToken: video,
    observedAt: 1100,
    accessibilityTimeSec: 7
  });

  assert.equal(clock.acceptClock({
    presentationTimeSec: 7,
    videoTimeSec: 24,
    source: 'accessibility',
    observedAt: 1200
  }, video), false);
  assert.equal(clock.effectiveTime(24, video), null);

  assert.equal(clock.acceptClock({
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'accessibility',
    observedAt: 1300
  }, video), true);
  assert.equal(clock.effectiveTime(24, video), 51);
});

test('relative fallback is limited to the same video node and a 10-second seek', () => {
  const video = {};
  const clock = makeClock();

  clock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'shadow-progress',
    observedAt: 1000
  }, video);
  clock.beginSeek({ videoTimeSec: 34, videoToken: video, observedAt: 1100 });

  assert.equal(clock.acceptRelativeFallback({
    videoTimeSec: 34,
    videoToken: video,
    observedAt: 1200
  }), true);
  assert.equal(clock.effectiveTime(34, video), 14);
});

test('relative fallback rejects far seeks and video-node replacement', () => {
  const originalVideo = {};
  const replacementVideo = {};
  const farClock = makeClock();

  farClock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'shadow-progress',
    observedAt: 1000
  }, originalVideo);
  farClock.beginSeek({ videoTimeSec: 44, videoToken: originalVideo, observedAt: 1100 });
  assert.equal(farClock.acceptRelativeFallback({
    videoTimeSec: 44,
    videoToken: originalVideo,
    observedAt: 1200
  }), false);
  assert.equal(farClock.effectiveTime(44, originalVideo), null);

  const replacementClock = makeClock();
  replacementClock.acceptClock({
    presentationTimeSec: 4,
    videoTimeSec: 24,
    source: 'shadow-progress',
    observedAt: 1000
  }, originalVideo);
  replacementClock.beginSeek({ videoTimeSec: 34, videoToken: replacementVideo, observedAt: 1100 });
  assert.equal(replacementClock.acceptRelativeFallback({
    videoTimeSec: 34,
    videoToken: replacementVideo,
    observedAt: 1200
  }), false);
  assert.equal(replacementClock.effectiveTime(34, replacementVideo), null);
});

test('clock payload validation rejects malformed or out-of-range values', () => {
  const video = {};
  const clock = makeClock();

  assert.equal(clock.acceptClock({
    presentationTimeSec: -1,
    videoTimeSec: 2,
    source: 'playback-session',
    observedAt: 1000
  }, video), false);
  assert.equal(clock.acceptClock({
    presentationTimeSec: 2,
    videoTimeSec: Number.NaN,
    source: 'playback-session',
    observedAt: 1000
  }, video), false);
  assert.equal(clock.acceptClock({
    presentationTimeSec: 2,
    videoTimeSec: 2,
    source: 'unknown-source',
    observedAt: 1000
  }, video), false);
});

test('progress clock selects the full-program slider and rejects invalid ranges', () => {
  assert.equal(typeof timeline.selectProgressTimeSec, 'function');
  assert.equal(timeline.selectProgressTimeSec([
    { current: 8, maximum: 10 },
    { current: 51, maximum: 3600 },
    { current: 4000, maximum: 3600 },
    { current: 50, maximum: Number.NaN }
  ]), 51);
  assert.equal(timeline.selectProgressTimeSec([
    { current: 8, maximum: 10 },
    { current: -1, maximum: 3600 }
  ]), null);
});

test('accessibility clock parses milliseconds and human timestamps', () => {
  assert.equal(typeof timeline.parseAccessibilityTimeSec, 'function');
  assert.equal(timeline.parseAccessibilityTimeSec('Paused at 51000 milliseconds'), 51);
  assert.equal(timeline.parseAccessibilityTimeSec('Current position 1:02:03'), 3723);
  assert.equal(timeline.parseAccessibilityTimeSec('playing'), null);
});

test('message payload contract accepts only known sources and finite seconds', () => {
  assert.equal(typeof timeline.isPlaybackClockPayload, 'function');
  assert.equal(timeline.isPlaybackClockPayload({
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1200
  }), true);
  assert.equal(timeline.isPlaybackClockPayload({
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'page-script',
    observedAt: 1200
  }), false);
  assert.equal(timeline.isPlaybackClockPayload({
    presentationTimeSec: 90000,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1200
  }), false);
});

test('navigation gate rejects responses started by an older SPA route generation', () => {
  assert.equal(typeof timeline.isNavigationStatePayload, 'function');
  assert.equal(typeof timeline.isCurrentNavigationMessage, 'function');
  const current = { generation: 7, routeKey: '/play/episode-b' };

  assert.equal(timeline.isNavigationStatePayload(current), true);
  assert.equal(timeline.isCurrentNavigationMessage({
    navigationGeneration: 7,
    navigationRouteKey: '/play/episode-b'
  }, current, '/play/episode-b'), true);
  assert.equal(timeline.isCurrentNavigationMessage({
    navigationGeneration: 6,
    navigationRouteKey: '/play/episode-a'
  }, current, '/play/episode-b'), false);
  assert.equal(timeline.isCurrentNavigationMessage({
    navigationGeneration: 6,
    navigationRouteKey: '/play/episode-b'
  }, current, '/play/episode-b'), false);
});
