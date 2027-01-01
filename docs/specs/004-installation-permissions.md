# 004 — Installation, configuration and permissions

- **Status:** Accepted (baseline, spec-as-is)
- **Last reviewed:** 2026-12-26
- **Code:** `scripts/install.mjs`, `scripts/lib/jsonc.mjs`, `scripts/lib/plugin-config.mjs`, `src/options.ts`, `src/discovery.ts`, `src/tools.ts`, `src/workspace.ts`, `gui/options.js`, `gui/plugin.toml`
- **Tests:** `test/install.test.mjs`, `test/options-discovery.test.ts`, `test/gui-contract.test.ts`, `test/workspace.test.ts`, `test/service-fake.test.ts`
- **ADRs:** [0003](../adr/0003-installer-edits-plugins-only.md)

## Context

The plugin is installed from a local clone into OpenCode's global JSONC config
and relies on host tools (`adb`, `emulator`, `avdmanager`, `ffmpeg`). Installation
must be safe for existing user configs (comments, keys, unrelated plugins),
restrictive file permissions and dotfile symlinks. Agent actions are gated by
OpenCode permission actions, while Desktop capabilities stay minimal.

## Goals

- One-command setup that is idempotent, reversible and preserves unrelated
  config.
- Accurate binary discovery shared in behavior with the plugin's own
  resolution order.
- Clear separation between read-only and mutating tools, and between agent
  actions and human panel actions.
- Workspace confinement for APK installs and no bypass of Android security.

## Non-goals

- Publishing to npm or automatic Git package installation (`opencode plugin
  add` is a separate OpenCode CLI path).
- GUI for editing plugin options.
- Managing provider keys or other unrelated OpenCode settings.
- Supporting a Windows-specific installer flow; Windows paths are considered
  in tool discovery, but the automated test suite targets POSIX/macOS/Linux.

## Requirements

### Plugin configuration and options

- **R1 — Config location.** The installer uses `--config <path>` when given;
  otherwise `defaultConfigPath`: `$XDG_CONFIG_HOME/opencode/opencode.jsonc` or
  `~/.config/opencode/opencode.jsonc`, reusing an existing `.json` file if no
  `.jsonc` file exists. Missing parent directories are created.
- **R2 — JSONC editing.** The installer parses JSON/JSONC with BOM, `//` and
  `/* */` comments, URLs inside strings and nested trailing commas. It edits
  only the top-level `plugins` property:
  - comments, formatting and properties outside `plugins` are preserved;
  - the `plugins` array itself is rewritten as formatted JSON, so comments
    inside that array are not preserved;
  - invalid JSONC or a non-array `plugins` value fails with exit code 1 and
    writes nothing;
  - the rewritten text is re-parsed and compared before use.
- **R3 — Plugin entry management.** Matching entries may be a plain path string
  or `{ package, options }`. Local paths are resolved relative to the config
  directory (or `file://` URLs / `realpath`) to the repo root; bare npm package
  names do not match this local clone. Install appends or updates one entry;
  existing options for this repo are merged with new `--option` values and
  existing keys are preserved. Without options a new entry is a plain string;
  adding options converts it to `{ package, options }`. Re-running with no
  changes is a no-op. `--uninstall` removes only matching entries and keeps
  other plugins.
- **R4 — Safe writes.** Before modifying an existing config the installer
  creates a timestamped backup next to it named
  `<config-filename>.bak-<timestamp>` (for example
  `opencode.jsonc.bak-2026-...` or `opencode.json.bak-...`, with a numeric
  suffix on collision). Writes use a temporary file in the target directory
  followed by rename. The original mode bits are preserved (e.g. `0600`). If
  the config path is a symlink, the symlink is left intact and the resolved
  target is updated (including broken symlinks via `readlink`).
- **R5 — Installer CLI.** `npm run setup` runs `node scripts/install.mjs`.
  Supported flags: `--config <path>`, `--avd <name>` (sets
  `options.defaultAvd`), repeatable `--option key=value` (values parsed as
  JSON when valid, otherwise strings), `--dry-run`, `--uninstall`/`--remove`,
  `--no-deps`, `-h`/`--help`. `--uninstall` cannot be combined with
  `--avd`/`--option`. `--dry-run` writes no files, installs no dependencies and
  skips the environment check. Successful or already-configured/uninstalled
  runs exit 0; argument, read, parse or write failures exit 1.
- **R6 — Runtime dependency.** For install actions, if
  `node_modules/@opencode/plugin` is missing, the installer runs
  `npm install --omit=dev --ignore-scripts --no-audit --no-fund` in the repo
  root; failure prints a warning and does not fail the config update. `--no-deps`
  skips this and prints a warning if the dependency is still missing.
- **R7 — Environment check.** After the config step of a non-dry-run install
  (and an uninstall against an existing config), the installer reports `node`, `adb`, `emulator`, `avdmanager`, `ffmpeg` and
  detected AVD names (via `emulator -list-avds`, filtered to safe AVD name
  characters, 5 s timeout). Tool resolution mirrors plugin behavior: SDK root
  from `sdkPath`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, platform default SDK
  locations (macOS `~/Library/Android/sdk`; Windows `%LOCALAPPDATA%\Android\Sdk`;
  Linux `~/Android/Sdk`, `~/Android/sdk`,
  `~/snap/android-studio/current/android-sdk`), then each binary from its
  option (`adbPath`, `emulatorPath`, `avdmanagerPath`, `ffmpegPath`), env
  override (`ADB_PATH`, `EMULATOR_PATH`, `AVDMANAGER_PATH`, `FFMPEG_PATH`),
  `PATH`, then candidate paths under those roots. Options written by the
  installer (`--option sdkPath=...`, `adbPath=...`, etc.) are used by the
  check. It prints a tip when only one AVD is detected and no explicit
  `--avd` was passed.

### Plugin options and discovery

- **R8 — Option defaults and clamping.** Server options are optional with
  defaults: `headless: true`, `gpu: "host"`, `bootTimeoutMs: 180000`,
  `noSnapshotLoad: true`, `noBootAnim: true`, `noAudio: <headless>`,
  `streamMode: "auto"`, `streamWidth: 540` (even, 240–1080),
  `streamFps: 60` (1–60), `streamJpegQuality: 5` (2–20), `streamPollMs: 500`
  (150–10000), `captureTimeoutMs: 10000` (1000–600000),
  `adbTimeoutMs: 15000` (1000–600000). Path options (`sdkPath`, `adbPath`,
  `emulatorPath`, `avdmanagerPath`, `ffmpegPath`) and `defaultAvd` are
  optional. GUI options clamp the same stream fields for the panel. `~` is
  expanded in configured/root paths; relative configured binary paths resolve
  from the process working directory.
- **R9 — Plugin entrypoints.** `package.json` exports `.` to server entry
  `src/index.ts`, `./rpc` to `src/rpc.ts`, `./gui-experimental` to
  `gui/plugin.toml`, and lists `src`, `gui`, `skills`, `scripts`, README and
  LICENSE as published files. The plugin loads the bundled skill
  `skills/android-emulator/SKILL.md`.

### Permissions and security boundaries

- **R10 — Agent permissions.** Mutating tools assert OpenCode permissions via
  `ctx.permission.assert`:
  - `android_control`: tap, long press, double tap, swipe, type, key, launch,
    and logcat only when `clear: true`;
  - `android_install`: install;
  - `android_lifecycle`: attach when it would boot an AVD, and AVD start/stop.
  Read-only tools require no permission: `android_devices`,
  `android_snapshot`, `android_screenshot`, `android_wait`, `android_panel`,
  logcat without `clear`, detach.
- **R11 — Human panel actions.** Actions performed in the Desktop panel
  (attach/boot, detach, taps, swipes, keys) are not gated by agent permission
  actions. Desktop capabilities are limited to `process` and `server-rpc`; the
  manifest does not request `network`, `workspace-write` or `server-write`.
  First load requires user approval tied to the file hash.
- **R12 — Workspace confinement.** APK installs accept paths inside the
  workspace root only; path traversal, absolute paths outside, symlinks
  resolving outside, missing files and non-`.apk` paths are rejected before
  invoking adb. APK install uses `adb install -r`.
- **R13 — Device and OS protections.** `android_avd stop` only targets
  `emulator-*` serials. Screens protected by `FLAG_SECURE` may render black or
  fail to capture; the plugin does not attempt to bypass that protection.
  Password fields in snapshots are masked as `••••`.

## Acceptance scenarios

- **AC1:** Running `npm run setup -- --avd Pixel_8 --option streamWidth=720`
  against a commented config adds an object entry with merged options, keeps
  other plugins/settings/comments outside `plugins`, and creates one backup.
- **AC2:** Running the same install twice does not add a duplicate entry or a
  second backup when nothing changed.
- **AC3:** Running with `--option streamWidth=960` afterward preserves
  `defaultAvd` and updates only `streamWidth`.
- **AC4:** Updating a config with mode `0600` keeps `0600`; updating through a
  symlink keeps the symlink and updates its target.
- **AC5:** `android_install { path: "../secret.apk" }` or a symlink escaping the
  workspace fails with `WORKSPACE` without calling adb.
- **AC6:** Logcat without `clear` asks for no permission; logcat with
  `clear: true` requires `android_control`.

## Test traceability

| Requirement | Verification |
|---|---|
| R1, R2 | `test/install.test.mjs` — JSONC parser/editor tests, "creates a new config under XDG_CONFIG_HOME when none exists", commented config backup test |
| R3, R4, R5 | `test/install.test.mjs` — idempotency/option merge, dry-run, uninstall, permissions `0600`, symlink target update, relative/`file://` matching, non-array `plugins`, CLI validation/help |
| R6, R7 | `test/install.test.mjs` — sdkPath/adbPath environment check, XDG config creation (dependency install path exercised manually/live; `--no-deps` in tests) |
| R8 | `test/options-discovery.test.ts` — defaults, clamps, explicit values; `test/gui-contract.test.ts` — GUI option clamps |
| R9 | `test/gui-contract.test.ts` — exports, manifest, skill presence, package layout; `test/runner.test.ts` — GUI folder path |
| R10, R11 | `test/tools.test.ts` — "runs read-only tools without asserting permissions and emits panel events", "asserts the expected permission for every mutating tool", "asks for android_lifecycle on attach only when the AVD would boot", "passes clear:true to the service after asserting android_control"; `test/gui-contract.test.ts` — manifest capabilities |
| R12 | `test/workspace.test.ts` — acceptance/rejection cases |
| R13 | `test/ui-tree.test.ts` — password masking; `test/service-fake.test.ts` — "refuses to stop physical devices or resolve stop without a target"; `test/live.integration.test.ts` — AVD stop (gated); `FLAG_SECURE` and physical-device capture behavior verified manually/live |

## Open questions

- None for the baseline. `FLAG_SECURE` remains a manual/live verification check.
