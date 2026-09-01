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

  function ensureToastInOverlayHost(documentRef, activeVideo, createToast) {
    const toast = documentRef.getElementById('disney-dual-toast') || createToast();
    placeInOverlayHost(toast, documentRef, activeVideo);
    return toast;
  }

  function createFullscreenPlacementLifecycle(documentRef, onFullscreenChange) {
    const eventNames = ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'];
    let registered = false;

    function handleFullscreenChange() {
      onFullscreenChange();
    }

    return {
      register() {
        if (registered) return;
        eventNames.forEach(eventName => documentRef.addEventListener(eventName, handleFullscreenChange));
        registered = true;
      },
      unregister() {
        if (!registered) return;
        eventNames.forEach(eventName => documentRef.removeEventListener(eventName, handleFullscreenChange));
        registered = false;
      }
    };
  }

  function adjustManualDelay(delaySec, key) {
    if (key === '[') return delaySec - 0.5;
    if (key === ']') return delaySec + 0.5;
    return delaySec;
  }

  const api = {
    fullscreenElement,
    resolveOverlayHost,
    placeInOverlayHost,
    ensureToastInOverlayHost,
    createFullscreenPlacementLifecycle,
    adjustManualDelay
  };
  root.DisneyDualUi = api;

  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
