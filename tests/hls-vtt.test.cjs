const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const hls = require('../js/hls.js');

function fixture(name) {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

function segment(overrides = {}) {
  return {
    url: 'https://media.example/subs/segment.vtt',
    duration: 6,
    sequence: 10,
    relativeStart: 0,
    absoluteStart: null,
    discontinuity: 0,
    ...overrides
  };
}

function parseVtt(text, options) {
  assert.equal(typeof hls.parseVttSegment, 'function');
  return hls.parseVttSegment(text, options);
}

for (const name of ['map-mpegts-first.vtt', 'map-local-first.vtt']) {
  test(`timestamp map anchors cues when attributes use ${name}`, () => {
    const parsed = parseVtt(fixture(name), {
      segment: segment(),
      track: 'primary'
    });

    assert.equal(parsed.ok, true);
    assert.equal(parsed.anchored, true);
    assert.equal(parsed.mapOffsetSec, 10);
    assert.equal(parsed.segmentAbsoluteStart, 10);
    assert.deepEqual(parsed.cues, [{
      start: 11,
      end: 12,
      text: 'Mapped cue',
      track: 'primary',
      source: 'segment.vtt'
    }]);
  });
}

test('relative cue uses an anchored playlist segment start', () => {
  const parsed = parseVtt(fixture('relative.vtt'), {
    segment: segment({ absoluteStart: 60 }),
    track: 'secondary'
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.anchored, true);
  assert.equal(parsed.mode, 'relative');
  assert.equal(parsed.cues[0].start, 61);
  assert.equal(parsed.cues[0].end, 62);
});

test('absolute cue is not offset a second time', () => {
  const parsed = parseVtt(fixture('absolute.vtt'), {
    segment: segment({ absoluteStart: 60 }),
    track: 'primary'
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.anchored, true);
  assert.equal(parsed.mode, 'absolute');
  assert.equal(parsed.cues[0].start, 61);
  assert.equal(parsed.cues[0].end, 62);
});

test('unanchored sliding-window cue is skipped instead of being forced to zero', () => {
  const parsed = parseVtt(fixture('relative.vtt'), {
    segment: segment({ absoluteStart: null }),
    track: 'primary'
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.anchored, false);
  assert.equal(parsed.mode, 'unanchored');
  assert.deepEqual(parsed.cues, []);
});

test('standalone VTT may preserve absolute cue timestamps when explicitly allowed', () => {
  const parsed = parseVtt(fixture('absolute.vtt'), {
    segment: null,
    track: 'secondary',
    allowAbsoluteWithoutAnchor: true,
    sourceUrl: 'https://media.example/subs/full.vtt'
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.anchored, true);
  assert.equal(parsed.mode, 'absolute-standalone');
  assert.equal(parsed.cues[0].start, 61);
});

test('malformed VTT reports parse failure so its segment can be retried', () => {
  const parsed = parseVtt('not a webvtt file', {
    segment: segment({ absoluteStart: 60 }),
    track: 'primary'
  });

  assert.equal(parsed.ok, false);
  assert.equal(parsed.anchored, false);
  assert.deepEqual(parsed.cues, []);
});

test('cue merge deduplicates exact track cues but keeps same-start alternatives', () => {
  assert.equal(typeof hls.mergeCues, 'function');
  const existing = [
    { start: 10, end: 12, text: 'Alpha', track: 'primary', source: 'old.vtt' }
  ];
  const incoming = [
    { start: 10, end: 12, text: 'Alpha', track: 'primary', source: 'new.vtt' },
    { start: 10, end: 13, text: 'Beta', track: 'primary', source: 'new.vtt' },
    { start: 10, end: 12, text: 'Alpha', track: 'secondary', source: 'new.vtt' }
  ];

  const merged = hls.mergeCues(existing, incoming);
  assert.equal(merged.length, 3);
  assert.equal(merged[0], existing[0]);
  assert.deepEqual(merged.map(cue => `${cue.start}|${cue.end}|${cue.text}|${cue.track}`), [
    '10|12|Alpha|primary',
    '10|12|Alpha|secondary',
    '10|13|Beta|primary'
  ]);
});
