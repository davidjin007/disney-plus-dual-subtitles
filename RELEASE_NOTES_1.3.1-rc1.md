# Disney+ Dual Subtitles 1.3.1-rc1

This pre-release fixes dual-subtitle synchronization after seeking and makes Disney subtitle playlist updates safe across repeated seeks, language changes, and SPA navigation.

## What changed

- Hide stale extension subtitles immediately when a seek starts.
- Recover with Disney's whole-title playback clock or a validated closed-Shadow-DOM progress value.
- Refresh subtitle media playlists with `cache: "no-store"` after seeks.
- Cancel obsolete playlist and VTT requests; stale generations cannot publish cues.
- Anchor VTT cues with `X-TIMESTAMP-MAP` or a verified playlist segment time.
- Preserve sliding-window continuity only when playlist snapshots contain an overlapping segment.
- Retry failed subtitle segments and deduplicate exact cues without discarding same-start alternatives.
- Reject old network responses that finish after Disney+ navigates to another title or episode.

## Manual test

1. Disable the Chrome Web Store copy of the extension.
2. Extract the ZIP and load its root folder through `chrome://extensions` → Developer mode → Load unpacked.
3. Re-select the primary and secondary subtitle languages.
4. In *A Shop for Killers* S2E1, test 0:00 → 0:04 and 0:04 → 0:47, then observe through 0:51.
5. Test 0:51 → 0:41, 0:41 → 0:51, 0:51 → 10:24, and 10:24 → 0:51.
6. Cover playback and pause states, mouse dragging, and Disney's ±10-second controls.

Expected result: old extension cues hide within 200 ms after seeking and the correct target-time cue returns within one second when the subtitle track covers that time. The Console should contain no extension exception. Diagnostic lines begin with `[DDST-SEEK]` and contain no subtitle text, title, URL, Cookie, or token.
