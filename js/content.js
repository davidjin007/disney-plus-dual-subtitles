// Content script to handle secondary subtitles logic
console.log("Disney+ Dual Subtitles content script loaded");

let extensionConfig = {
  enabled: true,
  primaryLang: 'en',
  secondaryLang: 'zh',
  primaryColor: '#ffffff',
  primaryBg: 'transparent',
  primarySize: 32,
  primaryBold: true,
  secondaryColor: '#ffcc00',
  secondaryBg: 'transparent',
  secondarySize: 24,
  secondaryBold: true
};

let subtitleLangMap = {}; // Maps key (e.g. "en-cc") -> {url, lang, name, isCC, isForced}
let primarySubs = []; // Array of parsed chunks: {start, end, text}
let secondarySubs = [];
let videoElement = null;
let subtitleOverlay = null;
const disneySeekClock = window.DisneyDualTimeline.createSeekClock();
const seekObservedVideos = new WeakSet();
let currentClockVideo = null;
let seekRecoveryTimer = null;
let lastFallbackProbeAt = 0;
let activeInterceptorNavigation = null;
let subtitleStateGeneration = 0;
let fullscreenPlacementLifecycle = null;

function currentNavigationRouteKey() {
  return `${location.pathname || ''}${location.search || ''}${location.hash || ''}` || '/';
}

function subtitlePriorityTimeSec() {
  const video = getActiveVideo();
  if (!video) return 0;
  const clockTime = disneySeekClock.effectiveTime(video.currentTime, video);
  if (Number.isFinite(clockTime)) return Math.max(0, clockTime - (Number(window.disneyDualSubDelay) || 0));
  return Math.max(0, video.currentTime - (Number(window.disneyStableOffset) || 0));
}

function updateSegmentOffsets(snapshot) {
  if (!snapshot?.segments) return;
  if (!window.disneySegmentOffsets) window.disneySegmentOffsets = {};
  for (const segment of snapshot.segments) {
    if (Number.isFinite(segment.absoluteStart)) {
      window.disneySegmentOffsets[segment.url] = segment.absoluteStart;
    }
  }
}

function createSubtitleLoader(target) {
  return window.DisneyDualHls.createTrackLoader({
    fetchFn: (url, options) => fetch(url, options),
    segmentDelayMs: 50,
    getPriorityTimeSec: subtitlePriorityTimeSec,
    onSnapshot: updateSegmentOffsets,
    onCues(cues) {
      if (target === 'primary') {
        primarySubs = window.DisneyDualHls.mergeCues(primarySubs, cues);
      } else {
        secondarySubs = window.DisneyDualHls.mergeCues(secondarySubs, cues);
      }
      const total = target === 'primary' ? primarySubs.length : secondarySubs.length;
      console.log(`Disney+ Dual Subtitles: Loaded ${cues.length} ${target} cues (Total: ${total})`);
    },
    onError({ code, generation }) {
      console.warn('[DDST-HLS] ' + JSON.stringify({ target, generation, code }));
    }
  });
}

const subtitleLoaders = {
  primary: createSubtitleLoader('primary'),
  secondary: createSubtitleLoader('secondary')
};

function cancelSubtitleLoads(reset = false) {
  subtitleLoaders.primary.cancel({ reset });
  subtitleLoaders.secondary.cancel({ reset });
}

let subtitleBaseUrls = {
  primary: [],
  secondary: []
};

// Unique key for metadata caching
function getVideoId() {
  const match = location.href.match(/\/video\/([a-zA-Z0-9-]+)/);
  if (match) return match[1];
  // Fallback to the whole path or hash if it's a specific router structure
  return location.pathname + location.hash;
}

let lastUrl = location.href;
window.disneyDualIntervals = window.disneyDualIntervals || [];

function clearAllIntervals() {
  window.disneyDualIntervals.forEach(id => clearInterval(id));
  window.disneyDualIntervals = [];
}

function nowObservedAt() {
  return performance.now();
}

function roundDiagnosticSecond(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
}

function hideSubtitleOverlay() {
  if (!subtitleOverlay) return;
  subtitleOverlay.style.visibility = 'hidden';
  const primary = subtitleOverlay.querySelector('.primary');
  const secondary = subtitleOverlay.querySelector('.secondary');
  if (primary) primary.style.visibility = 'hidden';
  if (secondary) secondary.style.visibility = 'hidden';
}

function logSeekDiagnostic(eventName, video, globalTimeSec = null) {
  const snapshot = disneySeekClock.snapshot();
  const clockTimeSec = video
    ? disneySeekClock.effectiveTime(video.currentTime, video)
    : null;
  const effectiveTimeSec = Number.isFinite(clockTimeSec)
    ? Math.max(0, clockTimeSec - (Number(window.disneyDualSubDelay) || 0))
    : null;
  const coverageTimeSec = Number.isFinite(effectiveTimeSec) ? effectiveTimeSec : globalTimeSec;
  const cueCoverage = Number.isFinite(coverageTimeSec) ? {
    primary: Boolean(findCueWithPersistence(primarySubs, coverageTimeSec)),
    secondary: Boolean(findCueWithPersistence(secondarySubs, coverageTimeSec))
  } : { primary: false, secondary: false };

  console.log('[DDST-SEEK] ' + JSON.stringify({
    generation: snapshot.generation,
    event: eventName,
    localTimeSec: roundDiagnosticSecond(video?.currentTime),
    globalTimeSec: roundDiagnosticSecond(globalTimeSec),
    effectiveTimeSec: roundDiagnosticSecond(effectiveTimeSec),
    clockSource: snapshot.source,
    cueCoverage
  }));
}

function requestPlaybackClock() {
  window.postMessage({ type: 'DISNEY_DUAL_CLOCK_REQUEST' }, location.origin);
}

function getOpenOrClosedShadowRoot(host) {
  if (!host) return null;
  try {
    const root = chrome.dom?.openOrClosedShadowRoot?.(host);
    if (root) return root;
  } catch (_) { /* The host may not own a shadow root. */ }
  return host.shadowRoot || null;
}

function getPlayerRoots() {
  const roots = [document];
  const visited = new Set(roots);
  for (let index = 0; index < roots.length && roots.length < 40; index++) {
    const root = roots[index];
    let hosts = [];
    try {
      hosts = Array.from(root.querySelectorAll('*'))
        .filter(element => typeof element.localName === 'string' && element.localName.includes('-'));
    } catch (_) { /* detached root */ }
    for (const host of hosts) {
      const shadowRoot = getOpenOrClosedShadowRoot(host);
      if (shadowRoot && !visited.has(shadowRoot)) {
        visited.add(shadowRoot);
        roots.push(shadowRoot);
      }
    }
  }
  return roots;
}

function readShadowProgressTimeSec() {
  const candidates = [];
  for (const root of getPlayerRoots()) {
    let elements = [];
    try { elements = Array.from(root.querySelectorAll('[aria-valuenow][aria-valuemax]')); } catch (_) { /* detached root */ }
    for (const element of elements) {
      candidates.push({
        current: Number(element.getAttribute('aria-valuenow')),
        maximum: Number(element.getAttribute('aria-valuemax'))
      });
    }
  }
  return window.DisneyDualTimeline.selectProgressTimeSec(candidates);
}

function readAccessibilityTimeSec() {
  for (const root of getPlayerRoots()) {
    let element = null;
    try { element = root.querySelector('.text-to-speech-status'); } catch (_) { /* detached root */ }
    const value = window.DisneyDualTimeline.parseAccessibilityTimeSec(element?.textContent || '');
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function tryContentClockFallbacks(video, eventName) {
  if (!video || video.seeking) return false;
  const observedAt = nowObservedAt();
  const shadowTimeSec = readShadowProgressTimeSec();
  if (Number.isFinite(shadowTimeSec) && disneySeekClock.acceptClock({
    presentationTimeSec: shadowTimeSec,
    videoTimeSec: video.currentTime,
    source: 'shadow-progress',
    observedAt
  }, video, video.currentTime)) {
    window.disneyStableOffset = video.currentTime - shadowTimeSec;
    logSeekDiagnostic(eventName, video, shadowTimeSec);
    return true;
  }

  const accessibilityTimeSec = readAccessibilityTimeSec();
  if (Number.isFinite(accessibilityTimeSec) && disneySeekClock.acceptClock({
    presentationTimeSec: accessibilityTimeSec,
    videoTimeSec: video.currentTime,
    source: 'accessibility',
    observedAt
  }, video, video.currentTime)) {
    window.disneyStableOffset = video.currentTime - accessibilityTimeSec;
    logSeekDiagnostic(eventName, video, accessibilityTimeSec);
    return true;
  }
  return false;
}

function beginSeekGate(video, eventName) {
  if (!video) return;
  cancelSubtitleLoads(false);
  if (seekRecoveryTimer) {
    clearTimeout(seekRecoveryTimer);
    seekRecoveryTimer = null;
  }
  disneySeekClock.beginSeek({
    videoTimeSec: video.currentTime,
    videoToken: video,
    observedAt: nowObservedAt(),
    accessibilityTimeSec: readAccessibilityTimeSec()
  });
  hideSubtitleOverlay();
  logSeekDiagnostic(eventName, video);
  requestPlaybackClock();
}

function recoverSeekClock(video) {
  const generation = disneySeekClock.snapshot().generation;
  const startedAt = nowObservedAt();

  function probe() {
    const snapshot = disneySeekClock.snapshot();
    if (snapshot.generation !== generation) return;
    if (snapshot.renderAllowed) {
      logSeekDiagnostic('resume', video, snapshot.presentationTimeSec);
      return;
    }

    requestPlaybackClock();
    if (tryContentClockFallbacks(video, 'fallback-clock')) return;

    if (nowObservedAt() - startedAt >= 1000) {
      const acceptedRelative = disneySeekClock.acceptRelativeFallback({
        videoTimeSec: video.currentTime,
        videoToken: video,
        observedAt: nowObservedAt()
      });
      if (acceptedRelative) {
        const relativeSnapshot = disneySeekClock.snapshot();
        window.disneyStableOffset = video.currentTime - relativeSnapshot.presentationTimeSec;
        logSeekDiagnostic('relative-resume', video, relativeSnapshot.presentationTimeSec);
      } else {
        hideSubtitleOverlay();
        logSeekDiagnostic('timeout-hidden', video);
      }
      return;
    }

    seekRecoveryTimer = setTimeout(probe, 100);
  }

  probe();
}

function reprioritizeSubtitleDownloads() {
  if (!extensionConfig.enabled) return;
  Object.keys(subtitleLangMap).forEach(lang => {
    if (lang === extensionConfig.primaryLang || lang.startsWith(extensionConfig.primaryLang)) {
      loadSubtitleTarget(subtitleLangMap[lang], 'primary', true);
    }
    if (lang === extensionConfig.secondaryLang || lang.startsWith(extensionConfig.secondaryLang)) {
      loadSubtitleTarget(subtitleLangMap[lang], 'secondary', true);
    }
  });
}

function observeSeekEvents(video) {
  if (!video || seekObservedVideos.has(video)) return;
  seekObservedVideos.add(video);
  video.addEventListener('seeking', () => beginSeekGate(video, 'seeking'));
  video.addEventListener('seeked', () => {
    if (!disneySeekClock.snapshot().seeking) beginSeekGate(video, 'seeked-without-seeking');
    reprioritizeSubtitleDownloads();
    recoverSeekClock(video);
  });
}

function resetSubtitleState() {
  subtitleStateGeneration += 1;
  const resetGeneration = subtitleStateGeneration;
  console.log("Disney+ Dual Subtitles: Resetting state for new video...");
  primarySubs = [];
  secondarySubs = [];
  subtitleLangMap = {};
  cancelSubtitleLoads(true);
  subtitleBaseUrls = { primary: [], secondary: [] };
  if (window.disneySegmentOffsets) window.disneySegmentOffsets = {};
  disneySeekClock.reset();
  currentClockVideo = null;
  if (seekRecoveryTimer) {
    clearTimeout(seekRecoveryTimer);
    seekRecoveryTimer = null;
  }

  if (subtitleOverlay) {
    hideSubtitleOverlay();
    const prim = subtitleOverlay.querySelector('#disney-dual-primary');
    const sec = subtitleOverlay.querySelector('#disney-dual-secondary');
    if (prim) prim.innerHTML = '';
    if (sec) sec.innerHTML = '';
  }

  requestPlaybackClock();

  // Load from cache if available
  const videoId = getVideoId();
  chrome.storage.local.get(['subtitleCache'], (data) => {
    if (resetGeneration !== subtitleStateGeneration) return;
    const cache = data.subtitleCache || {};
    if (cache[videoId]) {
      console.log("Disney+ Dual Subtitles: Restoring subtitle map from cache for", videoId);
      Object.assign(subtitleLangMap, cache[videoId].map);
      
      // Map keys are now composite (lang-type), still save them for popup
      chrome.storage.local.set({ detectedLanguages: Object.keys(subtitleLangMap) });
    }
  });
}

// Inject interceptor script into the main page
function injectScript() {
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('js/inject.js');
  script.onload = function () {
    this.remove();
  };
  (document.head || document.documentElement).appendChild(script);
}

// Initialize config
chrome.storage.sync.get(['enabled', 'primaryLang', 'secondaryLang',
  'primaryColor', 'primaryBg', 'primarySize', 'primaryBold',
  'secondaryColor', 'secondaryBg', 'secondarySize', 'secondaryBold'], (data) => {
    if (data) Object.assign(extensionConfig, data);
    if (extensionConfig.enabled) {
      initDualSubtitles();
    }
  });

function applyCurrentStyles() {
  if (!subtitleOverlay) return;
  const prim = subtitleOverlay.querySelector('#disney-dual-primary');
  const sec = subtitleOverlay.querySelector('#disney-dual-secondary');

  const applyTo = (el, color, bg, size, bold) => {
    if (!el) return;
    el.style.setProperty('color', color, 'important');
    // If background is purely black hex from a "transparent" default or #000000, 
    // we might need to decide if user wants transparency.
    // For now, if we saved it as 'transparent' or they didn't change it, use transparent.
    const finalBg = (bg === '#000000' || bg === 'transparent') ? 'transparent' : bg;
    el.style.setProperty('background-color', finalBg, 'important');
    el.style.setProperty('font-size', size + 'px', 'important');
    el.style.setProperty('font-weight', bold ? 'bold' : 'normal', 'important');
  };

  applyTo(prim, extensionConfig.primaryColor, extensionConfig.primaryBg, extensionConfig.primarySize, extensionConfig.primaryBold);
  applyTo(sec, extensionConfig.secondaryColor, extensionConfig.secondaryBg, extensionConfig.secondarySize, extensionConfig.secondaryBold);
}

// Listen for messages from injected script
window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || !event.data) return;

  if (event.data.type === 'DISNEY_DUAL_NAVIGATION') {
    const payload = event.data.payload;
    if (!window.DisneyDualTimeline.isNavigationStatePayload(payload)) return;
    const previousNavigation = activeInterceptorNavigation;
    activeInterceptorNavigation = payload;
    if (previousNavigation && (previousNavigation.generation !== payload.generation
      || previousNavigation.routeKey !== payload.routeKey)) {
      lastUrl = location.href;
      resetSubtitleState();
    }
    return;
  }

  if (event.data.type === 'DISNEY_DUAL_PLAYBACK_CLOCK') {
    const payload = event.data.payload;
    if (!window.DisneyDualTimeline.isPlaybackClockPayload(payload)
      || payload.source !== 'playback-session') return;
    const activeVideo = getActiveVideo();
    if (!activeVideo) return;

    if (disneySeekClock.acceptClock(payload, activeVideo, activeVideo.currentTime)) {
      window.disneyStableOffset = activeVideo.currentTime - payload.presentationTimeSec;
      logSeekDiagnostic('clock', activeVideo, payload.presentationTimeSec);
    }
    return;
  }

  if (event.data.type !== 'DISNEY_SUB_INTERCEPT') return;

  if (!window.DisneyDualTimeline.isCurrentNavigationMessage(
    event.data,
    activeInterceptorNavigation,
    currentNavigationRouteKey()
  )) return;

  const { url, lang, isMaster, subtitlesMap } = event.data;
  console.log("Disney+ Dual Subtitles: Intercepted subtitle resource", {
    lang,
    isMaster: Boolean(isMaster),
    hasSubtitleMap: Boolean(subtitlesMap)
  });

  // If this is a master mapping
  if (subtitlesMap) {
    console.log("Disney+ Dual Subtitles: Got master subtitle map!", Object.keys(subtitlesMap));
    resetSubtitleState();
    const masterStateGeneration = subtitleStateGeneration;
    const masterNavigationGeneration = event.data.navigationGeneration;
    Object.assign(subtitleLangMap, subtitlesMap);

    // Save detected languages for the popup
    chrome.storage.local.set({ detectedLanguages: Object.keys(subtitleLangMap) });

    // Build/Update persistent cache
    const videoId = getVideoId();
    chrome.storage.local.get(['subtitleCache'], (data) => {
      if (masterStateGeneration !== subtitleStateGeneration
        || masterNavigationGeneration !== activeInterceptorNavigation?.generation) return;
      let cache = data.subtitleCache || {};
      cache[videoId] = {
        map: subtitleLangMap,
        timestamp: Date.now()
      };

      // Limit to last 10 videos
      const keys = Object.keys(cache);
      if (keys.length > 10) {
        const sortedKeys = keys.sort((a, b) => cache[a].timestamp - cache[b].timestamp);
        delete cache[sortedKeys[0]]; // Remove oldest
      }

      chrome.storage.local.set({ subtitleCache: cache });
      console.log("Disney+ Dual Subtitles: Metadata cached for video", videoId);
    });

    if (extensionConfig.enabled) {
      // Load Primary
      if (extensionConfig.primaryLang !== 'none') {
        const keys = Object.keys(subtitleLangMap);
        let primaryKey = keys.find(k => k === extensionConfig.primaryLang);
        if (!primaryKey) primaryKey = keys.find(k => k.startsWith(extensionConfig.primaryLang + '-'));
        if (!primaryKey) primaryKey = keys.find(k => k.startsWith(extensionConfig.primaryLang));

        if (primaryKey) {
          loadSubtitleTarget(subtitleLangMap[primaryKey], 'primary');
        }
      }

      // Load Secondary
      if (extensionConfig.secondaryLang !== 'none') {
        const keys = Object.keys(subtitleLangMap);
        let secondaryKey = keys.find(k => k === extensionConfig.secondaryLang);
        if (!secondaryKey) secondaryKey = keys.find(k => k.startsWith(extensionConfig.secondaryLang + '-'));
        if (!secondaryKey) secondaryKey = keys.find(k => k.startsWith(extensionConfig.secondaryLang));

        if (secondaryKey) {
          loadSubtitleTarget(subtitleLangMap[secondaryKey], 'secondary');
        }
      }
    }
    return;
  }

  if (lang && lang !== 'unknown') {
    // If it's a fallback detection (single segment), use it as 'normal' type if not already present
    const key = `${lang}-normal`;
    if (!subtitleLangMap[key]) {
        subtitleLangMap[key] = { url, lang, name: '', isCC: false, isForced: false };
    }
  }

  if (extensionConfig.enabled) {
    let target = null;
    // Try exact match first, then fallback to startsWith
    if (lang !== 'unknown') {
      const keys = Object.keys(subtitleLangMap);
      // Try exact key first
      let targetKey = keys.find(k => k === extensionConfig.secondaryLang);
      if (!targetKey) targetKey = keys.find(k => k === extensionConfig.primaryLang);
      
      // Fallback to lang code logic
      if (!targetKey) {
          if (lang === extensionConfig.secondaryLang || lang.startsWith(extensionConfig.secondaryLang)) target = 'secondary';
          else if (lang === extensionConfig.primaryLang || lang.startsWith(extensionConfig.primaryLang)) target = 'primary';
      } else {
          target = (targetKey === extensionConfig.secondaryLang) ? 'secondary' : 'primary';
      }
    }

    if (!target && url.includes('.vtt')) {
      // Fallback: match by Base URL if lang is "unknown" or "seg"
      if (subtitleBaseUrls.primary.some(base => url.startsWith(base))) target = 'primary';
      else if (subtitleBaseUrls.secondary.some(base => url.startsWith(base))) target = 'secondary';
    }

    if (target) {
      if (url.includes('.vtt')) {
        // Playlist-driven downloads own segment fetching. A standalone VTT is
        // only used when no media playlist has been selected for this track.
        if (subtitleBaseUrls[target].length === 0) loadSubtitleTarget(url, target, true);
      } else {
        loadSubtitleTarget(url, target);
      }
    }
  }
});

// Periodic URL check to handle SPA navigation
setInterval(() => {
  if (location.href !== lastUrl) {
    console.log("Disney+ Dual Subtitles: URL changed, resetting...");
    lastUrl = location.href;
    resetSubtitleState();
  }
}, 2000);

// Listen for config changes
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync') {
    if (changes.enabled) extensionConfig.enabled = changes.enabled.newValue;
    if (changes.primaryLang) {
      extensionConfig.primaryLang = changes.primaryLang.newValue;
      if (extensionConfig.primaryLang === 'none') {
        subtitleLoaders.primary.cancel({ reset: true });
        primarySubs = [];
      } else {
        const targetLang = Object.keys(subtitleLangMap).find(k => k.startsWith(extensionConfig.primaryLang));
        if (targetLang) {
          loadSubtitleTarget(subtitleLangMap[targetLang], 'primary');
        } else {
          primarySubs = [];
        }
      }
    }
    if (changes.secondaryLang) {
      extensionConfig.secondaryLang = changes.secondaryLang.newValue;
      if (extensionConfig.secondaryLang === 'none') {
        subtitleLoaders.secondary.cancel({ reset: true });
        secondarySubs = [];
      } else {
        const targetLang = Object.keys(subtitleLangMap).find(k => k.startsWith(extensionConfig.secondaryLang));
        if (targetLang) {
          loadSubtitleTarget(subtitleLangMap[targetLang], 'secondary');
        } else {
          secondarySubs = [];
        }
      }
    }

    // Handle styling changes
    const styleKeys = [
      'primaryColor', 'primaryBg', 'primarySize', 'primaryBold',
      'secondaryColor', 'secondaryBg', 'secondarySize', 'secondaryBold'
    ];
    let styleChanged = false;
    styleKeys.forEach(key => {
      if (changes[key]) {
        extensionConfig[key] = changes[key].newValue;
        styleChanged = true;
      }
    });
    if (styleChanged) {
      applyCurrentStyles();
    }

    if (extensionConfig.enabled) {
      initDualSubtitles();
    } else {
      cleanupSubtitles();
    }
  }
});

function initDualSubtitles() {
  console.log("Initializing dual subtitles for Disney+...");
  injectScript();
  injectHideNativeCSS();
  setupSync();
}

function injectHideNativeCSS() {
  if (document.getElementById('disney-dual-hide-native')) return;
  const style = document.createElement('style');
  style.id = 'disney-dual-hide-native';
  // Attempt to hide standard Disney subtitle containers. 
  // Disney's CSS classes change, but they often use track-text or dss-subtitle
  style.textContent = `
    .dss-subtitle-container { display: none !important; opacity: 0 !important; visibility: hidden !important; }
    ::cue { color: transparent !important; background: transparent !important; text-shadow: none !important; }
  `;
  document.head.appendChild(style);
}

async function loadSubtitleTarget(targetInput, target = 'secondary', skipClear = false) {
  const url = typeof targetInput === 'string' ? targetInput : targetInput?.url;
  if (!url) return;
  const language = target === 'primary' ? extensionConfig.primaryLang : extensionConfig.secondaryLang;

  console.log(`Disney+ Dual Subtitles: Loading ${target} subtitles (skipClear=${skipClear}) for language [${language}]`);

  if (!skipClear) {
    if (target === 'primary') {
      primarySubs = [];
      subtitleBaseUrls.primary = [];
    } else {
      secondarySubs = [];
      subtitleBaseUrls.secondary = [];
    }
  }

  try {
    const base = url.substring(0, url.lastIndexOf('/') + 1);
    if (!subtitleBaseUrls[target].includes(base)) {
      subtitleBaseUrls[target].push(base);
    }
  } catch (e) { }

  return subtitleLoaders[target].load({
    playlistUrl: url,
    track: target,
    identity: language,
    reset: !skipClear,
    priorityTimeSec: subtitlePriorityTimeSec()
  });
}

function timeStrToSeconds(timeStr) {
  const parts = timeStr.split(':');
  let seconds = 0;
  if (parts.length === 3) {
    // HH:MM:SS.mmm
    seconds = parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
  } else if (parts.length === 2) {
    // MM:SS.mmm
    seconds = parseInt(parts[0]) * 60 + parseFloat(parts[1]);
  }
  return seconds;
}

function findCueWithPersistence(subs, time) {
  if (!subs || subs.length === 0) return null;

  // 1. Strict match
  const cue = subs.find(c => time >= c.start && time <= c.end);
  if (cue) return cue;

  // 2. Persistence / Gap Bridging (150ms)
  // Look for a cue that just ended but we are still within a small grace period.
  // This prevents "flicker" when primary/secondary timestamps are slightly off.
  const gracePeriod = 0.300; // 300ms
  const recentCue = subs.find(c => time > c.end && time <= (c.end + gracePeriod));

  // Only use persistence if the NEXT cue hasn't started yet
  if (recentCue) {
    const nextCue = subs.find(c => c.start > recentCue.end);
    if (nextCue && time >= nextCue.start) {
      return null; // Next one started, drop persistence
    }
    return recentCue;
  }

  return null;
}

function getActiveVideo() {
  const vids = Array.from(document.querySelectorAll('video'));
  if (vids.length === 0) return null;

  let bestVid = vids[0];
  let maxScore = -1;

  vids.forEach((vid, idx) => {
    const rect = vid.getBoundingClientRect();
    const area = rect.width * rect.height;
    let score = area;
    if (rect.width < 300) score -= 1000000;
    if (!vid.paused) score += 500000;
    if (score > maxScore) {
      maxScore = score;
      bestVid = vid;
    }
  });
  return bestVid;
}

function placeSubtitleOverlayAndToast(activeVideo = getActiveVideo()) {
  const ui = window.DisneyDualUi;
  if (!ui) return;

  const fullscreen = ui.fullscreenElement(document);
  const host = ui.resolveOverlayHost(document, activeVideo);
  if (subtitleOverlay) {
    ui.placeInOverlayHost(subtitleOverlay, document, activeVideo);
    subtitleOverlay.style.position = fullscreen ? 'absolute' : 'fixed';
    subtitleOverlay.style.bottom = fullscreen ? '15%' : '10%';
  }

  const toast = document.getElementById('disney-dual-toast');
  if (toast && host) ui.placeInOverlayHost(toast, document, activeVideo);
}

function guessUITime() {
  // Priority 1: Shadow DOM Slider (Modern Disney+ UI)
  try {
    const playerUI = document.querySelector("disney-web-player-ui");
    const progressBar = playerUI ? playerUI.querySelector("progress-bar") : null;
    if (progressBar && progressBar.shadowRoot) {
      const ariaEl = progressBar.shadowRoot.querySelector("[aria-valuenow]");
      if (ariaEl) {
        const val = parseFloat(ariaEl.ariaValueNow || ariaEl.getAttribute('aria-valuenow'));
        if (!isNaN(val)) return val;
      }
    }
  } catch (e) { /* silent fail */ }

  // Priority 2: High-precision slider attribute (aria-valuenow on Disney+ slider)
  const slider = document.querySelector('.slider-container');
  if (slider && slider.getAttribute('aria-valuenow')) {
    const sliderValue = parseFloat(slider.getAttribute('aria-valuenow'));
    if (!isNaN(sliderValue)) return sliderValue;
  }

  // Reference logic from user snippet: document.querySelector("div[class='slider-container']").ariaValueNow
  const sliderDiv = document.querySelector("div[class='slider-container']");
  if (sliderDiv && sliderDiv.ariaValueNow) {
    const val = parseFloat(sliderDiv.ariaValueNow);
    if (!isNaN(val)) return val;
  }

  // Priority 3: DOM scraping for text (fallback when slider is missing/unpopulated)
  const timeElements = document.querySelectorAll('[class*="time" i], [data-testid*="time" i], span, div');
  for (let el of timeElements) {
    if (el.children.length > 0) continue;
    const text = el.innerText ? el.innerText.trim() : "";
    if (text && /^(\d{1,2}:)?\d{1,2}:\d{2}$/.test(text)) {
      return timeStrToSeconds(text);
    }
  }
  return null;
}

function findNativeSubtitleText() {
  // Disney+ uses containers like .dss-subtitle-container or .shaka-text-container
  // We look for any text content in these areas (even though we hide them)
  const containers = document.querySelectorAll('.dss-subtitle-container, .shaka-text-container, [class*="subtitle-container" i]');
  let fullText = "";
  for (const container of containers) {
    // We want the actual text being rendered
    const text = container.innerText ? container.innerText.trim() : "";
    if (text) {
      fullText += (fullText ? " " : "") + text;
    }
  }
  // Clean up for matching (normalize spaces)
  return fullText.replace(/\s+/g, " ").trim();
}

function setupSync() {
  if (videoElement) return; // Already setup

  console.log("Disney+ Dual Subtitles: Setting up sync...");

  // We need to poll to find the video element since Disney+ is a client side rendered app
  const findVideoTimer = setInterval(() => {
    const vid = document.querySelector('video');
    if (vid) {
      console.log("Disney+ Dual Subtitles: Found video element!");
      clearInterval(findVideoTimer);
      // Remove from tracking if it was there
      window.disneyDualIntervals = window.disneyDualIntervals.filter(id => id !== findVideoTimer);

      videoElement = vid;
      currentClockVideo = vid;
      observeSeekEvents(vid);
      requestPlaybackClock();

      // Create subtitle container
      if (!subtitleOverlay) {
        subtitleOverlay = document.createElement('div');
        subtitleOverlay.className = 'disney-dual-subtitles-container';

        // Force inline styles in case Disney+ CSS overrides our external stylesheet
        subtitleOverlay.style.cssText = `
          position: fixed !important;
          bottom: 10% !important;
          left: 50% !important;
          transform: translateX(-50%) !important;
          width: 80% !important;
          text-align: center !important;
          pointer-events: none !important;
          z-index: 2147483647 !important;
          display: flex !important;
          flex-direction: column !important;
          align-items: center !important;
          gap: 2px !important;
        `;

        const primaryText = document.createElement('div');
        primaryText.id = 'disney-dual-primary';
        primaryText.className = 'disney-dual-subtitles-text primary';
        primaryText.style.cssText = `
          font-family: inherit !important;
          padding: 0px 4px !important;
          border-radius: 4px !important;
          text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0px 0px 4px rgba(0,0,0,0.8) !important;
          visibility: hidden;
          min-height: 2.5em !important; /* Fixed height for 2 lines */
          display: flex !important;
          align-items: flex-end !important; /* Align to bottom of slot */
          justify-content: center !important;
        `;

        const secondaryText = document.createElement('div');
        secondaryText.id = 'disney-dual-secondary';
        secondaryText.className = 'disney-dual-subtitles-text secondary';
        secondaryText.style.cssText = `
          font-family: inherit !important;
          padding: 0px 4px !important;
          border-radius: 4px !important;
          text-shadow: -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, 0px 0px 4px rgba(0,0,0,0.8) !important;
          visibility: hidden;
          min-height: 2.5em !important; /* Fixed height for 2 lines */
          display: flex !important;
          align-items: flex-start !important; /* Align to top of slot */
          justify-content: center !important;
        `;

        subtitleOverlay.appendChild(primaryText);
        subtitleOverlay.appendChild(secondaryText);

        applyCurrentStyles();

        console.log("Disney+ Dual Subtitles: Placing subtitle overlay in its visible host");
        placeSubtitleOverlayAndToast(vid);
      }

      // Handle cases where Disney+ navigates away and destroys the video or our overlay
      const enforceOverlayId = setInterval(() => {
        const activeVid = getActiveVideo();
        if (!activeVid) {
          if (subtitleOverlay) subtitleOverlay.style.visibility = 'hidden';
          return;
        }

        placeSubtitleOverlayAndToast(activeVid);

        const debugBox = document.getElementById('disney-dual-debug-box');
        if (debugBox && !document.body.contains(debugBox)) {
          document.body.appendChild(debugBox);
        }

        const currentVids = document.querySelectorAll('video');
        let timeText = `VIDEOS FOUND: ${currentVids.length}<br>`;
        currentVids.forEach((vid, idx) => {
          timeText += `Vid ${idx}: ${vid.currentTime.toFixed(2)}s<br>`;
        });

        if (debugBox) {
          debugBox.innerHTML = timeText;
        }
      }, 500);
      window.disneyDualIntervals.push(enforceOverlayId);

      let lastPrimText = "";
      let lastSecText = "";
      let lastLogTime = 0;

      // Add manual sync variables and keydown listener
      if (typeof window.disneyDualSubDelay === 'undefined') {
        window.disneyDualSubDelay = 0;
        document.addEventListener('keydown', (e) => {
          if (e.key === '[' || e.key === ']') {
            window.disneyDualSubDelay = window.DisneyDualUi.adjustManualDelay(window.disneyDualSubDelay, e.key);

            // Show a temporary toast
            const toast = window.DisneyDualUi.ensureToastInOverlayHost(document, getActiveVideo(), () => {
              const newToast = document.createElement('div');
              newToast.id = 'disney-dual-toast';
              newToast.style.cssText = `
                          position: fixed !important; top: 15% !important; left: 50% !important; transform: translateX(-50%) !important;
                          background: rgba(0, 0, 0, 0.8) !important; color: white !important; padding: 10px 20px !important;
                          border-radius: 5px !important; z-index: 2147483647 !important; font-size: 24px !important; font-weight: bold !important;
                          pointer-events: none !important; transition: opacity 0.3s !important; text-align: center !important;
                      `;
              return newToast;
            });

            const labelDelayed = chrome.i18n.getMessage('delayed');
            const labelAdvanced = chrome.i18n.getMessage('advanced');
            const delayLabel = window.disneyDualSubDelay > 0 ? `+${window.disneyDualSubDelay.toFixed(1)}s (${labelDelayed})` :
              window.disneyDualSubDelay < 0 ? `${window.disneyDualSubDelay.toFixed(1)}s (${labelAdvanced})` : `0.0s`;

            toast.innerText = chrome.i18n.getMessage('syncToast', [delayLabel]);
            toast.style.opacity = '1';

            if (window.disneyDualToastTimeout) clearTimeout(window.disneyDualToastTimeout);
            window.disneyDualToastTimeout = setTimeout(() => toast.style.opacity = '0', 2000);

            console.log(`Disney+ Dual Subtitles: Key pressed ${e.key}, manual delay adjusted to ${window.disneyDualSubDelay}s`);
          }
        }, true);
      }

      if (!fullscreenPlacementLifecycle) {
        fullscreenPlacementLifecycle = window.DisneyDualUi.createFullscreenPlacementLifecycle(document, () => {
          placeSubtitleOverlayAndToast(getActiveVideo());
        });
      }
      fullscreenPlacementLifecycle.register();

      if (typeof window.disneyStableOffset === 'undefined') {
        window.disneyStableOffset = 20.0; // Default to 20s as observed
      }

      // Replace timeupdate listener with a direct polling interval
      const syncLoopId = setInterval(() => {
        if (!extensionConfig.enabled) return;

        const activeVideo = getActiveVideo();
        if (!activeVideo) {
          hideSubtitleOverlay();
          return;
        }

        observeSeekEvents(activeVideo);
        if (currentClockVideo && currentClockVideo !== activeVideo) {
          currentClockVideo = activeVideo;
          beginSeekGate(activeVideo, 'video-node-change');
          recoverSeekClock(activeVideo);
        } else if (!currentClockVideo) {
          currentClockVideo = activeVideo;
          requestPlaybackClock();
        }

        let globalTime = disneySeekClock.effectiveTime(activeVideo.currentTime, activeVideo);
        const clockSnapshot = disneySeekClock.snapshot();
        if (!Number.isFinite(globalTime) && !clockSnapshot.seeking
          && nowObservedAt() - lastFallbackProbeAt >= 500) {
          lastFallbackProbeAt = nowObservedAt();
          requestPlaybackClock();
          tryContentClockFallbacks(activeVideo, 'initial-fallback');
          globalTime = disneySeekClock.effectiveTime(activeVideo.currentTime, activeVideo);
        }

        if (!Number.isFinite(globalTime)) {
          hideSubtitleOverlay();
          return;
        }

        window.disneyStableOffset = activeVideo.currentTime - globalTime;
        let effectiveTime = globalTime - window.disneyDualSubDelay;

        // Ensure effectiveTime isn't negative
        if (effectiveTime < 0) effectiveTime = 0;
        subtitleOverlay.style.visibility = 'visible';

        // Log every 5 seconds
        if (activeVideo.currentTime - lastLogTime > 5 || activeVideo.currentTime < lastLogTime) {
          function formatTime(s) {
            const m = Math.floor(s / 60);
            const sec = Math.floor(s % 60);
            return `${m}:${sec.toString().padStart(2, '0')}`;
          }
          const primCue = primarySubs.find(cue => effectiveTime >= cue.start && effectiveTime <= cue.end);
          const secCue = secondarySubs.find(cue => effectiveTime >= cue.start && effectiveTime <= cue.end);
          const sourceInfo = primCue ? ` [P: ${primCue.source}]` : (secCue ? ` [S: ${secCue.source}]` : "");

          console.log(`Disney+ Dual Subtitles: [Sync] Video: ${activeVideo.currentTime.toFixed(1)}s, Clock: ${disneySeekClock.snapshot().source}, Effective: ${formatTime(effectiveTime)} (${effectiveTime.toFixed(1)}s)${sourceInfo}`);
          lastLogTime = activeVideo.currentTime;
        }

        const overlayPrimary = subtitleOverlay.querySelector('.primary');
        const overlaySecondary = subtitleOverlay.querySelector('.secondary');

        // Handle Primary
        let currentPrimText = "";
        let primCue = findCueWithPersistence(primarySubs, effectiveTime);

        if (primCue) {
          currentPrimText = primCue.text;
          overlayPrimary.innerHTML = currentPrimText;
          overlayPrimary.style.visibility = 'visible';
        } else {
          overlayPrimary.innerHTML = "&nbsp;"; // Maintain height
          overlayPrimary.style.visibility = 'hidden';
        }

        // Handle Secondary
        let currentSecText = "";
        const secCue = findCueWithPersistence(secondarySubs, effectiveTime);
        if (secCue) {
          currentSecText = secCue.text;
          overlaySecondary.innerHTML = currentSecText;
          overlaySecondary.style.visibility = 'visible';
        } else {
          overlaySecondary.innerHTML = "&nbsp;"; // Maintain height
          overlaySecondary.style.visibility = 'hidden';
        }

        if (currentPrimText !== lastPrimText || currentSecText !== lastSecText) {
          lastPrimText = currentPrimText;
          lastSecText = currentSecText;
        }
      }, 100); // end syncLoopId
      window.disneyDualIntervals.push(syncLoopId);
    }
  }, 1000); // end findVideoTimer
  window.disneyDualIntervals.push(findVideoTimer);
}

function cleanupSubtitles() {
  console.log("Cleaning up dual subtitles...");
  clearAllIntervals();
  if (fullscreenPlacementLifecycle) fullscreenPlacementLifecycle.unregister();
  if (seekRecoveryTimer) {
    clearTimeout(seekRecoveryTimer);
    seekRecoveryTimer = null;
  }
  disneySeekClock.reset();
  currentClockVideo = null;
  cancelSubtitleLoads(true);
  if (subtitleOverlay) {
    subtitleOverlay.remove();
    subtitleOverlay = null;
  }
  if (window.disneyDualToastTimeout != null) {
    clearTimeout(window.disneyDualToastTimeout);
    window.disneyDualToastTimeout = null;
  }
  const toast = document.getElementById('disney-dual-toast');
  if (toast) toast.remove();
  const hideStyles = document.getElementById('disney-dual-hide-native');
  if (hideStyles) hideStyles.remove();

  primarySubs = [];
  secondarySubs = [];
  videoElement = null;
}
