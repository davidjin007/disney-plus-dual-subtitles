# Disney+ Dual Subtitles 1.3.0.3-fullscreen

This pre-release adds fullscreen feedback for manual subtitle timing adjustments while retaining the seek and playlist synchronization fixes from the earlier test release.

## Changes in this build

- Keep the `[` / `]` timing indicator visible in Disney+ fullscreen mode.
- Move the same indicator node between window and fullscreen containers without duplication.
- Preserve the existing signed 0.5-second adjustment, localized label, top-center appearance, and two-second display time.
- Remove fullscreen listeners and the indicator cleanly when the extension is disabled.

## Included synchronization fixes

- Hide stale extension subtitles while seeking and recover with a validated whole-title clock.
- Refresh subtitle media playlists after seeks with stale-request cancellation.
- Handle sliding playlists, VTT timestamp maps, retries, navigation generations, and exact cue deduplication.

## Manual test

1. Disable the Chrome Web Store copy and any earlier local test version.
2. Extract the ZIP and load its root folder through `chrome://extensions` → Developer mode → Load unpacked.
3. Verify `[` and `]` show the accumulated timing adjustment in window mode.
4. Enter Disney+ fullscreen and repeat; the same indicator should appear at the top center and disappear about two seconds after the last keypress.
5. Exit and re-enter fullscreen, then repeat the test with several rapid keypresses.

Chrome displays `1.3.0.3-fullscreen` from `manifest.json` on the extension card.
