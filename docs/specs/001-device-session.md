# 001 — Device sessions, leases and lifecycle

- **Status:** Accepted (baseline, spec-as-is)
- **Last reviewed:** 2026-12-26
- **Code:** `src/service.ts`, `src/emulator.ts`, `src/adb.ts`, `src/errors.ts`, `src/index.ts`
- **Tests:** `test/service-fake.test.ts`, `test/service.test.ts`, `test/emulator.test.ts`, `test/live.integration.test.ts`
- **ADRs:** [0001](../adr/0001-server-source-of-truth.md)

## Context

The server plugin owns the only authoritative view of which device belongs to
which session. Both the agent tools and the Desktop panel act on that same
lease. Device operations can be slow (ADB, boot) and must not interleave on the
same serial or leak a device after a failed or cancelled boot.

## Goals

- One exclusive lease per device at a time, scoped to a session.
- Deterministic attach target resolution with safe AVD boot and cancel paths.
- Serialized per-device operations that never run on a replaced lease.
- Clean release on detach, session deletion/archival, shutdown or failed boot.

## Non-goals

- Multiple simultaneously attached devices per session.
- Wireless ADB pairing, device discovery beyond `adb devices`.
- Creating or editing AVDs with `avdmanager` (only list/boot/stop).
- Powering off physical devices.

## Requirements

- **R1 — Session state.** For each session ID the service exposes `device`
  (active `LeaseInfo` or `null`) and detected `tools`. A session has at most one
  device. A `LeaseInfo` records `id`, `serial`, `kind`, optional `avdName`,
  `model`, `androidVersion`, `display` and `attachedAt`.
- **R2 — Exclusive lease.** A device serial can be leased to at most one session
  in the server process. Attaching it from another session fails with
  `DEVICE_BUSY`. Re-attaching the same session safely replaces its previous
  lease after the new target metadata is read successfully.
- **R3 — Attach target resolution.** Request precedence is `serial`, then
  `avdName`, then automatic selection:
  - `serial` must be listed by `adb devices` and in online state `device`;
    otherwise `DEVICE_NOT_FOUND` or `DEVICE_OFFLINE`.
  - `avdName` attaches a running AVD; if stopped it boots only when `boot` is
    not `false` and the request is allowed to boot.
  - Without a target, online emulators form the candidate pool (falling back to
    all online devices only when no emulator is online): one candidate is
    chosen automatically; multiple candidates fail with `INVALID_ARGUMENT`.
  - With no online device, the configured `defaultAvd` or the single available
    AVD is booted when booting is allowed; otherwise `NO_DEVICE` explains the
    available options.
- **R4 — Boot approval.** Booting an AVD through `android_attach` requires
  `android_lifecycle` permission. `boot: false` never boots a stopped AVD.
  The service rejects a boot that was not explicitly allowed with
  `BOOT_NOT_APPROVED`. The panel is a human client and may boot through RPC
  without agent permission.
- **R5 — Boot behavior.** AVD boot uses a headless emulator by default
  (`headless: true`, `-no-window`), `gpu: "host"` by default, and the
  `noSnapshotLoad`, `noBootAnim` and `noAudio` options. Boot succeeds when the
  spawned serial appears online and `sys.boot_completed` becomes `1`. If the
  emulator process exits first, the operation fails with `EMULATOR_EXIT`; if
  the boot exceeds `bootTimeoutMs`, it fails with `BOOT_TIMEOUT` and attempts
  to kill the spawned emulator.
- **R6 — Cancellation and cleanup.** Detaching while an attach is in flight
  aborts the attach with `CANCELLED`, kills an emulator it started and waits
  for it to disappear from `adb devices`. A cancelled or failed boot must not
  leave a lease or ghost emulator behind.
- **R7 — Queue and lease binding.** Device actions, snapshots, input, install
  and logcat are serialized in a per-device queue; boot/stop lifecycle runs in a
  lifecycle queue. Every queued operation revalidates that the session still
  holds the same serial before running and fails with `DEVICE_CHANGED` if the
  session was re-attached while waiting. Operations from sessions without a
  lease fail with `DEVICE_NOT_ATTACHED`.
- **R8 — Display metadata.** Attach reads logical display size and rotation
  (`wm size` plus rotation from `dumpsys input`) and caches it for 1.5 s unless
  forced. Lease metadata stores that display at attach time. Missing display
  information is `ADB_ERROR`.
- **R9 — Detach and session release.** `detach` releases the session lease and
  does not stop a running emulator. Session deletion/archival events also
  release the session lease. Plugin disposal releases all leases.
- **R10 — AVD management.** `android_avd list` reports devices/AVDs without
  attaching. `start` boots the requested, default or single AVD headless without
  attaching and requires `android_lifecycle`. `stop` requires
  `android_lifecycle`, accepts an emulator serial or AVD name, and only stops
  `emulator-*` devices; it never stops physical devices.
- **R11 — Tool detection.** `adb`, `emulator`, `avdmanager` and `ffmpeg` are
  discovered from explicit options, env overrides, `PATH`, and standard SDK
  locations. Missing tools produce `TOOLS_MISSING` only when the requested
  operation needs them; `android_devices` still reports available devices and
  missing-tool messages.

## Contracts and errors

- Stable error codes include `TOOLS_MISSING`, `DEVICE_NOT_FOUND`,
  `DEVICE_OFFLINE`, `DEVICE_NOT_ATTACHED`, `DEVICE_BUSY`, `DEVICE_CHANGED`,
  `BOOT_NOT_APPROVED`, `BOOT_TIMEOUT`, `EMULATOR_EXIT`, `CANCELLED`,
  `INVALID_ARGUMENT`, `ADB_ERROR`.
- `attach` returns `SessionState`; `detach` returns the cleared state;
  `listDevices` returns `devices`, `avds`, `tools` and non-fatal `errors`.

## Acceptance scenarios

- **AC1:** With one online emulator, attaching with no target leases it to the
  session; a second session attempting the same serial gets `DEVICE_BUSY`.
- **AC2:** A tap queued behind a slow screenshot, followed by a re-attach to a
  different serial, fails with `DEVICE_CHANGED` and sends no input.
- **AC3:** Detaching during an AVD boot cancels the attach, kills the spawned
  emulator and leaves no lease; another session can then attach that serial.
- **AC4:** `android_avd stop` rejects a physical serial and stops a running
  emulator after `detach`.

## Test traceability

| Requirement | Verification |
|---|---|
| R1, R2 | `test/service-fake.test.ts` — "enforces one lease per device across sessions" |
| R3, R4 | `test/service-fake.test.ts` — "requires allowBoot permission before booting and reports missing emulator first"; `test/service.test.ts` — "requires an attached device for actions and snapshots", "refuses attach cleanly when adb is missing" |
| R5 | `test/emulator.test.ts` — boot timeout, emulator exit, emulator disappearance; `test/live.integration.test.ts` (`ANDROID_EMULATOR_LIVE_BOOT=1`, skipped by default) |
| R6 | `test/service-fake.test.ts` — "cancels an in-flight AVD boot on detach, kills the emulator and leaves no ghost lease"; `test/emulator.test.ts` — abort and lingering offline entry |
| R7 | `test/service-fake.test.ts` — "does not run a queued operation on a device the session switched to" |
| R8, R9 | `test/service-fake.test.ts` (attach/detach state), `test/ui-tree.test.ts` — display/rotation parsers; session release loop exercised by live tests |
| R10 | `test/service-fake.test.ts` — "refuses to stop physical devices or resolve stop without a target"; `test/live.integration.test.ts` — "boots an AVD headless, attaches it, snapshots and stops it" (gated); option/AVD parsing in `test/emulator.test.ts` |
| R11 | `test/options-discovery.test.ts`; `test/service.test.ts` — missing tools |

## Open questions

- None for the baseline. Multi-device sessions would be a new spec.
