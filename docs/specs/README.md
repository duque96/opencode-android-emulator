# Specifications

This directory holds the normative behavior specifications for
`opencode-android-emulator`. They describe **what** the plugin guarantees and
**why**; implementation details belong in the code linked from each spec.

## Two ways specs are used

1. **Baseline specs (`spec-as-is`)** — capture behavior that already exists and
   is covered by tests. They are accepted as the current contract and must be
   updated whenever behavior changes.
2. **Feature specs (`spec-first`)** — written before implementing new behavior.
   Start from `template.md`, agree on requirements and non-goals, then implement
   and trace each requirement to tests.

README.md and `skills/android-emulator/SKILL.md` are onboarding and agent usage
guides. If they conflict with a spec, the spec wins and the guide should be
fixed.

## Conventions

- Requirement IDs are `R1`, `R2`, … and never reused after removal.
- Acceptance scenario IDs are `AC1`, `AC2`, ….
- Every requirement must point to at least one test or an explicit manual/live
  verification.
- Status values: `Draft`, `Accepted`, `Superseded` (link the replacement).
- Specs are written in English, in imperative/declarative language.

## Index

| Spec | Status | Covers |
|---|---|---|
| [001 — Device sessions, leases and lifecycle](001-device-session.md) | Accepted (baseline) | Attach/detach, AVD boot/stop, exclusive leases, per-device queue, display metadata |
| [002 — UI snapshots, selectors and actions](002-ui-automation.md) | Accepted (baseline) | Accessibility snapshots, waits, selectors, taps/gestures, input, launch, APK install, logcat |
| [003 — Live streaming and GUI RPC](003-live-streaming-rpc.md) | Accepted (baseline) | RPC contract, panel events, stream backend/fallback, GUI runtime and options |
| [004 — Installation and permissions](004-installation-permissions.md) | Accepted (baseline) | `npm run setup`, JSONC edits, binary discovery, permissions, security boundaries |

Architecture decisions are recorded in [`../adr/`](../adr/).

## Adding or changing a requirement

1. For a new feature, copy `template.md` to `NNN-short-name.md` and open it as
   `Draft`.
2. Add or update acceptance scenarios and the planned test files.
3. Implement the change with tests referenced by ID.
4. Move the spec to `Accepted` in the same change.
