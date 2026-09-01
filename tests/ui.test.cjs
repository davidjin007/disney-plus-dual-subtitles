const test = require('node:test');
const assert = require('node:assert/strict');

let ui = {};
try {
  ui = require('../js/ui.js');
} catch (_) {
  // The first TDD run deliberately reaches this branch before the module exists.
}

function makeNode(name) {
  return {
    name,
    parentElement: null,
    children: [],
    appendChild(node) {
      if (node.parentElement) {
        const index = node.parentElement.children.indexOf(node);
        if (index >= 0) node.parentElement.children.splice(index, 1);
      }
      this.children.push(node);
      node.parentElement = this;
      return node;
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some(child => child.contains(node));
    }
  };
}

function makeDocument() {
  const body = makeNode('body');
  const listeners = new Map();

  function findById(node, id) {
    if (node.id === id) return node;
    for (const child of node.children) {
      const match = findById(child, id);
      if (match) return match;
    }
    return null;
  }

  return {
    body,
    fullscreenElement: null,
    getElementById(id) {
      return findById(body, id) || (this.fullscreenElement && findById(this.fullscreenElement, id));
    },
    addEventListener(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      listeners.get(name)?.delete(handler);
    },
    listenerCount(name) {
      return listeners.get(name)?.size || 0;
    },
    dispatch(name) {
      for (const handler of listeners.get(name) || []) handler();
    }
  };
}

test('uses document body as the overlay host outside fullscreen', () => {
  const document = makeDocument();
  const videoParent = makeNode('video parent');
  const video = makeNode('video');
  videoParent.appendChild(video);

  assert.equal(typeof ui.resolveOverlayHost, 'function');
  assert.equal(ui.resolveOverlayHost(document, video), document.body);
});

test('uses the active video parent when it is inside the fullscreen element', () => {
  const document = makeDocument();
  const fullscreen = makeNode('fullscreen');
  const videoParent = makeNode('video parent');
  const video = makeNode('video');
  fullscreen.appendChild(videoParent);
  videoParent.appendChild(video);
  document.fullscreenElement = fullscreen;

  assert.equal(ui.resolveOverlayHost(document, video), videoParent);
});

test('falls back to the fullscreen element when the video parent is outside it', () => {
  const document = makeDocument();
  const fullscreen = makeNode('fullscreen');
  const videoParent = makeNode('video parent');
  const video = makeNode('video');
  videoParent.appendChild(video);
  document.fullscreenElement = fullscreen;

  assert.equal(ui.resolveOverlayHost(document, video), fullscreen);
});

test('moves one overlay node from window to fullscreen and back', () => {
  const document = makeDocument();
  const fullscreen = makeNode('fullscreen');
  const videoParent = makeNode('video parent');
  const video = makeNode('video');
  const overlay = makeNode('overlay');
  fullscreen.appendChild(videoParent);
  videoParent.appendChild(video);

  assert.equal(typeof ui.placeInOverlayHost, 'function');
  assert.equal(ui.placeInOverlayHost(overlay, document, video), document.body);
  assert.equal(overlay.parentElement, document.body);

  document.fullscreenElement = fullscreen;
  assert.equal(ui.placeInOverlayHost(overlay, document, video), videoParent);
  assert.equal(overlay.parentElement, videoParent);

  document.fullscreenElement = null;
  assert.equal(ui.placeInOverlayHost(overlay, document, video), document.body);
  assert.equal(overlay.parentElement, document.body);
});

test('repeated placement preserves the same node identity', () => {
  const document = makeDocument();
  const overlay = makeNode('overlay');

  ui.placeInOverlayHost(overlay, document, null);
  const firstReference = document.body.children[0];
  ui.placeInOverlayHost(overlay, document, null);

  assert.equal(document.body.children.length, 1);
  assert.equal(document.body.children[0], overlay);
  assert.equal(document.body.children[0], firstReference);
});

test('creates and attaches the first toast before document lookup can find it', () => {
  const document = makeDocument();
  let createdToast = null;

  assert.equal(typeof ui.ensureToastInOverlayHost, 'function');
  const toast = ui.ensureToastInOverlayHost(document, null, () => {
    createdToast = makeNode('toast');
    createdToast.id = 'disney-dual-toast';
    return createdToast;
  });

  assert.equal(toast, createdToast);
  assert.equal(toast.parentElement, document.body);
  assert.equal(document.getElementById('disney-dual-toast'), createdToast);
});

test('fullscreen placement lifecycle registers once and unregisters on cleanup', () => {
  const document = makeDocument();
  let placements = 0;

  assert.equal(typeof ui.createFullscreenPlacementLifecycle, 'function');
  const lifecycle = ui.createFullscreenPlacementLifecycle(document, () => { placements += 1; });
  lifecycle.register();
  lifecycle.register();

  assert.equal(document.listenerCount('fullscreenchange'), 1);
  assert.equal(document.listenerCount('webkitfullscreenchange'), 1);
  document.dispatch('fullscreenchange');
  document.dispatch('webkitfullscreenchange');
  assert.equal(placements, 2);

  lifecycle.unregister();
  assert.equal(document.listenerCount('fullscreenchange'), 0);
  assert.equal(document.listenerCount('webkitfullscreenchange'), 0);
  document.dispatch('fullscreenchange');
  assert.equal(placements, 2);
});

test('adjusts the manual subtitle delay in signed half-second steps', () => {
  assert.equal(typeof ui.adjustManualDelay, 'function');
  assert.equal(ui.adjustManualDelay(0, ']'), 0.5);
  assert.equal(ui.adjustManualDelay(0, '['), -0.5);
  assert.equal(ui.adjustManualDelay(-0.5, ']'), 0);
  assert.equal(ui.adjustManualDelay(1, 'x'), 1);
});
