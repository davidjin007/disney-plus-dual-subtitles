(function exposeHlsModule(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DisneyDualHls = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createHlsModule() {
  'use strict';

  function cloneSnapshot(snapshot) {
    return {
      ...snapshot,
      segments: snapshot.segments.map(segment => ({ ...segment }))
    };
  }

  function anchorPlaylistSegment(snapshot, sequence, absoluteStart) {
    if (!snapshot || !Array.isArray(snapshot.segments) || !Number.isFinite(absoluteStart)) return snapshot;
    const anchored = cloneSnapshot(snapshot);
    const anchor = anchored.segments.find(segment => segment.sequence === sequence);
    if (!anchor) return anchored;

    const delta = absoluteStart - anchor.relativeStart;
    for (const segment of anchored.segments) {
      if (segment.discontinuity === anchor.discontinuity) {
        segment.absoluteStart = segment.relativeStart + delta;
      }
    }
    return anchored;
  }

  function parseMediaPlaylist(text, playlistUrl, previousSnapshot = null) {
    const source = String(text || '').replace(/\r/g, '');
    if (!source.trimStart().startsWith('#EXTM3U')) throw new Error('Invalid HLS media playlist');

    const lines = source.split('\n');
    const mediaSequenceMatch = source.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m);
    const mediaSequence = mediaSequenceMatch ? Number(mediaSequenceMatch[1]) : 0;
    const endList = /^#EXT-X-ENDLIST\s*$/m.test(source);
    const segments = [];
    let relativeStart = 0;
    let pendingDuration = null;
    let discontinuity = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === '#EXT-X-DISCONTINUITY') {
        discontinuity += 1;
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const durationMatch = line.match(/^#EXTINF:([\d.]+)/);
        pendingDuration = durationMatch ? Number(durationMatch[1]) : null;
        continue;
      }
      if (line.startsWith('#') || pendingDuration === null) continue;

      const sequence = mediaSequence + segments.length;
      segments.push({
        url: new URL(line, playlistUrl).href,
        duration: pendingDuration,
        sequence,
        relativeStart,
        absoluteStart: endList ? relativeStart : null,
        discontinuity
      });
      relativeStart += pendingDuration;
      pendingDuration = null;
    }

    let snapshot = {
      url: playlistUrl,
      mediaSequence,
      endList,
      segments
    };

    if (!endList && previousSnapshot?.segments?.length) {
      for (const segment of segments) {
        const previous = previousSnapshot.segments.find(candidate => candidate.sequence === segment.sequence);
        if (previous && Number.isFinite(previous.absoluteStart)) {
          snapshot = anchorPlaylistSegment(snapshot, segment.sequence, previous.absoluteStart);
          break;
        }
      }
    }

    return snapshot;
  }

  function timestampToSeconds(value) {
    const parts = String(value || '').trim().split(':').map(Number);
    if (parts.some(part => !Number.isFinite(part))) return null;
    if (parts.length === 3) return (parts[0] * 3600) + (parts[1] * 60) + parts[2];
    if (parts.length === 2) return (parts[0] * 60) + parts[1];
    return null;
  }

  function sourceName(value) {
    try {
      const parsed = new URL(value);
      return parsed.pathname.split('/').filter(Boolean).pop() || 'inline';
    } catch (_) {
      return String(value || 'inline').split(/[/?#]/).filter(Boolean).pop() || 'inline';
    }
  }

  function parseTimestampMap(source) {
    const line = source.split('\n').find(value => /^X-TIMESTAMP-MAP\s*=/i.test(value.trim()));
    if (!line) return null;
    const attributes = {};
    const body = line.slice(line.indexOf('=') + 1);
    for (const entry of body.split(',')) {
      const separator = entry.indexOf(':');
      if (separator === -1) continue;
      attributes[entry.slice(0, separator).trim().toUpperCase()] = entry.slice(separator + 1).trim();
    }

    const mpegts = Number(attributes.MPEGTS);
    const local = timestampToSeconds(attributes.LOCAL);
    if (!Number.isFinite(mpegts) || !Number.isFinite(local)) return null;
    return { mapOffsetSec: (mpegts / 90000) - local };
  }

  function parseRawCues(source) {
    const cues = [];
    const blocks = source.split(/(?:\n){2,}/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const timeIndex = lines.findIndex(line => line.includes('-->'));
      if (timeIndex === -1) continue;
      const match = lines[timeIndex].match(/^\s*([\d:.]+)\s*-->\s*([\d:.]+)/);
      if (!match) continue;
      const start = timestampToSeconds(match[1]);
      const end = timestampToSeconds(match[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      const text = lines.slice(timeIndex + 1)
        .join(' ')
        .replace(/<\/?[^>]+(>|$)/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      cues.push({ start, end, text });
    }
    return cues;
  }

  function parseVttSegment(vttData, options = {}) {
    const source = String(vttData || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
    const track = String(options.track || 'unknown');
    const segment = options.segment || null;
    const sourceUrl = options.sourceUrl || segment?.url || null;
    if (!source.trimStart().startsWith('WEBVTT')) {
      return { ok: false, anchored: false, mode: 'invalid', cues: [], mapOffsetSec: null, segmentAbsoluteStart: null };
    }

    const rawCues = parseRawCues(source);
    const timestampMap = parseTimestampMap(source);
    let mode = 'unanchored';
    let anchored = false;
    let mapOffsetSec = null;
    let segmentAbsoluteStart = null;
    let transform = null;

    if (timestampMap) {
      mode = 'timestamp-map';
      anchored = true;
      mapOffsetSec = timestampMap.mapOffsetSec;
      transform = cue => ({ start: cue.start + mapOffsetSec, end: cue.end + mapOffsetSec });
      const relativeLimit = (Number(segment?.duration) || 0) + 2;
      if (segment && rawCues.every(cue => cue.start >= -0.5 && cue.end <= relativeLimit)) {
        segmentAbsoluteStart = mapOffsetSec;
      }
    } else if (segment && Number.isFinite(segment.absoluteStart)) {
      const absoluteStart = segment.absoluteStart;
      const duration = Number(segment.duration) || 0;
      const tolerance = 2;
      const looksRelative = rawCues.every(cue => cue.start >= -0.5 && cue.end <= duration + tolerance);
      const looksAbsolute = rawCues.every(cue => cue.start >= absoluteStart - tolerance
        && cue.end <= absoluteStart + duration + tolerance);

      if (looksAbsolute && (!looksRelative || absoluteStart > duration + tolerance)) {
        mode = 'absolute';
        anchored = true;
        transform = cue => ({ start: cue.start, end: cue.end });
      } else if (looksRelative) {
        mode = 'relative';
        anchored = true;
        transform = cue => ({ start: cue.start + absoluteStart, end: cue.end + absoluteStart });
      }
    } else if (options.allowAbsoluteWithoutAnchor === true) {
      mode = 'absolute-standalone';
      anchored = true;
      transform = cue => ({ start: cue.start, end: cue.end });
    }

    const cues = anchored && transform ? rawCues.map(cue => {
      const times = transform(cue);
      return {
        start: times.start,
        end: times.end,
        text: cue.text,
        track,
        source: sourceName(sourceUrl)
      };
    }) : [];

    return {
      ok: true,
      anchored,
      mode,
      cues,
      rawCueCount: rawCues.length,
      mapOffsetSec,
      segmentAbsoluteStart
    };
  }

  function mergeCues(existing, incoming) {
    const merged = [];
    const keys = new Set();
    for (const cue of [...(existing || []), ...(incoming || [])]) {
      const key = `${cue.start}|${cue.end}|${cue.text}|${cue.track}`;
      if (keys.has(key)) continue;
      keys.add(key);
      merged.push(cue);
    }
    merged.sort((a, b) => (a.start - b.start)
      || (a.end - b.end)
      || String(a.text).localeCompare(String(b.text))
      || String(a.track).localeCompare(String(b.track)));
    return merged;
  }

  function stableUrlKey(value) {
    try {
      const parsed = new URL(value);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_) {
      return String(value || '').split(/[?#]/)[0];
    }
  }

  function createTrackLoader(options = {}) {
    const fetchFn = options.fetchFn;
    if (typeof fetchFn !== 'function') throw new TypeError('fetchFn is required');
    const onCues = typeof options.onCues === 'function' ? options.onCues : () => {};
    const onSnapshot = typeof options.onSnapshot === 'function' ? options.onSnapshot : () => {};
    const onError = typeof options.onError === 'function' ? options.onError : () => {};
    const getPriorityTimeSec = typeof options.getPriorityTimeSec === 'function'
      ? options.getPriorityTimeSec
      : () => 0;
    const waitFn = typeof options.waitFn === 'function'
      ? options.waitFn
      : delay => new Promise(resolve => setTimeout(resolve, delay));
    const segmentDelayMs = Number(options.segmentDelayMs) || 0;

    let generation = 0;
    let controller = null;
    let playlistSnapshot = null;
    let trackIdentity = null;
    const processed = new Set();

    function current(runGeneration, runController) {
      return generation === runGeneration && controller === runController && !runController.signal.aborted;
    }

    function cancel({ reset = false } = {}) {
      generation += 1;
      if (controller) controller.abort();
      controller = null;
      if (reset) {
        playlistSnapshot = null;
        trackIdentity = null;
        processed.clear();
      }
      return generation;
    }

    function reportError(code) {
      onError({ code, generation });
    }

    function result(status, runGeneration, processedCount, errors) {
      return {
        status,
        generation: runGeneration,
        processed: processedCount,
        errors,
        snapshot: playlistSnapshot
      };
    }

    async function load({
      playlistUrl,
      track,
      identity = track,
      reset = false,
      priorityTimeSec = null,
      allowStandaloneAbsolute = false
    }) {
      if (!playlistUrl) return result('failed', generation, 0, 1);
      if (controller) controller.abort();
      generation += 1;
      const runGeneration = generation;
      const runController = new AbortController();
      controller = runController;

      const nextIdentity = `${track}|${identity}|${stableUrlKey(playlistUrl)}`;
      if (reset || (trackIdentity && trackIdentity !== nextIdentity)) {
        playlistSnapshot = null;
        processed.clear();
      }
      trackIdentity = nextIdentity;

      let processedCount = 0;
      let errors = 0;
      let playlistResponse;
      let playlistText;
      try {
        playlistResponse = await fetchFn(playlistUrl, {
          cache: 'no-store',
          signal: runController.signal
        });
        if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
        if (!playlistResponse?.ok) {
          errors += 1;
          reportError('PLAYLIST_HTTP_FAILED');
          return result('failed', runGeneration, processedCount, errors);
        }
        playlistText = await playlistResponse.text();
      } catch (_) {
        if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
        errors += 1;
        reportError('PLAYLIST_FETCH_FAILED');
        return result('failed', runGeneration, processedCount, errors);
      }

      if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);

      if (!String(playlistText).trimStart().startsWith('#EXTM3U')) {
        const parsed = parseVttSegment(playlistText, {
          segment: null,
          track,
          allowAbsoluteWithoutAnchor: allowStandaloneAbsolute === true,
          sourceUrl: playlistUrl
        });
        if (!parsed.ok) {
          errors += 1;
          reportError('VTT_PARSE_FAILED');
          return result('failed', runGeneration, processedCount, errors);
        }
        if (!parsed.anchored && parsed.rawCueCount > 0) {
          errors += 1;
          reportError('VTT_UNANCHORED');
          return result('failed', runGeneration, processedCount, errors);
        }
        if (current(runGeneration, runController) && parsed.cues.length) onCues(parsed.cues, runGeneration);
        processedCount = 1;
        return result('completed', runGeneration, processedCount, errors);
      }

      try {
        playlistSnapshot = parseMediaPlaylist(playlistText, playlistUrl, playlistSnapshot);
      } catch (_) {
        errors += 1;
        reportError('PLAYLIST_PARSE_FAILED');
        return result('failed', runGeneration, processedCount, errors);
      }
      onSnapshot(playlistSnapshot, runGeneration);

      const priority = Number.isFinite(priorityTimeSec) ? priorityTimeSec : Number(getPriorityTimeSec());
      const sortedSegments = [...playlistSnapshot.segments].sort((a, b) => {
        const startA = Number.isFinite(a.absoluteStart) ? a.absoluteStart : a.relativeStart;
        const startB = Number.isFinite(b.absoluteStart) ? b.absoluteStart : b.relativeStart;
        return Math.abs(startA - priority) - Math.abs(startB - priority) || a.sequence - b.sequence;
      });

      for (const candidate of sortedSegments) {
        if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
        const segment = playlistSnapshot.segments.find(item => item.sequence === candidate.sequence) || candidate;
        const key = `${segment.sequence}|${stableUrlKey(segment.url)}`;
        if (processed.has(key)) continue;

        if (segmentDelayMs > 0) await waitFn(segmentDelayMs);
        if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);

        let segmentResponse;
        let segmentText;
        try {
          segmentResponse = await fetchFn(segment.url, {
            cache: 'no-store',
            signal: runController.signal
          });
          if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
          if (!segmentResponse?.ok) {
            errors += 1;
            reportError('VTT_HTTP_FAILED');
            continue;
          }
          segmentText = await segmentResponse.text();
        } catch (_) {
          if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
          errors += 1;
          reportError('VTT_FETCH_FAILED');
          continue;
        }

        if (!current(runGeneration, runController)) return result('cancelled', runGeneration, processedCount, errors);
        const parsed = parseVttSegment(segmentText, { segment, track });
        if (!parsed.ok) {
          errors += 1;
          reportError('VTT_PARSE_FAILED');
          continue;
        }
        if (!parsed.anchored && parsed.rawCueCount > 0) {
          errors += 1;
          reportError('VTT_UNANCHORED');
          continue;
        }

        if (Number.isFinite(parsed.segmentAbsoluteStart)) {
          playlistSnapshot = anchorPlaylistSegment(
            playlistSnapshot,
            segment.sequence,
            parsed.segmentAbsoluteStart
          );
          onSnapshot(playlistSnapshot, runGeneration);
        }
        processed.add(key);
        processedCount += 1;
        if (parsed.cues.length && current(runGeneration, runController)) {
          onCues(parsed.cues, runGeneration);
        }
      }

      return result('completed', runGeneration, processedCount, errors);
    }

    function snapshot() {
      return {
        generation,
        active: Boolean(controller && !controller.signal.aborted),
        processedCount: processed.size,
        playlist: playlistSnapshot
      };
    }

    return { cancel, load, snapshot };
  }

  return {
    anchorPlaylistSegment,
    createTrackLoader,
    mergeCues,
    parseMediaPlaylist,
    parseVttSegment
  };
});
