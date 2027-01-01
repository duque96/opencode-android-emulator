# opencode-android-emulator

[![Check](https://github.com/duque96/opencode-android-emulator/actions/workflows/check.yml/badge.svg)](https://github.com/duque96/opencode-android-emulator/actions/workflows/check.yml)

An [OpenCode](https://opencode.ai) plugin (server + Desktop GUI) that lets an agent drive an Android emulator or physical device while you watch and interact with the same screen from a side panel.

- **Live Android panel**: streaming screen, device/AVD picker, attach/detach controls and Back/Home/Recents buttons inside OpenCode Desktop.
- **Agent tools** in the `android` namespace: device/AVD lifecycle, numbered UI snapshots, waits, taps, long press, double tap, swipes, typing, keys, app launch, APK install, screenshots, logcat and crash extraction.
- **Bundled agent skill**: `android-emulator`, loaded automatically, with the inspect → act → verify loop and Flutter/Android pitfalls.
- **One device per session**: an exclusive lease in the plugin server keeps the panel and the agent on the same device, with a per-device operation queue.

<p align="center">
  <img src="docs/screenshots/panel-live.png" alt="Android panel in OpenCode Desktop streaming an attached emulator on the Settings screen" width="252">
  &nbsp;&nbsp;
  <img src="docs/screenshots/panel-home.png" alt="Android panel streaming the emulator home screen with Back, Home and Recents controls" width="252">
  &nbsp;&nbsp;
  <img src="docs/screenshots/panel-empty.png" alt="Android panel with the device picker and Attach button when no device is attached" width="252">
</p>
<p align="center">
  <em>The Android panel inside OpenCode Desktop (cropped to the panel): attached live MJPEG stream (720×1616), live home screen, and the device picker when detached. Screenshots captured with <code>streamWidth: 720</code> (default 540).</em>
</p>

## Requirements

- **OpenCode Desktop 2.6.7+** for the live GUI panel (GUI contract 1.22+). The server tools also work with plain OpenCode.
- **Android SDK platform-tools** (`adb`).
- **Android Emulator** package + at least one AVD, if you want the plugin to boot emulators for you. A running emulator or a USB-connected device works without the `emulator` binary.
- **`ffmpeg`** (optional but strongly recommended): enables the smooth stream (capture H.264 with `screenrecord`, convert to MJPEG with `ffmpeg`). Without it, the panel falls back to `screencap` at ~2–4 fps.
- **Node.js 22+** for the setup script and repository development/tests; OpenCode runs the plugin itself.

`adb`, `emulator`, `avdmanager` and `ffmpeg` are resolved automatically. The SDK root is chosen from the `sdkPath` option, then `ANDROID_HOME`, then `ANDROID_SDK_ROOT`, then standard SDK locations (`~/Library/Android/sdk` on macOS, `~/Android/Sdk` on Linux, `%LOCALAPPDATA%\Android\Sdk` on Windows). Each binary is resolved from its plugin option (`adbPath`, `emulatorPath`, `avdmanagerPath`, `ffmpegPath`), then its environment override (`ADB_PATH`, `EMULATOR_PATH`, `AVDMANAGER_PATH`, `FFMPEG_PATH`), then `PATH`, then candidate paths under the resolved SDK root (and standard ffmpeg locations).

The live panel needs the OpenCode server to run on the same machine as the panel (local server), because it captures frames locally with `adb`/`ffmpeg`. The agent tools still work against remote servers, but the panel shows a notice and does not capture frames in this phase.

## Installation

### Option A — Install from GitHub with the OpenCode CLI (no manual clone)

OpenCode's CLI can install a plugin straight from a GitHub repository (available in current OpenCode CLI builds; verified with CLI 2.5.0):

```sh
opencode plugin add github:duque96/opencode-android-emulator
```

This caches the package in OpenCode's data directory and adds `"github:duque96/opencode-android-emulator"` to your global OpenCode config (`opencode.json` / `opencode.jsonc`). The plugin then loads its server, GUI and skill parts from that package. On first use in OpenCode Desktop, approve the plugin capabilities when prompted.

This is the quickest path with default options. Use Option B when you want to pass plugin options, let the installer manage `opencode.jsonc`/AVD defaults, or work on the plugin locally. To update a Git-installed plugin later, run `opencode plugin update github:duque96/opencode-android-emulator`.

### Option B — Clone + setup script

Clone the repository anywhere on your machine:

```sh
git clone https://github.com/duque96/opencode-android-emulator.git
cd opencode-android-emulator
```

#### Quick setup

Run the bundled installer (Node.js 22+; it does not need `npm install` first):

```sh
npm run setup
```

The installer:

- registers the absolute path of this clone in your global OpenCode config (`$XDG_CONFIG_HOME/opencode/opencode.jsonc` or `~/.config/opencode/opencode.jsonc`; an existing `.json` file is reused);
- inserts or updates only the `plugins` entry for this repository, preserving comments and unrelated settings outside the `plugins` array (the `plugins` array itself is rewritten as formatted JSON);
- backs up the previous config to `<config>.bak-<timestamp>`;
- merges extra options into an existing entry instead of replacing existing options;
- installs the `@opencode/plugin` runtime dependency with `npm install --omit=dev` when it is missing (`--no-deps` skips this);
- prints a check of `node`, `adb`, `emulator`, `avdmanager`, `ffmpeg` and detected AVDs.

Useful flags:

```sh
npm run setup -- --dry-run                         # preview; writes nothing
npm run setup -- --avd Pixel_8                     # set options.defaultAvd
npm run setup -- --option streamWidth=720 --option streamFps=30
npm run setup -- --config /path/to/opencode.jsonc  # explicit config file
npm run setup -- --uninstall                       # remove this repo from plugins
npm run setup -- --help                            # all flags
```

You can also run `node scripts/install.mjs` directly. The installer is idempotent, so it is safe to run again after pulling updates or to add options.

On first load, OpenCode Desktop asks you to approve the plugin capabilities (`process` and `server-rpc`). The approval is tied to the file hash, so it must be granted again after updating the plugin source. The plugin does not request `network`, `workspace-write` or `server-write`.

If you use the Desktop app and change files under `gui/`, reload the plugin from **Settings → Extensions → Plugins → Android Emulator → Reload** and approve the new hash. Server-side changes under `src/` reload with the plugin server. Config changes normally reload live; if the plugin does not appear, run `/reload` or reload it from the Plugins settings.

### Manual configuration

If you prefer to edit the config yourself, point OpenCode at the absolute path of the cloned folder (replace `/path/to/opencode-android-emulator`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-android-emulator"]
}
```

With explicit options:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-android-emulator",
      "options": {
        "sdkPath": "~/Library/Android/sdk",
        "defaultAvd": "Pixel_8",
        "headless": true,
        "gpu": "host",
        "streamMode": "auto",
        "streamWidth": 540,
        "streamFps": 60
      }
    }
  ]
}
```

## Configuration

All plugin options are optional. Defaults are shown below:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-android-emulator",
      "options": {
        "sdkPath": "~/Library/Android/sdk",
        "adbPath": "/path/to/adb",
        "emulatorPath": "/path/to/emulator",
        "avdmanagerPath": "/path/to/avdmanager",
        "ffmpegPath": "/path/to/ffmpeg",
        "defaultAvd": "Pixel_8",
        "headless": true,
        "gpu": "host",
        "bootTimeoutMs": 180000,
        "noSnapshotLoad": true,
        "noBootAnim": true,
        "noAudio": true,
        "streamMode": "auto",
        "streamWidth": 540,
        "streamFps": 60,
        "streamJpegQuality": 5,
        "streamPollMs": 500,
        "captureTimeoutMs": 10000,
        "adbTimeoutMs": 15000
      }
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `sdkPath` | auto-detected | Android SDK root |
| `adbPath`, `emulatorPath`, `avdmanagerPath`, `ffmpegPath` | auto-detected | Explicit binary paths |
| `defaultAvd` | — | AVD used when `android_attach` gets no target and there is no unique default |
| `headless` | `true` | Boot AVDs with `-no-window`; the OpenCode panel is the window |
| `gpu` | `host` | Emulator `-gpu` mode. `host` is much faster than `swiftshader_indirect`; use `auto` or `swiftshader_indirect` if host GPU fails |
| `bootTimeoutMs` | `180000` | Maximum wait for an AVD to boot (1000–600000 ms) |
| `noSnapshotLoad` | `true` | Boot AVDs with `-no-snapshot-load` |
| `noBootAnim` | `true` | Boot AVDs with `-no-boot-anim` |
| `noAudio` | `headless` | Boot AVDs with `-no-audio` |
| `streamMode` | `auto` | `auto` = MJPEG through `screenrecord` + `ffmpeg`, falling back to `screencap`; `mjpeg` = strict (error if unavailable); `screencap` = PNG polling only |
| `streamWidth` | `540` | MJPEG output width in pixels (240–1080, rounded to even). Try `720` on Retina displays |
| `streamFps` | `60` | Frame-rate cap for the MJPEG stream (1–60) |
| `streamJpegQuality` | `5` | ffmpeg MJPEG quality (`-q:v`; 2 = best, 20 = smallest) |
| `streamPollMs` | `500` | Poll interval for `screencap` or fallback streaming (150–10000 ms) |
| `captureTimeoutMs` | `10000` | Timeout per frame capture (1000–600000 ms) |
| `adbTimeoutMs` | `15000` | Timeout for regular adb commands (1000–600000 ms) |

### Permissions

Mutating tools call `ctx.permission.assert` with these permission actions:

- `android_control` — taps, swipes, typing, keys, launch, logcat `clear: true`
- `android_install` — APK installation
- `android_lifecycle` — booting, starting or stopping an AVD/emulator

Recommended rules if you want OpenCode to ask before touching a device (especially a physical phone):

```jsonc
{
  "permissions": [
    { "action": "android_control", "resource": "*", "effect": "ask" },
    { "action": "android_install", "resource": "*", "effect": "ask" },
    { "action": "android_lifecycle", "resource": "*", "effect": "ask" }
  ]
}
```

`android_devices`, `android_snapshot`, `android_screenshot`, `android_wait` and `android_logcat` without `clear: true` are read-only and require no permission. Actions performed by a human in the panel (attach, detach, tap, swipe, keys) do not go through agent permissions.

## Usage

1. Open an OpenCode session and run `/android`, press `Mod+Alt+A`, or ask the agent to call `android_panel`.
2. Pick a running device or a stopped AVD in the panel and press **Attach** / **Boot & attach**. The AVD boots headless; the panel shows the live screen. With `ffmpeg` it uses MJPEG (540p, up to 60 fps), otherwise it falls back to `screencap`. The status line under the screen shows the backend and current fps.
3. Click the screen to tap, drag to swipe, use the mouse wheel to scroll, or use the Back/Home/Recents dock. Pointer events are sent as live `DOWN`/`MOVE`/`UP` touch events, so dragging tracks your pointer instead of waiting for release.
4. Work with the agent or directly in the panel; both share the same device lease.

### Tool reference

| Tool | Permission | Description |
|---|---|---|
| `android_panel` | — | Open, close or toggle the Android panel in OpenCode Desktop (`action`: `open` default, `close`, `toggle`) |
| `android_devices` | — | List online devices, stopped AVDs, the active lease and detected tools |
| `android_attach` | `android_lifecycle` only if booting an AVD | Attach by `serial` or `avdName` (auto-detects a single online device or the default AVD); pass `boot: false` to refuse booting a stopped AVD |
| `android_detach` | — | Release the session lease; the emulator keeps running |
| `android_screenshot` | — | PNG screenshot returned as image content |
| `android_snapshot` | — | Numbered accessibility tree (Set-of-Marks); hides non-interactive layout containers by default (`full: true` shows them); `includeImage: true` adds a screenshot |
| `android_wait` | — | Wait until `text`, `id`, `desc` or `foreground` appears (`timeoutMs`, default 5000); returns and caches the matched `ref` |
| `android_tap` | `android_control` | Tap by `ref`, `id`, `desc`, `text` (`index` when several match) or coordinates (`nx`/`ny`, `x`/`y`); prefers enabled clickable nodes |
| `android_long_press` | `android_control` | Long press with the same targets as `android_tap`; `durationMs` default 700 |
| `android_double_tap` | `android_control` | Double tap with the same targets as `android_tap` |
| `android_swipe` | `android_control` | Scroll by `direction` (`up`/`down`/`left`/`right` = finger movement) or coordinates; `durationMs` default 320 |
| `android_type` | `android_control` | Type printable ASCII into the focused field; `\n` presses Enter |
| `android_key` | `android_control` | Press `back`, `home`, `recents`, `enter`, `backspace`, `arrow_*`, `power`, etc., or a numeric keycode |
| `android_launch` | `android_control` | Open a package/activity or a deep link (`url`); `stop: true` force-stops first |
| `android_install` | `android_install` | Install/replace an APK with `adb install -r`; path must be inside the workspace |
| `android_logcat` | `android_control` only with `clear: true` | Read logcat and extract the latest `FATAL EXCEPTION` stack when present |
| `android_avd` | `android_lifecycle` on start/stop | `list`, `start` (boot headless without attaching) or `stop` (emulators only) |

`android_snapshot` lists `[n]` refs with `desc=`, `text=`, `hint=`, `id=`, flags and `@(center)` plus bounds. Layout containers without interaction are hidden (`full: true` includes them). `password` fields are masked as `••••`. In Flutter, labels live in `content-desc` (`desc=`) and `Semantics(identifier:)` surfaces as `resource-id` (`id=`). Selectors for `text`/`desc`/`id` prefer enabled clickable nodes before reporting `AMBIGUOUS`; an explicit `index` is 1-based over all raw matches and bypasses that preference.

## Workflows

### Boot an emulator, attach and open the panel

```text
android_devices
android_attach { avdName: "Pixel_8" }
android_panel { action: "open" }
```

If the AVD is stopped, `android_attach` boots it headless (requires `android_lifecycle` permission). With a physical or already-running device, pass `{ serial: "emulator-5554" }` (or the USB serial from `android_devices`).

### Inspect → act → verify (Flutter app)

```text
android_launch { package: "com.example.app", stop: true }
android_wait { foreground: "com.example.app", timeoutMs: 8000 }
android_wait { text: "Channels", timeoutMs: 8000 }
android_tap { desc: "Channels" }
android_snapshot
android_screenshot
```

- `android_wait` avoids sleeping or repeatedly taking snapshots while an activity animates. On a node match it caches the snapshot, so the returned `ref` can be used directly with `android_tap`.
- Selector taps take a fresh UI dump and prefer clickable nodes. If the result is `AMBIGUOUS`, pass `index` or use a `ref` from the last snapshot.
- Refs become stale when the screen changes. Take a new snapshot when in doubt.

### Install an APK from the workspace

```text
android_install { path: "build/app/outputs/flutter-apk/app-debug.apk" }
android_launch { package: "com.example.app", stop: true }
android_wait { text: "Channels", timeoutMs: 8000 }
```

`path` is relative to the workspace root (or absolute inside it). Anything outside the workspace is rejected with `WORKSPACE`. Build the APK first with your normal flow (for example `flutter build apk --debug`).

### Long press, double tap and forms

```text
android_long_press { desc: "Settings" }
android_double_tap { text: "Paragraph" }
android_tap { ref: 2 }
android_snapshot                         # confirm focused=true on the EditText
android_type { text: "match 2026" }
android_key { key: "enter" }
```

`android_type` accepts printable ASCII and `\n` (Enter) in the MVP. Accents or emoji fail with `UNSUPPORTED`; phase 2 adds an ADBKeyboard IME. For a one-off non-ASCII string, focus the field and use the panel keyboard.

### Diagnose a crash or black screen

```text
android_logcat { lines: 400 }
android_screenshot
android_snapshot { includeImage: true }
```

`android_logcat` highlights the latest `FATAL EXCEPTION` with its stack. For a Flutter debug build, the Dart VM service URL may appear in logcat; hot reload/VM service workflows belong to `flutter run`, not this plugin.

## Architecture

```mermaid
flowchart LR
  Agent["Agent tools<br/>android_*"] --> Service["DeviceService<br/>(src/)"]
  Panel["OpenCode Desktop panel<br/>(gui/)"] -->|RPC android-emulator| Service
  Service -->|exclusive lease + per-device queue| ADB["adb / emulator"]
  Panel -->|local Process + Images| ADB
  ADB --> Device["Android emulator / device"]
  Panel -->|screenrecord H.264 → ffmpeg MJPEG| Stream["Images surface (live frames)"]
  ADB -.-> Stream
```

- **`src/` — server plugin**: the source of truth. `DeviceService` owns leases, the per-device operation queue, AVD boot/stop lifecycle, snapshots, selectors and actions. It also exposes the `android_*` tools, the `android-emulator` RPC methods (`state`, `devices`, `attach`, `detach`, `action`) and the `panel` RPC event used by `android_panel`. `src/rpc.ts` defines the contract; the `android-emulator` skill is loaded from `skills/android-emulator/SKILL.md`.
- **`gui/` — Desktop window half**: `init.js` registers the panel, `/android` command and `Mod+Alt+A` binding, and listens for `rpc.android-emulator.panel` events. `panel.js` renders with `ui.*` nodes and `ui.surface`; `state.js` keeps runtime state and forwards pointer/keyboard gestures over RPC (including live touch `down`/`move`/`up` and coalescing of moves). All RPC calls include the session workspace `directory`, so the server resolves the right lease.
- **Adaptive frame source (`gui/stream.js`)**: with `ffmpeg` it runs `adb exec-out screenrecord --output-format=h264 ... -` into `ffmpeg` (scale to `streamWidth`, MJPEG output, latest-frame coalescing, fps cap and an AUD keepalive when the screen is idle), then sends JPEG frames to `Images.UpdateEncodedAsync`. Without `ffmpeg` it polls `adb exec-out screencap -p`. `streamMode: "auto"` falls back to `screencap` when MJPEG is unavailable or fails repeatedly.
- **Accessibility snapshots**: `src/ui-tree.ts` parses `uiautomator dump` XML, builds numbered snapshots, masks passwords and resolves selectors. Each dump uses a unique remote temp file and reads+deletes it in one device-side command, so concurrent waits/snapshots/taps cannot read a truncated XML.
- **`skills/android-emulator/SKILL.md`** — the bundled agent guide.
- **`scripts/`** — the installer (`install.mjs`) and dependency-free JSONC/plugin-config helpers used by `npm run setup`.
- **`docs/specs/`** — normative behavior specifications (baseline contracts and spec-first template).
- **`docs/adr/`** — architecture decision records.
- **`docs/screenshots/`** — captures of the Android panel inside OpenCode Desktop used in this README.
- **`test/`** — Vitest unit/contract tests plus gated live integration tests.

### Streaming notes

- Default stream: 540 px wide, capped at 60 fps, MJPEG quality 5. `screenrecord` captures directly at the output width so the emulator does not have to encode the full panel; `streamWidth: 720` gives a sharper image on Retina displays at a lower frame rate.
- The emulator `gpu` default is `host`, which is much faster than software rendering (`swiftshader_indirect`). If host GPU is unavailable, try `gpu: "auto"` or `"swiftshader_indirect"`.
- When the screen is static, `screenrecord` produces no frames; the pipeline injects an Annex-B AUD after a silence window to flush the last frame, checking the AUD boundary to avoid corrupting a NAL.

## Documentation

- [Specifications](docs/specs/README.md) — normative behavior contracts: device sessions/leases, UI automation, live streaming/RPC, installation/permissions, plus the [spec template](docs/specs/template.md).
- [Architecture decision records](docs/adr/) — why the server is the source of truth, why streaming is local-first MJPEG, and how the installer edits OpenCode config.
- [Bundled agent skill](skills/android-emulator/SKILL.md) — workflow and Flutter/Android pitfalls for agents using the `android_*` tools.
- [Contributing](CONTRIBUTING.md) — local setup, spec-driven workflow, tests and PR checklist.
- [Changelog](CHANGELOG.md) — release history.

## Development

```sh
npm install
npm run check     # server typecheck + GUI checkJs typecheck + Vitest
npm test          # Vitest only
```

CI runs `npm ci`, `npm run check`, an installer `--help` smoke check and `npm pack --dry-run` on pushes to `main` and on pull requests (`.github/workflows/check.yml`).

- Server code: TypeScript (`tsconfig.json`), no build step.
- GUI code: CommonJS JavaScript checked with `checkJs` strict (`gui/tsconfig.json` extends the OpenCode GUI config), no build step.
- The GUI half is loaded by OpenCode Desktop from the `plugins` entry of `opencode.jsonc`. For GUI-only development, run the Desktop binary with `--plugin-dir <path-to-repo>/gui` (for example on macOS `/Applications/OpenCode.app/Contents/MacOS/OpenCode --plugin-dir ./gui`). `--plugin-index` prints the registered panel/command contributions. Check your OpenCode version's CLI flags; `--plugin-hot` was not verified in this build.

### Live tests (skipped by default)

Live tests need a running emulator/device and are disabled unless their environment flag is set:

```sh
# Against an already running emulator/device:
ANDROID_EMULATOR_LIVE=1 npx vitest run test/live.integration.test.ts

# Boot the default/only AVD headless, snapshot it, then stop it:
ANDROID_EMULATOR_LIVE_BOOT=1 ANDROID_EMULATOR_LIVE_AVD=Pixel_8 npx vitest run test/live.integration.test.ts

# Cancel a real boot mid-way and verify no emulator is left running:
ANDROID_EMULATOR_LIVE_CANCEL=1 ANDROID_EMULATOR_LIVE_AVD=Pixel_8 npx vitest run test/live.integration.test.ts

# Validate the real screenrecord -> ffmpeg -> MJPEG stream against a running emulator:
ANDROID_EMULATOR_LIVE_STREAM=1 npx vitest run test/stream-live.integration.test.ts
```

Optional live env vars: `ANDROID_EMULATOR_LIVE_AVD`, `ANDROID_EMULATOR_LIVE_GPU`, `ANDROID_EMULATOR_LIVE_STREAM_WIDTH`, `ANDROID_HOME`, `ADB_PATH`, `FFMPEG_PATH`. The live stream test prints `backend=...`, dimensions and fps.

Most unit tests use mocks/fakes. The emulator boot/cancel tests use POSIX shell scripts, so the live suite targets macOS/Linux; the plugin itself handles Windows paths, but those shell-script tests would need adapting there.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `TOOLS_MISSING` / `adb` not found | Install Android platform-tools or set `sdkPath`, `adbPath`, `emulatorPath`, `avdmanagerPath`, `ffmpegPath` |
| Panel says "No Android device attached" | Pick a device/AVD in the panel and press Attach; or call `android_attach` |
| Panel shows `Remote` | The OpenCode server is not local to the Desktop app; the live panel only captures frames on a local server |
| Choppy stream or ~2–4 fps | Install `ffmpeg`, keep `gpu: "host"`, lower `streamWidth`/`streamFps`, or check `streamMode` |
| `streamMode "mjpeg"` error | `ffmpeg` is missing or the `Process` service is unavailable; use `streamMode: "auto"` or `"screencap"` |
| `DEVICE_BUSY` | Another session holds the device lease; detach it there first |
| `NO_SNAPSHOT` / `NOT_FOUND` | The ref is stale; take a fresh `android_snapshot` or use `android_wait`/selector |
| `TIMEOUT` from `android_wait` | The text/id/desc/foreground never appeared within `timeoutMs`; inspect with `android_snapshot`/`android_screenshot` |
| Type drops characters | Focus the field and wait for `focused=true` in the snapshot first; only printable ASCII is supported |
| Black screenshot | The app uses `FLAG_SECURE` (banking, DRM, PIN screens); the plugin does not bypass it |
| Snapshot has few/no nodes | WebView, game, `CustomPaint` or unlabeled view; use `android_screenshot` and `nx`/`ny` coordinates |
| GUI changes not showing | Reload the plugin in Settings → Extensions → Plugins and approve the new hash |
| Stale emulator after plugin reload | Reloading the server loses in-memory leases; re-attach the running emulator. A booted AVD keeps running; stop it with `android_avd { action: "stop" }` |

## Known limitations

- Live panel only with a local OpenCode server (remote video transport is not implemented).
- One lease per device and one device per session; concurrent sessions get `DEVICE_BUSY`.
- `android_type` is ASCII-only in this phase (no IME yet).
- No scrcpy, no TUI, no filmstrip, no automatic screenshot/crash attachments to chat, no wireless ADB pairing yet.
- `FLAG_SECURE` screens cannot be captured; this is intentional OS behavior.
- Nodes without accessibility semantics (WebView, games, `CustomPaint`) do not appear in snapshots; use screenshots and normalized coordinates.
- Live emulator tests rely on POSIX shell scripts (macOS/Linux).

## License

MIT. See [LICENSE](LICENSE).
