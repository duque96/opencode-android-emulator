# 003 — Live streaming and GUI RPC

- **Status:** Accepted (baseline, spec-as-is)
- **Last reviewed:** 2026-12-26
- **Code:** `src/rpc.ts`, `src/index.ts`, `gui/init.js`, `gui/panel.js`, `gui/state.js`, `gui/stream.js`, `gui/rpc.js`, `gui/options.js`, `gui/plugin.toml`
- **Tests:** `test/gui-contract.test.ts`, `test/gui-runtime.test.ts`, `test/gui-stream.test.ts`, `test/options-discovery.test.ts`, `test/stream-live.integration.test.ts`
- **ADRs:** [0002](../adr/0002-local-first-mjpeg-streaming.md), [0001](../adr/0001-server-source-of-truth.md)

## Context

OpenCode Desktop renders the side panel while the server plugin owns device
leases and tools. The panel must stay responsive for pointer/keyboard input,
show a live screen with a graceful fallback when `ffmpeg` is unavailable, and
not require network capture permissions. The GUI half is loaded from an
`opencode.json(c)` entry and uses the `process` and `server-rpc` capabilities.

## Goals

- A small, versioned RPC contract between GUI and server.
- Panel open/close/toggle requested by the agent through `android_panel`.
- Smooth local MJPEG stream when available, explicit behavior for strict
  `mjpeg`, and `screencap` polling fallback.
- Low-latency live touch forwarding and keyboard forwarding with bounded work.
- Session workspace routing (`directory`) so GUI RPC hits the right server
  location instance.

## Non-goals

- Remote video transport or TUI in this phase.
- Multi-touch, pinch or long-press gestures from the panel surface.
- Sending screenshots/crashes into chat or filmstrip UI.
- Streaming when the OpenCode server is remote (the panel shows a notice).

## Requirements

### RPC contract

- **R1 — Identity and methods.** The RPC id is `android-emulator` across
  `src/rpc.ts`, `gui/rpc.js` and `gui/plugin.toml`. Methods:
  - `state({ sessionID })` → session state (`device`, `tools`)
  - `devices({ sessionID?, refresh? })` → devices, AVDs, tools, errors
  - `attach({ sessionID, serial?, avdName?, boot? })` → session state
  - `detach({ sessionID })` → session state
  - `action({ sessionID, action })` → action result; allowed kinds are `tap`,
    `swipe`, `key`, `text`, `touch`
- **R2 — Errors.** RPC failures use type `android_error` carrying code,
  message and optional details. The GUI unwraps either `output` bodies or
  `android_error` responses and surfaces the message/code as an Error.
- **R3 — Panel event.** The `panel` event payload is
  `{ action: "open" | "close" | "toggle", sessionID?: string }`. The
  `android_panel` tool validates `action` (default `open`), requires the tool
  to return immediately after emitting the event, and reports
  `Android panel <opened|closed|toggled> (requested from OpenCode Desktop).`
  The GUI listens for `rpc.android-emulator.panel` and calls
  `Layout.OpenPanel` / `ClosePanel` / `TogglePanel` for panel id `android`,
  passing `{ sessionId }` when present; a window without the panel ignores it.
- **R4 — Desktop manifest.** `gui/plugin.toml` declares id `android-emulator`,
  version `0.2.0`, GUI contract `1.22`, entry `init.js`, license MIT and
  capabilities `["process", "server-rpc"]`. Only host-loadable files
  (`.toml`, `.js`, `.jsx`, `.ts`, `.tsx`, `.json`, `.html`, `.css`, `.wgsl`,
  `.svg`) under 2 MiB each are shipped under `gui/`.

### GUI window and runtime

- **R5 — Panel registration.** `init.js` registers a launcher panel (`id:
  "android"`, width 420, icon `device`), the `open` command (`/android`,
  `Mod+Alt+A`, keywords `android emulator adb mobile flutter device`) and
  locale strings from `gui/locales/en.json`. Panel visibility reconciliation
  treats panel states `selected` and `visible` as active for the session and
  `listed`/`closed` as inactive.
- **R6 — Session routing.** All GUI RPC calls include `directory` equal to the
  session workspace directory when known. The GUI re-syncs session state every
  2 seconds while visible and local, loads devices, tracks leases, and updates
  the stream target. RPC timeouts: state 15 s, devices 20 s, attach 300 s,
  detach 30 s, action 30 s, live touch 15 s.
- **R7 — Local only.** The panel checks `Server.IsLocal()`. When false it
  shows the remote notice and does not capture frames; the agent tools still
  work through the server. Missing `Process`/`Images` services produce an
  explicit panel error instead of throwing.
- **R8 — Device picker and attach/detach.** Device choices list the active
  lease, online/listed adb devices (marking busy/non-online states) and stopped
  AVDs. Initial selection picks the lease, else a single online non-busy
  device, else a single stopped AVD when the emulator is available. Attach
  sends `serial` or `avdName`; failures keep the user's selection and show the
  action error. Detach clears the lease and leaves the emulator running.
- **R9 — Panel actions.** The panel sends tap/swipe/touch/key/text through
  `action` RPC using the shared service validation. Pointer input is forwarded
  live as `touch` `down`/`move`/`up` with normalized coordinates. Consecutive
  `move` commands are coalesced to the newest pointer position; a queued `move`
  before `up` is dropped because `up` carries the final point. Scroll events
  are throttled to one swipe per 350 ms; `dy > 0` maps to `up` (`dy < 0` to
  `down`) and `dx > 0` maps to `left` (`dx < 0` to `right`). Keydown maps Enter/Backspace/Escape/Tab/Delete/arrows to key
  actions and printable ASCII text to text actions; modified keys are ignored.
  Input requires an active lease and no busy operation.
- **R10 — Stream lifecycle.** The stream is created lazily from a config key
  including ffmpeg path, `streamMode`, width, fps, JPEG quality, poll interval
  and capture timeout; a key change disposes and recreates it. Only an active
  visible local viewer with a lease and `tools.adb` + `tools.adbPath` gets a
  stream target `{ sessionID, serial, adbPath }`; otherwise the target is
  cleared. On session switch or dispose the stream is disposed. Frame changes
  notify the panel to re-render.

### Streaming backends

- **R11 — Backend selection.** `streamMode` is `auto` (default),
  `mjpeg` or `screencap`. MJPEG requires `Process.Spawn`, `Images` and a
  resolved `ffmpegPath`. In `auto`, MJPEG is used when available and failures
  fall back to `screencap`; in `screencap`, polling is always used; in `mjpeg`,
  missing prerequisites return an `unavailable` backend with an explicit error
  and pipeline failures do not silently fall back.
- **R12 — MJPEG pipeline.** Capture uses
  `adb -s <serial> exec-out screenrecord --output-format=h264 --bit-rate 4000000 [--size WxH] --time-limit 0 -`
  piped to `ffmpeg` (`h264` input, low-delay/1 thread/32-byte probe, scale to
  `streamWidth` with fast bilinear, `mjpeg -threads 1 -q:v <quality>`,
  `image2pipe` stdout). Before starting the pipeline the GUI reads the display
  size with `adb shell dumpsys window displays` (`cur=WxH`, current orientation;
  fallback `wm size`, preferring `Override size`, 3 s timeout); when known it
  passes `--size` with the stream width and matching display height snapped to
  multiples of 16 (capped to the display width, landscape included), so the
  guest H.264 encoder does not encode the full panel. If the queries fail it captures at the display
  size. No
  `fps` filter is used; frames are parsed incrementally as JPEG (each chunk
  scanned once, each frame copied once), coalesced to the newest pending frame
  while a decode is in flight, rate limited in JS to `streamFps` (default 60,
  clamped 1–60), and written with `Images.UpdateEncodedAsync`. On 120 ms of
  silence an Annex-B AUD (`00 00 00 01 09 f0`) is injected to flush the last
  frame; a single watchdog timer is re-checked while chunks flow instead of
  creating a task per chunk, and if the bytes after the AUD do not start at a
  NAL boundary (when checked) the pipeline restarts.
- **R13 — Retry and fallback.** A pipeline run that produces no new frames
  increments a failure counter; a produced frame resets it. At 2 consecutive
  failures `auto` switches to the `screencap` poller. In `mjpeg` the stream
  stops with the error instead. Old image surfaces are released safely after
  in-flight uploads complete.
- **R14 — Screencap polling.** Every `streamPollMs` (default 500 ms, minimum
  150 ms) the GUI runs `adb -s <serial> exec-out screencap -p`, decodes PNG
  size, creates/resizes an image surface, paints with
  `Images.UpdateEncodedAsync`; after errors the delay is at least `pollMs` and
  1000 ms. Target serial or adb path changes reset the surface/pipeline.
- **R15 — Stream telemetry and options.** Stream snapshots expose `active`,
  `serial`, `image`, `width`, `height`, `fps` (2 s sliding window), `frames`,
  `capturing`, `error` and `backend` (`screenrecord`, `screencap`,
  `unavailable`, or empty). GUI option defaults: `streamPollMs` 500
  (150–10000), `captureTimeoutMs` 10000 (1000–600000), `streamWidth` 540
  (240–1080, rounded even), `streamFps` 60 (1–60), `streamJpegQuality` 5
  (2–20), `streamMode` `auto`.

## Acceptance scenarios

- **AC1:** Calling `android_panel({ action: "open" })` emits the panel event and
  the Desktop window opens the `android` panel for that session.
- **AC2:** With a remote server flag, the panel shows `panel.remoteTitle` /
  `panel.remoteUnsupported`, calls reconcile, and starts no capture.
- **AC3:** A configured workspace directory is sent on `state`, `devices`,
  `attach` and `action` RPC options so the session lease is found.
- **AC4:** With `ffmpeg` present, H.264 chunks produce MJPEG frames; with
  silence an AUD is injected and a frame is flushed; after two empty failures in
  `auto` the backend switches to `screencap`.
- **AC5:** In `mjpeg` mode without ffmpeg the panel shows an explicit error and
  does not silently use screencap.

## Test traceability

| Requirement | Verification |
|---|---|
| R1, R4 | `test/gui-contract.test.ts` — manifest, RPC id, panel event wiring, icons/locales, package layout |
| R2 | `test/gui-contract.test.ts` — "unwraps RPC success bodies and surfaces Android errors" |
| R3 | `test/gui-contract.test.ts` — "wires the panel action event between the server tool and the GUI window"; live manual `android_panel` toggle |
| R5 | `test/gui-runtime.test.ts` — panel render, empty/device/busy states, panel visibility states |
| R6 | `test/gui-runtime.test.ts` — "routes RPC calls to the session workspace directory so the lease is found"; "selects the only stopped AVD, attaches, streams target and detaches" |
| R7, R8 | `test/gui-runtime.test.ts` — remote notice, failed attach keeps selection, busy/error states |
| R9 | `test/gui-runtime.test.ts` — pointer gestures map to live touch down/move/up actions, key/text mapping, "throttles scroll swipes and maps scroll/axis directions"; `test/gui-stream.test.ts` — frame updates |
| R10, R11 | `test/gui-contract.test.ts` — GUI options; `test/gui-stream.test.ts` — screencap/MJPEG backends and fallback; `test/gui-runtime.test.ts` — target creation/disposal |
| R12 | `test/gui-stream.test.ts` — "pipes H.264 to ffmpeg, paints MJPEG frames, injects AUD on silence...", AUD boundary classification, frame coalescing; `test/stream-live.integration.test.ts` (`ANDROID_EMULATOR_LIVE_STREAM=1`, gated) |
| R13 | `test/gui-stream.test.ts` — fallback on missing frames, explicit mjpeg error, surface creation error handling |
| R14, R15 | `test/gui-stream.test.ts` — screencap frames, resize/release, error recovery; `test/gui-contract.test.ts` — option defaults/clamps |

## Open questions

- Remote transport (RPC/WebRTC/WebCodecs) is intentionally unspecified until a
  future spec. Desktop contract version compatibility beyond 1.22 is not
  asserted automatically.
