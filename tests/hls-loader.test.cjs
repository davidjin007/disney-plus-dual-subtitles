const test = require('node:test');
const assert = require('node:assert/strict');

const hls = require('../js/hls.js');

function response(text, { ok = true, status = 200 } = {}) {
  return { ok, status, text: async () => text };
}

function playlist(...segments) {
  const body = segments.map((url) => `#EXTINF:6.000,\n${url}`).join('\n');
  return `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n${body}\n#EXT-X-ENDLIST\n`;
}

function vtt(text) {
  return `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${text}\n`;
}

test('same playlist URL is fetched with no-store on every load and discovers updated segments', async () => {
  assert.equal(typeof hls.createTrackLoader, 'function');
  const playlistUrl = 'https://media.example/subs/live.m3u8';
  let playlistReads = 0;
  const requests = [];
  let cues = [];
  const fetchFn = async (url, options) => {
    requests.push({ url, options });
    if (url === playlistUrl) {
      playlistReads += 1;
      return response(playlistReads === 1
        ? playlist('seg-a.vtt')
        : playlist('seg-a.vtt', 'seg-b.vtt'));
    }
    if (url.endsWith('/seg-a.vtt')) return response(vtt('A'));
    if (url.endsWith('/seg-b.vtt')) return response(vtt('B'));
    throw new Error(`Unexpected URL: ${url}`);
  };
  const loader = hls.createTrackLoader({
    fetchFn,
    onCues(incoming) { cues = hls.mergeCues(cues, incoming); }
  });

  await loader.load({ playlistUrl, track: 'primary' });
  await loader.load({ playlistUrl, track: 'primary' });

  assert.deepEqual(cues.map(cue => ({ start: cue.start, text: cue.text })), [
    { start: 1, text: 'A' },
    { start: 7, text: 'B' }
  ]);
  assert.equal(playlistReads, 2);
  assert.equal(requests.filter(request => request.url === playlistUrl).every(
    request => request.options.cache === 'no-store' && request.options.signal
  ), true);
});

test('failed VTT request is not marked processed and succeeds on the next load', async () => {
  assert.equal(typeof hls.createTrackLoader, 'function');
  const playlistUrl = 'https://media.example/subs/retry.m3u8';
  let segmentAttempts = 0;
  let cues = [];
  const loader = hls.createTrackLoader({
    fetchFn: async (url) => {
      if (url === playlistUrl) return response(playlist('retry.vtt'));
      segmentAttempts += 1;
      if (segmentAttempts === 1) return response('', { ok: false, status: 503 });
      return response(vtt('Recovered'));
    },
    onCues(incoming) { cues = hls.mergeCues(cues, incoming); }
  });

  const first = await loader.load({ playlistUrl, track: 'secondary' });
  assert.equal(first.errors, 1);
  assert.deepEqual(cues, []);

  const second = await loader.load({ playlistUrl, track: 'secondary' });
  assert.equal(second.errors, 0);
  assert.equal(segmentAttempts, 2);
  assert.deepEqual(cues.map(cue => cue.text), ['Recovered']);
});

test('new load aborts the previous generation and stale async results cannot publish cues', async () => {
  assert.equal(typeof hls.createTrackLoader, 'function');
  const oldPlaylistUrl = 'https://media.example/subs/old.m3u8';
  const newPlaylistUrl = 'https://media.example/subs/new.m3u8';
  let resolveOldPlaylist;
  let oldSignal = null;
  const oldPlaylistResponse = new Promise(resolve => { resolveOldPlaylist = resolve; });
  const published = [];
  const loader = hls.createTrackLoader({
    fetchFn: async (url, options) => {
      if (url === oldPlaylistUrl) {
        oldSignal = options.signal;
        return oldPlaylistResponse;
      }
      if (url === newPlaylistUrl) return response(playlist('new.vtt'));
      if (url.endsWith('/new.vtt')) return response(vtt('New generation'));
      if (url.endsWith('/old.vtt')) return response(vtt('Stale generation'));
      throw new Error(`Unexpected URL: ${url}`);
    },
    onCues(incoming) { published.push(...incoming); }
  });

  const oldLoad = loader.load({ playlistUrl: oldPlaylistUrl, track: 'primary' });
  await Promise.resolve();
  const newLoad = loader.load({ playlistUrl: newPlaylistUrl, track: 'primary' });
  const newResult = await newLoad;
  resolveOldPlaylist(response(playlist('old.vtt')));
  const oldResult = await oldLoad;

  assert.equal(oldSignal.aborted, true);
  assert.equal(newResult.status, 'completed');
  assert.equal(oldResult.status, 'cancelled');
  assert.deepEqual(published.map(cue => cue.text), ['New generation']);
});

test('language identity change resets processed segments even when playlist URL is reused', async () => {
  const playlistUrl = 'https://media.example/subs/reused.m3u8';
  let activeText = 'English';
  let segmentReads = 0;
  const published = [];
  const loader = hls.createTrackLoader({
    fetchFn: async (url) => {
      if (url === playlistUrl) return response(playlist('same.vtt'));
      segmentReads += 1;
      return response(vtt(activeText));
    },
    onCues(incoming) { published.push(...incoming); }
  });

  await loader.load({ playlistUrl, track: 'primary', identity: 'en' });
  activeText = '中文';
  await loader.load({ playlistUrl, track: 'primary', identity: 'zh-Hans' });

  assert.equal(segmentReads, 2);
  assert.deepEqual(published.map(cue => cue.text), ['English', '中文']);
});

test('standalone VTT with local timestamps is rejected unless explicitly identified as a full track', async () => {
  const published = [];
  const errors = [];
  const loader = hls.createTrackLoader({
    fetchFn: async () => response(vtt('Ambiguous local segment')),
    onCues(incoming) { published.push(...incoming); },
    onError(error) { errors.push(error.code); }
  });

  const result = await loader.load({
    playlistUrl: 'https://media.example/subs/intercepted-segment.vtt',
    track: 'primary'
  });

  assert.equal(result.status, 'failed');
  assert.deepEqual(published, []);
  assert.deepEqual(errors, ['VTT_UNANCHORED']);
});

test('positively identified standalone full-track VTT may use its absolute cue timestamps', async () => {
  const published = [];
  const loader = hls.createTrackLoader({
    fetchFn: async () => response('WEBVTT\n\n00:01:01.000 --> 00:01:02.000\nFull track\n'),
    onCues(incoming) { published.push(...incoming); }
  });

  const result = await loader.load({
    playlistUrl: 'https://media.example/subs/full-track.vtt',
    track: 'secondary',
    allowStandaloneAbsolute: true
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(published.map(cue => ({ start: cue.start, text: cue.text })), [
    { start: 61, text: 'Full track' }
  ]);
});
