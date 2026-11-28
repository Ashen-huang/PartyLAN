# Filter Own Page Audio During System Share Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the existing choice to share or omit capture audio, and ask supported browsers to remove PartyLAN's own page audio from full-screen system audio.

**Architecture:** Keep system capture requested with `systemAudio: 'include'` so the browser picker can expose its audio choice. Add `restrictOwnAudio: true` only when system audio is selected and the browser reports support; leave app-window and audio-off behavior intact.

**Tech Stack:** Injected browser JavaScript, Node.js built-in test runner.

---

### Task 1: Verify capture constraints and preserve audio selection

**Files:**
- Modify: `server/screego/deploy/inject.js`
- Modify: `server/test_web_unified_sfu_integration.mjs`
- Modify: `server/screego/deploy/nginx-screego.conf`
- Modify: `server/test_web_share_audio_integration.mjs`

- [x] **Step 1: Add a failing integration test**

Expose `buildDisplayMediaRequest` through the existing VM test harness, report support for `restrictOwnAudio`, then assert the system request keeps `systemAudio: 'include'` and sets `audio.restrictOwnAudio` to `true`. Assert an audio-off request still has `audio: false`, and that an unsupported browser receives no `restrictOwnAudio` property.

- [x] **Step 2: Run the focused test and confirm it fails**

Run: `node --test --test-name-pattern=system server/test_web_unified_sfu_integration.mjs`

Expected: FAIL because `buildAudioConstraints` does not currently set `restrictOwnAudio`.

- [x] **Step 3: Add feature-detected filtering and cache busting**

In `buildAudioConstraints`, request the filter only when `options.systemAudioEnabled` is true and `navigator.mediaDevices.getSupportedConstraints().restrictOwnAudio` is true. Do not change `systemAudio: 'include'`, `windowAudio: 'exclude'`, or the audio-off branch. Change the injected `inject.js` cache key in `nginx-screego.conf` to `web-voice-v2-20261107`.

- [x] **Step 4: Run focused and related tests**

Run: `node --test --test-name-pattern=system server/test_web_unified_sfu_integration.mjs`

Expected: PASS for supported and unsupported browsers, with audio-off remaining disabled.

Run: `node --test server/test_web_share_audio_policy.mjs server/test_web_share_audio_integration.mjs`

Expected: PASS, including system audio remaining selectable through the existing capture preferences.
