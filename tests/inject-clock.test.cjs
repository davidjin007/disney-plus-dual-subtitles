const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = readFileSync(join(__dirname, '..', 'js', 'inject.js'), 'utf8');

function loadInjector({ players = [], videoTimeSec = 24, fetchFn = null } = {}) {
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

  const pageLocation = {
    origin: 'https://www.disneyplus.com',
    href: 'https://www.disneyplus.com/play/episode-a',
    pathname: '/play/episode-a',
    search: '',
    hash: ''
  };
  const history = {
    pushState(_state, _unused, nextPath) {
      const next = new URL(nextPath, pageLocation.href);
      Object.assign(pageLocation, {
        href: next.href,
        pathname: next.pathname,
        search: next.search,
        hash: next.hash
      });
    },
    replaceState(_state, _unused, nextPath) { this.pushState(_state, _unused, nextPath); }
  };
  const window = {
    addEventListener(type, listener) { listeners.set(type, listener); },
    fetch: fetchFn || (async () => ({ clone: () => ({ text: async () => '' }), url: '' })),
    postMessage(message, targetOrigin) { posted.push({ message, targetOrigin }); }
  };
  window.window = window;

  const context = vm.createContext({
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
    history,
    location: pageLocation,
    performance: { now: () => 1234 },
    Request: MockRequest,
    setInterval() { return 0; },
    setTimeout(callback) { callback(); return 0; },
    URL,
    window,
    XMLHttpRequest: MockXmlHttpRequest
  });
  const runAgain = () => vm.runInContext(source, context);
  runAgain();

  const listener = listeners.get('message');
  if (listener) {
    listener({
      source: window,
      origin: 'https://www.disneyplus.com',
      data: { type: 'DISNEY_DUAL_CLOCK_REQUEST' }
    });
  }

  return { history, posted, runAgain, video, window };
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

test('network responses retain the SPA navigation generation from request start', async () => {
  let resolvePlaylistText;
  const playlistText = new Promise(resolve => { resolvePlaylistText = resolve; });
  const { history, posted, window } = loadInjector({
    fetchFn: async () => ({
      clone: () => ({ text: () => playlistText }),
      url: 'https://media.example/master.m3u8'
    })
  });

  const pending = window.fetch('https://media.example/master.m3u8');
  await Promise.resolve();
  history.pushState({}, '', '/play/episode-b');
  resolvePlaylistText('#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="en.m3u8"');
  await pending;

  const navigationStates = posted.filter(({ message }) => message.type === 'DISNEY_DUAL_NAVIGATION');
  const intercept = posted.find(({ message }) => message.type === 'DISNEY_SUB_INTERCEPT');
  assert.deepEqual(navigationStates.map(({ message }) => message.payload.generation), [0, 1]);
  assert.equal(intercept.message.navigationGeneration, 0);
  assert.equal(intercept.message.navigationRouteKey, '/play/episode-a');
});

test('injector installation is idempotent when extension settings reinitialize content', () => {
  const { posted, runAgain } = loadInjector();
  const initialNavigationMessages = posted.filter(
    ({ message }) => message.type === 'DISNEY_DUAL_NAVIGATION'
  ).length;

  runAgain();

  assert.equal(initialNavigationMessages, 1);
  assert.equal(posted.filter(
    ({ message }) => message.type === 'DISNEY_DUAL_NAVIGATION'
  ).length, 1);
});
