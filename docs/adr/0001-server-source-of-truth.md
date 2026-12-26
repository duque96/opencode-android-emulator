# ADR 0001 — Server as source of truth with exclusive device leases

- **Status:** Accepted
- **Date:** 2026-12-26
- **Specs:** [001](../specs/001-device-session.md), [002](../specs/002-ui-automation.md), [003](../specs/003-live-streaming-rpc.md)

## Context

Two clients drive one Android device: the OpenCode agent through `android_*`
tools and the Desktop panel through GUI actions. Device operations are slow,
boots are cancellable, and two sessions or agents could otherwise issue
conflicting input or steal a device mid-task. OpenCode also runs multiple
location-scoped plugin instances per workspace directory.

## Decision

- The server-side `DeviceService` owns all device state: exclusive leases,
  per-session device attachment, per-device operation queues, AVD lifecycle,
  selectors, snapshots and actions.
- The Desktop GUI never talks to `adb` for control. It calls the server RPC
  `android-emulator` (`state`, `devices`, `attach`, `detach`, `action`) and
  passes the session workspace `directory` in every request so it reaches the
  location-scoped instance that owns the lease.
- One device per session and one session per device at a time. A conflicting
  attach returns `DEVICE_BUSY`; queued operations re-check the lease and return
  `DEVICE_CHANGED` if the session switched devices.
- The panel's human actions (attach, boot, tap, swipe, keys) are handled by the
  server as a human client and are not gated by agent permission actions; they
  still share the same queues and validation.
- `android_panel` only emits the `panel` RPC event; the Desktop window reacts
  by opening, closing or toggling the panel.

## Consequences

- One authoritative model for tools and panel; both see the same lease and
  serialized operations.
- GUI control requires the plugin server instance matching the session's
  workspace directory.
- Server restarts/reloads drop in-memory leases; the panel must re-attach to a
  still-running emulator. Booted emulators keep running until explicitly
  stopped.
- Remote servers can run agent tools, but the local Desktop panel cannot reuse
  this control path without a future transport design.

## Alternatives considered

- **GUI talks to adb directly for actions.** Rejected: bypasses lease and
  queue, races with the agent, and duplicates validation.
- **Stateless server with no leases.** Rejected: cannot prevent two sessions
  from fighting over one device or cleanly cancel conflicting operations.
- **Multiple devices per session.** Deferred: adds tool target syntax, panel
  selection and queue complexity without a current workflow need.

## References

- `src/service.ts`, `src/index.ts`, `src/rpc.ts`, `gui/state.js`, `gui/init.js`
- Tests: `test/service-fake.test.ts`, `test/gui-runtime.test.ts`,
  `test/gui-contract.test.ts`
