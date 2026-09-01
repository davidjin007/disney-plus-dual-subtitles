(function (root) {
  'use strict';

  function fullscreenElement(documentRef) {
    return documentRef.fullscreenElement
      || documentRef.webkitFullscreenElement
      || documentRef.mozFullScreenElement
      || documentRef.msFullscreenElement
      || null;
  }

  function resolveOverlayHost(documentRef, activeVideo) {
    const fullscreen = fullscreenElement(documentRef);
    if (!fullscreen) return documentRef.body;

    const videoParent = activeVideo && activeVideo.parentElement;
    if (videoParent && typeof fullscreen.contains === 'function' && fullscreen.contains(videoParent)) {
      return videoParent;
    }

    return fullscreen;
  }

  function placeInOverlayHost(element, documentRef, activeVideo) {
    const host = resolveOverlayHost(documentRef, activeVideo);
    if (element && host && element.parentElement !== host) host.appendChild(element);
    return host;
  }

  function adjustManualDelay(delaySec, key) {
    if (key === '[') return delaySec - 0.5;
    if (key === ']') return delaySec + 0.5;
    return delaySec;
  }

  const api = { fullscreenElement, resolveOverlayHost, placeInOverlayHost, adjustManualDelay };
  root.DisneyDualUi = api;

  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
