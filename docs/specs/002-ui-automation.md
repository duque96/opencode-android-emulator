# 002 — UI snapshots, selectors and actions

- **Status:** Accepted (baseline, spec-as-is)
- **Last reviewed:** 2026-12-26
- **Code:** `src/ui-tree.ts`, `src/service.ts`, `src/adb.ts`, `src/tools.ts`, `src/workspace.ts`, `src/types.ts`
- **Tests:** `test/ui-tree.test.ts`, `test/service-fake.test.ts`, `test/adb.test.ts`, `test/workspace.test.ts`
- **ADRs:** [0001](../adr/0001-server-source-of-truth.md)

## Context

Agents inspect Android through a compact accessibility snapshot and act on it
with selectors or coordinates. The same mechanisms must also work for Flutter
(labels in `content-desc`, identifiers as `resource-id`) and survive transient
UI dumps while animations run.

## Goals

- Compact, numbered, safely masked snapshots with stable selector semantics.
- Reliable waiting for UI conditions without blocking panel interaction.
- Safe, validated touch/input actions targeting the current display.
- Strict workspace confinement for APK installation.

## Non-goals

- OCR/vision-based element detection or WebView DOM access.
- Multi-touch/pinch gestures or Unicode typing in this phase.
- Reading password field contents.
- Durable snapshots across app/screen changes (refs are short-lived).

## Requirements

### Snapshots

- **R1 — UI dump.** UI is read from `uiautomator dump`; transient failures are
  retried up to 3 attempts (450 ms, then 900 ms backoff) within the caller's
  timeout budget. Each dump writes a unique remote temporary file, then reads
  and deletes it in one POSIX-quoted `adb exec-out sh -c` command so concurrent
  waits/snapshots/taps cannot read a truncated XML.
- **R2 — Parsing.** XML entities (including `&#10;`) are decoded, invalid or
  zero-size nodes are dropped, and labels are whitespace-normalized.
- **R3 — Numbered snapshot.** Nodes are numbered `[1..N]` in screen order.
  Every node records `ref`, label, content-desc, text, hint, resource-id,
  class, package, clickable/checkable/checked/selected/enabled/focusable/
  focused/scrollable/password flags, bounds and center.
- **R4 — Compact vs full.** By default (`full: false`) the snapshot hides
  non-interactive layout containers and keeps nodes that have content-desc,
  text, hint, clickable/long-clickable/checkable/scrollable, editable/password,
  a non-layout resource-id, or a non-layout focusable flag. `full: true`
  includes every parsed node. The header shows display size, rotation,
  foreground focus, shown/total node counts, or a hint when the tree is empty.
- **R5 — Formatting and masking.** Lines use `[n]`, `desc=`, `text=`, `hint=`,
  `id=`, `<Class>` when useful, flags (`password`, `clickable`, `checked`/
  `unchecked`, `selected`, `focused`, `scrollable`, `disabled`) and
  `@(center) bounds=[l,t][r,b]`. Password fields are masked as `••••` and
  their raw contents never appear in the snapshot or result payload.
- **R6 — Cached refs.** The last snapshot per session/serial is cached for
  10 minutes. Taking a new snapshot or a successful `android_wait` replaces it.
  A ref tap/long-press/double-tap uses the cached snapshot and fails with
  `NO_SNAPSHOT` when missing/stale, `NOT_FOUND` for unknown refs, or
  `INVALID_ARGUMENT` for disabled nodes. Refs may become stale as soon as the
  screen changes.

### Selectors and waiting

- **R7 — Selector matching.** Selector fields are `id`, `desc`, `text`, `ref`
  and optional 1-based `index`.
  - `id` matches `resource-id` exactly first, then by substring.
  - `desc` matches `content-desc` exactly first, then case-insensitive substring.
  - `text` matches case-insensitive substring over `text`, `hint` and
    `content-desc`.
  - `ref` resolves the cached snapshot directly.
- **R8 — Selection preference.** When a selector resolves without an explicit
  `index`, enabled clickable matches are preferred; if none exist, enabled
  matches are preferred. If more than one remains, the action fails with
  `AMBIGUOUS` and lists candidates (up to 12). An explicit `index` skips the
  preference and indexes all raw matches; invalid/non-positive/out-of-range
  values fail with `INVALID_ARGUMENT`. A selector with no match fails with
  `NOT_FOUND`.
- **R9 — Fresh selector dumps.** Tap, long press and double tap by selector
  take a fresh UI dump before selecting, unless target is given by `ref` or
  coordinates. At least one target mode must be supplied for tap-like actions.
- **R10 — Wait.** `android_wait` accepts exactly one non-empty condition:
  `text`, `id`, `desc` (node matching as in R7) or `foreground`
  (case-insensitive substring of the focused `package/activity`). It polls
  every 200 ms, defaults to `timeoutMs` 5000 (clamped 100–60000 ms), passes the
  remaining budget to each poll, does not hold the device operation queue, and
  returns `{ matched: { ref, x, y, text?, desc?, resourceId?, clickable? } }`
  on the first match; for node matches the snapshot is cached so the returned
  `ref` can be used directly. On a node match it prefers enabled clickable,
  then enabled, then the first match. Exhaustion fails with `TIMEOUT`; abort
  fails with `CANCELLED`; lease changes surface the lease error.

### Actions and input

- **R11 — Coordinates.** Tap-like actions and swipes accept either `nx`/`ny`
  (0..1 normalized on the current logical display) or `x`/`y` pixels within
  the display bounds; invalid or missing pairs fail with `INVALID_ARGUMENT`.
  Normalized values are rounded and clamped into the display.
- **R12 — Tap gestures.** `android_tap` sends one touch tap. Long press sends a
  same-point hold with `durationMs` default 700 (clamped 300–10000 ms).
  Double tap sends two taps in one device-side shell command to stay within
  Android's double-tap window. All three return `{ kind, serial, x, y, via,
  ...nodeInfo }`.
- **R13 — Swipe.** `android_swipe` accepts `direction` (`up` = finger moves up),
  explicit normalized or pixel endpoints, and `durationMs` default 320
  (clamped 20–10000 ms). Direction vectors are fixed normalized paths.
- **R14 — Text and keys.** `android_type` accepts printable ASCII plus `\n`
  (sent as Enter); accents/emoji/non-ASCII fail with `UNSUPPORTED`. Key names
  map to Android keycodes (`back`, `home`, `recents`, `enter`, `escape`,
  `backspace`, `arrow_*`, `volume_*`, `power`, `wakeup`, `sleep`, `menu`,
  `search`, `space`, etc.) and numeric keycodes 0–1000 are accepted; unknown
  names fail with `INVALID_ARGUMENT`.
- **R15 — Launch.** `android_launch` requires `package` or a `url` with a
  scheme; `stop: true` force-stops the package first. Activity can be explicit
  or resolved from the package.
- **R16 — APK install.** `android_install` only installs `.apk` files inside the
  workspace root. Relative paths resolve against the workspace; traversal and
  symlinks resolving outside the workspace fail with `WORKSPACE`, missing files
  with `NOT_FOUND`, directories/non-`.apk` with `INVALID_ARGUMENT`. Installation
  runs `adb install -r` and returns path, relative path and output.
- **R17 — Logcat.** `android_logcat` returns the trailing `lines` entries
  (default 200, clamped 1–1000), optional case-insensitive `filter`, and
  extracts the latest `FATAL EXCEPTION` block (up to 80 lines) when present.
  `clear: true` clears the buffer first and requires permission.
- **R18 — Error model.** Mutating tool failures surface as Android errors with
  stable code and message; validation errors never touch the device.

## Acceptance scenarios

- **AC1:** A Flutter screen exposing labels only in `content-desc` is tap-able
  with `{ desc: "Channels" }`, and password XML text does not leak into output.
- **AC2:** A selector matching a header and a clickable button selects the
  button without `index`; with `index: 1` it selects the first raw match.
- **AC3:** `android_wait { id: "search_action_bar" }` returns a ref that taps
  the search bar without a second snapshot; a missing condition times out.
- **AC4:** Installing `../outside.apk`, a symlink escaping the workspace, or a
  non-`.apk` file is rejected without calling adb.
- **AC5:** Swiping `up` moves the finger from 72% to 28% of the screen height.

## Test traceability

| Requirement | Verification |
|---|---|
| R1, R2 | `test/ui-tree.test.ts` — XML entities, bounds/zero-size parsing; `test/adb.test.ts` — exec-out quoting; live tests in `test/live.integration.test.ts` |
| R3–R5 | `test/ui-tree.test.ts` — numbered snapshot/masking, formatted text, compact vs full, scrollable containers, empty snapshot |
| R6–R9 | `test/ui-tree.test.ts` — selector matching/preference/ambiguity/refs; `test/service-fake.test.ts` — wait caching/ref tap, malformed action payloads, "taps, long-presses and double-taps selectors using a fresh dump and prefers clickable nodes" |
| R10 | `test/service-fake.test.ts` — "waits for nodes/foreground, caches the matched snapshot and times out" |
| R11–R13 | `test/service-fake.test.ts` — action validation, long press/double tap/touch coordinates, "resolves swipe directions to fixed vectors and clamps duration" |
| R14 | `test/adb.test.ts` — ASCII input encoding/rejection; `test/ui-tree.test.ts` — key name mapping; `test/service-fake.test.ts` — invalid key payloads |
| R15 | `test/service.test.ts` — actions require attachment; `test/service-fake.test.ts` — malformed actions; live mutation test gated by `ANDROID_EMULATOR_LIVE_MUTATE=1` |
| R16 | `test/workspace.test.ts` — relative/absolute acceptance and traversal/symlink/non-apk rejection |
| R17 | `test/adb.test.ts` — "returns trailing logcat lines and applies case-insensitive filtering"; `test/tools.test.ts` — "extracts the latest fatal crash block from logcat output"; `test/live.integration.test.ts` — logcat read (gated) |
| R18 | `test/service-fake.test.ts` — "validates malformed action payloads without touching the device"; `test/service.test.ts` |

## Open questions

- None for the baseline. Unicode IME and multi-touch gestures need new specs.
