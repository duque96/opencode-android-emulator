# ADR 0002 — Local-first MJPEG streaming with screencap fallback

- **Status:** Accepted
- **Date:** 2026-12-26
- **Specs:** [003](../specs/003-live-streaming-rpc.md)

## Context

Developers need to watch and interact with an Android emulator inside OpenCode
Desktop. The GUI contract exposes `Process` and `Images` services but no video
decoder or network capability, and the Desktop app must request minimal
permissions. `adb exec-out screencap -p` works everywhere but only yields a few
frames per second; emulator capture is much faster when decoded and scaled with
`ffmpeg`.

## Decision

- The panel captures frames **locally** in the Desktop half using
  `Process.Spawn` for `adb` and `ffmpeg`, and paints them with
  `Images.CreateSurface` / `Images.UpdateEncodedAsync`. This requires the
  OpenCode server to be local to the Desktop app.
- Default backend selection is `streamMode: "auto"`:
  1. when `ffmpeg` and `Process` are available, run
     `adb exec-out screenrecord --output-format=h264 --bit-rate 4000000 --size WxH ... -`
     (stream width and current orientation from `dumpsys window displays`, snapped to multiples of 16) into `ffmpeg` producing MJPEG
     frames scaled to `streamWidth` (default 540, even, 240–1080);
  2. coalesce to the latest pending frame, cap acceptance in JS to
     `streamFps` (default 60), and inject an Annex-B AUD after 120 ms of
     silence to flush the last frame;
  3. after two consecutive runs without frames in `auto`, fall back to the
     `screencap` polling backend (default 500 ms).
- `streamMode: "mjpeg"` is strict and returns an explicit error when ffmpeg or
  `Process` is unavailable or the pipeline keeps failing. `streamMode:
  "screencap"` forces PNG polling.
- Remote servers show a notice in the panel instead of capturing frames on the
  wrong machine. Agent tools still work through the server.
- Desktop capabilities remain only `process` and `server-rpc`.

## Consequences

- No network permission, no server-side video encoding, no extra binary on the
  server beyond the local tools.
- Smooth streaming is best-effort local; remote video transport is a separate
  future decision.
- The MJPEG path depends on host `ffmpeg` and on the emulator/ffmpeg timing
  behavior, so the streaming protocol is covered by dedicated unit and live
  tests.
- Image surfaces must be recreated on size changes and released after in-flight
  uploads, which adds lifecycle code in `gui/stream.js`.

## Alternatives considered

- **Polling `screencap` only.** Simple and universal, but ~2–4 fps is too slow
  for meaningful interaction.
- **Encode on the server and send frames over RPC.** Adds server load and video
  transport/permission scope; rejected for the local-first MVP.
- **Hardware video decode/WebCodecs or scrcpy integration.** Better long-term
  path for 1080p60, but requires a new GUI embedding contract and a larger
  change; deferred.

## References

- `gui/stream.js`, `gui/options.js`, `gui/state.js`, `gui/plugin.toml`
- Tests: `test/gui-stream.test.ts`, `test/gui-runtime.test.ts`,
  `test/stream-live.integration.test.ts`
