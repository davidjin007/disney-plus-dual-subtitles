const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

let hls = {};
try {
  hls = require('../js/hls.js');
} catch (_) {
  // The first TDD run deliberately reaches this branch before the module exists.
}

function fixture(name) {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

test('complete VOD playlist uses cumulative duration as absolute time', () => {
  assert.equal(typeof hls.parseMediaPlaylist, 'function');
  const snapshot = hls.parseMediaPlaylist(
    fixture('vod.m3u8'),
    'https://media.example/subs/playlist.m3u8?token=sanitized'
  );

  assert.equal(snapshot.mediaSequence, 42);
  assert.equal(snapshot.endList, true);
  assert.deepEqual(snapshot.segments.map((segment) => ({
    sequence: segment.sequence,
    duration: segment.duration,
    relativeStart: segment.relativeStart,
    absoluteStart: segment.absoluteStart,
    url: segment.url
  })), [
    {
      sequence: 42,
      duration: 6,
      relativeStart: 0,
      absoluteStart: 0,
      url: 'https://media.example/subs/seg42.vtt'
    },
    {
      sequence: 43,
      duration: 6,
      relativeStart: 6,
      absoluteStart: 6,
      url: 'https://media.example/subs/seg43.vtt'
    }
  ]);
});

test('media sequence identifies an unanchored sliding window but is not absolute seconds', () => {
  assert.equal(typeof hls.parseMediaPlaylist, 'function');
  const snapshot = hls.parseMediaPlaylist(
    fixture('sliding-a.m3u8'),
    'https://media.example/subs/live.m3u8'
  );

  assert.equal(snapshot.mediaSequence, 100);
  assert.equal(snapshot.endList, false);
  assert.deepEqual(snapshot.segments.map((segment) => segment.sequence), [100, 101, 102]);
  assert.deepEqual(snapshot.segments.map((segment) => segment.relativeStart), [0, 6, 12]);
  assert.deepEqual(snapshot.segments.map((segment) => segment.absoluteStart), [null, null, null]);
});

test('sliding playlist carries absolute time through an overlapping sequence', () => {
  assert.equal(typeof hls.anchorPlaylistSegment, 'function');
  let previous = hls.parseMediaPlaylist(
    fixture('sliding-a.m3u8'),
    'https://media.example/subs/live.m3u8'
  );
  previous = hls.anchorPlaylistSegment(previous, 101, 606);

  const current = hls.parseMediaPlaylist(
    fixture('sliding-b.m3u8'),
    'https://media.example/subs/live.m3u8',
    previous
  );

  assert.deepEqual(current.segments.map((segment) => ({
    sequence: segment.sequence,
    absoluteStart: segment.absoluteStart
  })), [
    { sequence: 101, absoluteStart: 606 },
    { sequence: 102, absoluteStart: 612 },
    { sequence: 103, absoluteStart: 618 }
  ]);
});
