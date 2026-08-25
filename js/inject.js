// This script is injected into the main page to hook into the page's original XMLHttpRequest and fetch methods.
// Content scripts run in an isolated world and cannot intercept the page's network requests directly.

(function hookNetworkRequests() {
  const installKey = '__DISNEY_DUAL_SUBTITLES_INJECTOR_V131__';
  if (window[installKey]) return;
  window[installKey] = true;

  console.log("Disney+ Dual Subtitles: Injector loaded, hooking network requests.");

  let lastClockFingerprint = '';
  const observedVideos = new WeakSet();
  let navigationGeneration = 0;
  let navigationRouteKey = getNavigationRouteKey();

  function getNavigationRouteKey() {
    return `${location.pathname || ''}${location.search || ''}${location.hash || ''}` || '/';
  }

  function publishNavigationState() {
    window.postMessage({
      type: 'DISNEY_DUAL_NAVIGATION',
      payload: {
        generation: navigationGeneration,
        routeKey: navigationRouteKey
      }
    }, location.origin);
  }

  function refreshNavigationState() {
    const nextRouteKey = getNavigationRouteKey();
    if (nextRouteKey === navigationRouteKey) return false;
    navigationRouteKey = nextRouteKey;
    navigationGeneration += 1;
    publishNavigationState();
    return true;
  }

  function requestNavigationSnapshot() {
    refreshNavigationState();
    return {
      generation: navigationGeneration,
      routeKey: navigationRouteKey
    };
  }

  for (const methodName of ['pushState', 'replaceState']) {
    const originalMethod = history[methodName];
    if (typeof originalMethod !== 'function') continue;
    history[methodName] = function(...args) {
      const result = originalMethod.apply(this, args);
      refreshNavigationState();
      return result;
    };
  }

  publishNavigationState();

  // Intercept XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    const requestNavigation = requestNavigationSnapshot();
    this.addEventListener('load', function() {
      const responseUrl = this.responseURL || url;
      // Depending on responseType, try to capture text
      let text = "";
      if (!this.responseType || this.responseType === "text" || this.responseType === "") {
        try { text = this.responseText; } catch(e) {}
      }
      checkTargetUrl(responseUrl, text, requestNavigation);
    });
    return origOpen.apply(this, [method, url, ...rest]);
  };

  // Intercept Fetch
  const origFetch = window.fetch;
  window.fetch = async function(...args) {
    const requestNavigation = requestNavigationSnapshot();
    const request = args[0];
    let url = "";

    if (typeof request === 'string') {
      url = request;
    } else if (request instanceof Request) {
      url = request.url;
    }

    const response = await origFetch.apply(this, args);
    let text = "";
    
    // Only clone and read text if it's a manifest to avoid performance impact
    if (url && (url.includes('.m3u8') || url.includes('/v1/hls/') || url.includes('/v1/dash/'))) {
       try {
         const clone = response.clone();
         text = await clone.text();
       } catch(e) {}
    }
    
    checkTargetUrl(response.url || url, text, requestNavigation);
    
    return response;
  };

  function checkTargetUrl(url, responseText = "", requestNavigation = requestNavigationSnapshot()) {
    if (!url) return;

    if (url.includes('.vtt') || url.includes('.m3u8') || url.includes('/v1/hls/') || url.includes('/v1/dash/')) {
       let subtitlesMap = null;
       
       // If it's a master playlist, parse the text for subtitle mappings
       if (responseText && responseText.includes('#EXT-X-MEDIA:TYPE=SUBTITLES')) {
          subtitlesMap = parseMasterM3u8Subtitles(url, responseText);
       }
       
       const lang = extractLanguageFromUrl(url);
       const isMaster = url.includes('master') || url.includes('stream.m3u8') || subtitlesMap !== null;
       
       window.postMessage({
         type: 'DISNEY_SUB_INTERCEPT',
         url: url,
         lang: lang || 'unknown',
         isMaster: isMaster,
         subtitlesMap: subtitlesMap,
         navigationGeneration: requestNavigation.generation,
         navigationRouteKey: requestNavigation.routeKey
       }, '*');
    }
  }

  function parseMasterM3u8Subtitles(baseUrl, text) {
     const map = {};
     // Example: #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub-main",NAME="Chinese (Simplified)",LANGUAGE="zh-Hans",AUTOSELECT=YES,FORCED=NO,CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="r/..."
     const lines = text.split('\n');
     const basePath = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);
     
     for (const line of lines) {
         if (line.includes('TYPE=SUBTITLES') && line.includes('URI=')) {
             // Extract optional but useful attributes
             const langMatch = line.match(/LANGUAGE="([^"]+)"/);
             const nameMatch = line.match(/NAME="([^"]+)"/);
             const uriMatch = line.match(/URI="([^"]+)"/);
             const charMatch = line.match(/CHARACTERISTICS="([^"]+)"/);
             const forcedMatch = line.match(/FORCED=([^,]+)/);
             
             if (langMatch && uriMatch) {
                 const lang = langMatch[1].toLowerCase();
                 const name = nameMatch ? nameMatch[1] : '';
                 const isCC = charMatch ? charMatch[1].includes('transcribes-spoken-dialog') : false;
                 const isForced = forcedMatch ? forcedMatch[1].toUpperCase() === 'YES' : false;
                 
                 // Resolve the full URI
                 const fullUri = uriMatch[1].startsWith('http') ? uriMatch[1] : basePath + uriMatch[1];
                 
                 // Generate a unique key for the map (e.g. "en-normal", "en-cc")
                 const type = isCC ? 'cc' : (isForced ? 'forced' : 'normal');
                 const key = `${lang}-${type}`;
                 
                 map[key] = {
                     url: fullUri,
                     lang: lang,
                     name: name,
                     isCC: isCC,
                     isForced: isForced
                 };
             }
         }
     }
     
     return Object.keys(map).length > 0 ? map : null;
  }

  function extractLanguageFromUrl(url) {
    // Attempt to extract the language code from the URL.
    // Disney+ URLs might have things like .../de/... or .../en/...
    // But in the user's example: .../subtitles_1/seg_00001.vtt
    // It doesn't have an obvious language code in the path provided.
    // Sometimes it's in the m3u8 playlist name.
    const match = url.match(/\/([a-z]{2}(?:-[A-Za-z]{2,4})?)(?:\/|_|-|\.)/i);
    // Blacklist common path fragments that are not language codes
    const blacklist = ['sub', 'seg', 'vtt', 'hls', 'dash', 'master', 'stream'];
    if (match && match[1] && match[1].length <= 5 && !blacklist.includes(match[1].toLowerCase())) {
      return match[1].toLowerCase();
    }
    
    // Check if there is a language param in search string if any
    try {
        const urlObj = new URL(url.startsWith('http') ? url : 'http://dummy.com' + url);
        if (urlObj.searchParams.has('lang')) {
            return urlObj.searchParams.get('lang');
        }
    } catch(e) {}

    return null;
  }

  function getActiveVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    const video = videos.sort((a, b) => {
      const areaA = (Number(a.clientWidth) || 0) * (Number(a.clientHeight) || 0);
      const areaB = (Number(b.clientWidth) || 0) * (Number(b.clientHeight) || 0);
      return areaB - areaA;
    })[0] || null;

    if (video && !observedVideos.has(video)) {
      observedVideos.add(video);
      if (typeof video.addEventListener === 'function') {
        for (const eventName of ['seeked', 'loadedmetadata', 'durationchange']) {
          video.addEventListener(eventName, () => setTimeout(() => publishPlaybackClock(true), 100));
        }
      }
    }
    return video;
  }

  function readInternalPresentationTimeSec(video) {
    const players = Array.from(document.querySelectorAll('disney-web-player'))
      .filter(player => player && player.isConnected !== false)
      .sort((a, b) => Number(b.mediaElement === video) - Number(a.mediaElement === video));

    for (const player of players) {
      try {
        const mediaPlayer = player.mediaPlayer;
        const timeline = mediaPlayer?.playbackSession?.timeline || mediaPlayer?.timeline;
        const playheadPositionMs = timeline?.playheadPositionMs;
        const zeroPositionMs = timeline?.zeroPositionProgramDateTimeMs;
        if (typeof playheadPositionMs !== 'number' || typeof zeroPositionMs !== 'number'
          || !Number.isFinite(playheadPositionMs) || !Number.isFinite(zeroPositionMs)) continue;

        const presentationTimeSec = (playheadPositionMs + zeroPositionMs) / 1000;
        if (presentationTimeSec >= 0 && presentationTimeSec <= 86400) return presentationTimeSec;
      } catch (_) { /* Disney player internals may change between releases. */ }
    }
    return null;
  }

  function publishPlaybackClock(force = false) {
    const video = getActiveVideo();
    if (!video || video.seeking || !Number.isFinite(video.currentTime)) return;

    const presentationTimeSec = readInternalPresentationTimeSec(video);
    if (!Number.isFinite(presentationTimeSec)) return;

    const payload = {
      presentationTimeSec,
      videoTimeSec: video.currentTime,
      source: 'playback-session',
      observedAt: performance.now()
    };
    const offsetFingerprint = Math.round((payload.presentationTimeSec - payload.videoTimeSec) * 20) / 20;
    const fingerprint = `${payload.source}:${offsetFingerprint}`;
    if (!force && fingerprint === lastClockFingerprint) return;
    lastClockFingerprint = fingerprint;

    window.postMessage({
      type: 'DISNEY_DUAL_PLAYBACK_CLOCK',
      payload
    }, location.origin);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data?.type === 'DISNEY_DUAL_CLOCK_REQUEST') publishPlaybackClock(true);
  });

  setTimeout(() => publishPlaybackClock(true), 0);
  setInterval(() => {
    refreshNavigationState();
    publishPlaybackClock(false);
  }, 500);
})();
