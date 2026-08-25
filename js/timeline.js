(function exposeTimelineModule(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.DisneyDualTimeline = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createTimelineModule() {
  'use strict';

  const SOURCE_PRIORITY = Object.freeze({
    'relative-local': 1,
    accessibility: 2,
    'shadow-progress': 3,
    'playback-session': 4
  });

  function isFiniteSecond(value) {
    return Number.isFinite(value) && value >= 0 && value <= 86400;
  }

  function isFiniteObservedAt(value) {
    return Number.isFinite(value) && value >= 0;
  }

  function isPlaybackClockPayload(payload) {
    return Boolean(payload)
      && isFiniteSecond(payload.presentationTimeSec)
      && isFiniteSecond(payload.videoTimeSec)
      && isFiniteObservedAt(payload.observedAt)
      && Object.prototype.hasOwnProperty.call(SOURCE_PRIORITY, payload.source);
  }

  function selectProgressTimeSec(candidates) {
    if (!Array.isArray(candidates)) return null;
    const valid = candidates
      .filter(({ current, maximum } = {}) => Number.isFinite(current)
        && Number.isFinite(maximum)
        && maximum > 60
        && maximum <= 86400
        && current >= 0
        && current <= maximum)
      .sort((a, b) => b.maximum - a.maximum);
    return valid.length ? valid[0].current : null;
  }

  function parseAccessibilityTimeSec(value) {
    const text = String(value || '');
    const timestamp = text.match(/(?:\d{1,2}:)?\d{1,2}:\d{2}(?:\.\d+)?/);
    if (timestamp) {
      const parts = timestamp[0].split(':').map(Number);
      const seconds = parts.length === 3
        ? (parts[0] * 3600) + (parts[1] * 60) + parts[2]
        : (parts[0] * 60) + parts[1];
      return isFiniteSecond(seconds) ? seconds : null;
    }

    const millisecondValues = text.match(/\d{4,}/g);
    if (!millisecondValues) return null;
    const seconds = Number(millisecondValues[millisecondValues.length - 1]) / 1000;
    return isFiniteSecond(seconds) ? seconds : null;
  }

  function isNavigationStatePayload(payload) {
    return Boolean(payload
      && Number.isSafeInteger(payload.generation)
      && payload.generation >= 0
      && typeof payload.routeKey === 'string'
      && payload.routeKey.length > 0
      && payload.routeKey.length <= 2048);
  }

  function isCurrentNavigationMessage(message, currentState, currentRouteKey) {
    if (!message || !isNavigationStatePayload(currentState)) return false;
    return Number.isSafeInteger(message.navigationGeneration)
      && message.navigationGeneration === currentState.generation
      && typeof message.navigationRouteKey === 'string'
      && message.navigationRouteKey === currentState.routeKey
      && message.navigationRouteKey === currentRouteKey;
  }

  function createSeekClock(options = {}) {
    const changedThresholdSec = options.changedThresholdSec ?? 0.25;
    const relativeMaxDeltaSec = options.relativeMaxDeltaSec ?? 10.5;
    const sourceStaleMs = options.sourceStaleMs ?? 1500;
    const videoMatchToleranceSec = options.videoMatchToleranceSec ?? 1.5;

    let generation = 0;
    let anchor = null;
    let seek = null;

    function validSample(sample) {
      return isPlaybackClockPayload(sample);
    }

    function acceptClock(sample, videoToken, currentVideoTimeSec = null) {
      if (!videoToken || !validSample(sample)) return false;

      if (seek) {
        if (isFiniteSecond(currentVideoTimeSec)
          && Math.abs(sample.videoTimeSec - currentVideoTimeSec) > videoMatchToleranceSec) return false;
        if (sample.observedAt < seek.observedAt) return false;
        if (sample.source === 'accessibility' && Number.isFinite(seek.accessibilityTimeSec)
          && Math.abs(sample.presentationTimeSec - seek.accessibilityTimeSec) <= changedThresholdSec) {
          return false;
        }
        if (Number.isFinite(seek.previousPresentationTimeSec)
          && Math.abs(sample.presentationTimeSec - seek.previousPresentationTimeSec) <= changedThresholdSec) {
          return false;
        }
      } else if (anchor && anchor.videoToken === videoToken) {
        const incomingPriority = SOURCE_PRIORITY[sample.source];
        const currentPriority = SOURCE_PRIORITY[anchor.source];
        const currentAgeMs = sample.observedAt - anchor.observedAt;
        if (incomingPriority < currentPriority && currentAgeMs <= sourceStaleMs) return false;
        if (sample.observedAt < anchor.observedAt) return false;
      }

      anchor = {
        presentationTimeSec: sample.presentationTimeSec,
        videoTimeSec: sample.videoTimeSec,
        source: sample.source,
        observedAt: sample.observedAt,
        videoToken
      };
      seek = null;
      return true;
    }

    function beginSeek({ videoTimeSec, videoToken, observedAt, accessibilityTimeSec = null }) {
      generation += 1;
      const canReuseAnchor = anchor
        && anchor.videoToken === videoToken
        && isFiniteSecond(videoTimeSec);
      const presentationTimeSec = canReuseAnchor
        ? anchor.presentationTimeSec + (videoTimeSec - anchor.videoTimeSec)
        : null;

      seek = {
        generation,
        videoTimeSec: isFiniteSecond(videoTimeSec) ? videoTimeSec : null,
        videoToken: videoToken || null,
        observedAt: isFiniteObservedAt(observedAt) ? observedAt : 0,
        accessibilityTimeSec: isFiniteSecond(accessibilityTimeSec) ? accessibilityTimeSec : null,
        projectedPresentationTimeSec: presentationTimeSec,
        previousPresentationTimeSec: canReuseAnchor ? anchor.presentationTimeSec : null,
        anchor: canReuseAnchor ? anchor : null
      };
      return generation;
    }

    function acceptRelativeFallback({ videoTimeSec, videoToken, observedAt }) {
      if (!seek || !seek.anchor || videoToken !== seek.videoToken) return false;
      if (!isFiniteSecond(videoTimeSec) || !isFiniteObservedAt(observedAt)) return false;
      if (observedAt < seek.observedAt) return false;

      const deltaSec = videoTimeSec - seek.anchor.videoTimeSec;
      const absoluteDeltaSec = Math.abs(deltaSec);
      if (absoluteDeltaSec <= changedThresholdSec || absoluteDeltaSec > relativeMaxDeltaSec) return false;

      return acceptClock({
        presentationTimeSec: seek.anchor.presentationTimeSec + deltaSec,
        videoTimeSec,
        source: 'relative-local',
        observedAt
      }, videoToken);
    }

    function effectiveTime(videoTimeSec, videoToken) {
      if (seek || !anchor || anchor.videoToken !== videoToken || !isFiniteSecond(videoTimeSec)) return null;
      const value = anchor.presentationTimeSec + (videoTimeSec - anchor.videoTimeSec);
      return isFiniteSecond(value) ? value : null;
    }

    function reset() {
      generation += 1;
      anchor = null;
      seek = null;
    }

    function snapshot() {
      return {
        generation,
        renderAllowed: Boolean(anchor && !seek),
        seeking: Boolean(seek),
        source: anchor ? anchor.source : null,
        presentationTimeSec: anchor ? anchor.presentationTimeSec : null,
        videoTimeSec: anchor ? anchor.videoTimeSec : null
      };
    }

    return {
      acceptClock,
      acceptRelativeFallback,
      beginSeek,
      effectiveTime,
      reset,
      snapshot
    };
  }

  return {
    createSeekClock,
    isPlaybackClockPayload,
    isCurrentNavigationMessage,
    isNavigationStatePayload,
    parseAccessibilityTimeSec,
    selectProgressTimeSec,
    SOURCE_PRIORITY
  };
});
