const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = readFileSync(join(__dirname, '..', 'js', 'inject.js'), 'utf8');

function loadInjector({ players = [], videoTimeSec = 24 } = {}) {
  const posted = [];
  const listeners = new Map();
  const video = {
    clientHeight: 720,
    clientWidth: 1280,
    currentTime: videoTimeSec,
    seeking: false
  };

  function MockXmlHttpRequest() {}
  MockXmlHttpRequest.prototype.open = function open() {};

  class MockRequest {
    constructor(url) { this.url = url; }
  }

  const window = {
    addEventListener(type, listener) { listeners.set(type, listener); },
    fetch: async () => ({ clone: () => ({ text: async () => '' }), url: '' }),
    postMessage(message, targetOrigin) { posted.push({ message, targetOrigin }); }
  };
  window.window = window;

  vm.runInNewContext(source, {
    clearTimeout() {},
    console: { error() {}, log() {} },
    document: {
      querySelectorAll(selector) {
        if (selector === 'video') return [video];
        if (selector === 'disney-web-player') {
          return players.map((player) => ({ ...player, mediaElement: player.matchesVideo ? video : player.mediaElement }));
        }
        return [];
      }
    },
    location: {
      origin: 'https://www.disneyplus.com'
    },
    performance: { now: () => 1234 },
    Request: MockRequest,
    setInterval() { return 0; },
    setTimeout(callback) { callback(); return 0; },
    URL,
    window,
    XMLHttpRequest: MockXmlHttpRequest
  });

  const listener = listeners.get('message');
  if (listener) {
    listener({
      source: window,
      origin: 'https://www.disneyplus.com',
      data: { type: 'DISNEY_DUAL_CLOCK_REQUEST' }
    });
  }

  return { posted, video, window };
}

test('injector publishes the matching Disney playback-session presentation clock', () => {
  const { posted } = loadInjector({
    players: [{
      matchesVideo: true,
      mediaPlayer: {
        playbackSession: {
          timeline: {
            playheadPositionMs: 24000,
            zeroPositionProgramDateTimeMs: 27000
          }
        }
      }
    }]
  });

  const clock = posted.find(({ message }) => message.type === 'DISNEY_DUAL_PLAYBACK_CLOCK');
  assert.ok(clock);
  assert.equal(clock.targetOrigin, 'https://www.disneyplus.com');
  assert.deepEqual(JSON.parse(JSON.stringify(clock.message.payload)), {
    presentationTimeSec: 51,
    videoTimeSec: 24,
    source: 'playback-session',
    observedAt: 1234
  });
});

test('injector rejects missing or out-of-range internal timeline values', () => {
  const missing = loadInjector({
    players: [{
      matchesVideo: true,
      mediaPlayer: {
        playbackSession: { timeline: { playheadPositionMs: 24000 } }
      }
    }]
  });
  assert.equal(missing.posted.some(({ message }) => message.type === 'DISNEY_DUAL_PLAYBACK_CLOCK'), false);

  const nullZero = loadInjector({
    players: [{
      matchesVideo: true,
      mediaPlayer: {
        playbackSession: {
          timeline: {
            playheadPositionMs: 24000,
            zeroPositionProgramDateTimeMs: null
          }
        }
      }
    }]
  });
  assert.equal(nullZero.posted.some(({ message }) => message.type === 'DISNEY_DUAL_PLAYBACK_CLOCK'), false);

  const outOfRange = loadInjector({
    players: [{
      matchesVideo: true,
      mediaPlayer: {
        playbackSession: {
          timeline: {
            playheadPositionMs: 24000,
            zeroPositionProgramDateTimeMs: 90000000
          }
        }
      }
    }]
  });
  assert.equal(outOfRange.posted.some(({ message }) => message.type === 'DISNEY_DUAL_PLAYBACK_CLOCK'), false);
});
