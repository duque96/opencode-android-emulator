# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- README documents installing directly from GitHub with
  `opencode plugin add github:duque96/opencode-android-emulator` (no manual
  clone), alongside the local clone + `npm run setup` flow.

### Changed

- Stream performance: `streamFps` now defaults to 60 (clamped 1–60);
  `screenrecord` captures at the stream width (`--size` from the current display
  size, snapped to multiples of 16) so the emulator encodes far fewer pixels; the MJPEG parser scans each chunk once and
  copies each frame once; the AUD silence watchdog uses a single timer instead
  of a task per H.264 chunk.
- README screenshot gallery now shows the Android panel inside OpenCode Desktop
  (live stream, home screen and detached device picker) instead of the removed
  emulator-only screenshot files.

## [0.2.0] - 2026-12-27

Initial public release.

### Added

- **OpenCode Desktop side panel** with live Android screen streaming, device
  and AVD picker, attach/detach controls, Back/Home/Recents buttons, and
  pointer/keyboard forwarding.
- **Smooth local stream** via `adb screenrecord` H.264 → `ffmpeg` MJPEG with
  latest-frame coalescing, fps cap, AUD silence flush, and automatic fallback
  to `screencap` polling.
- **Agent tools** in the `android` namespace: panel, devices, attach/detach,
  screenshot, snapshot, wait, tap, long press, double tap, swipe, type, key,
  launch, install, logcat, and AVD management.
- **Numbered accessibility snapshots** with compact/full modes, password
  masking, selector preference for enabled clickable nodes, cached refs, and
  timed waits with foreground matching.
- **Bundled `android-emulator` skill** with the inspect → act → verify loop and
  Flutter/Android pitfalls.
- **`npm run setup` installer** for OpenCode JSONC config: preserves comments
  and settings outside `plugins`, merges options, creates timestamped backups,
  preserves file modes and symlink targets, checks the Android toolchain, and
  supports `--dry-run`, `--avd`, `--option`, `--uninstall`, and `--config`.
- **Baseline specifications and ADRs** under `docs/specs/` and `docs/adr/`,
  covering device sessions, UI automation, live streaming/RPC, installation
  and permissions.
- **GitHub Actions CI** running type checks, unit/contract tests, installer
  smoke check and `npm pack --dry-run` on pushes to `main` and pull requests.

### Fixed

- GUI RPC requests now carry the session workspace directory so the server
  resolves the correct location-scoped lease.
- `dumpUiXml` uses a unique remote temp file and POSIX-quoted `exec-out`
  commands, avoiding races between concurrent snapshots, waits and selector
  taps.
- Wait timeouts are bounded by the caller's timeout budget.
- Server-side emulator operations serialize per device and reject stale queued
  actions after re-attach.

### Known limitations

- Live panel streaming requires a local OpenCode server.
- One device per session and one lease per device.
- `android_type` supports printable ASCII only; Unicode IME support is planned.
- No scrcpy/TUI, filmstrip, wireless ADB or chat attachments yet.
- `FLAG_SECURE` screens are not captured or bypassed.
