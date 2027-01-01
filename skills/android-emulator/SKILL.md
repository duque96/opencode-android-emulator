---
name: android-emulator
description: Drive an Android emulator or device with the OpenCode Android panel and the android_* tools. Use it to run and verify Android/Flutter apps live: accessibility tree, selector taps, keyboard input, screenshots, APK install, app launch and crash diagnosis with logcat.
---

# Live Android (panel + `android_*` tools)

The `opencode-android-emulator` plugin provides two things that share the same device:

- **Side panel** (`/android`, `Mod+Alt+A`, or `android_panel({ action: "open" })` when the agent asks for it): live screen, device/AVD picker and Back/Home/Recents buttons. Click the screen to tap; keyboard input works while the surface is focused.
- **Agent tools** in the `android` namespace (`android.<tool>` in Code Mode; `android_<tool>` as direct tools).

A session has a single attached device (exclusive lease). The panel and the agent see and control the same device.

## Work loop

1. **`android_devices`** — inspect online devices, stopped AVDs and detected tools.
2. **`android_attach`** — pass `serial` for a running device, or `avdName` to attach an AVD (boots it headless when stopped; asks for `android_lifecycle` permission). Without arguments it attaches the only online device or boots the default/only AVD.
3. **`android_snapshot`** — numbered accessibility tree (Set-of-Marks). Numbers `[n]` are valid `ref`s for the next `android_tap`. Non-interactive layout containers are hidden by default (`full: true` includes them).
4. **Act**: `android_tap` / `android_long_press` / `android_double_tap`, `android_swipe`, `android_key`, `android_type`, `android_launch`, `android_install`. After launching or navigating, **`android_wait`** (`text`/`id`/`desc`/`foreground`) often saves repeated snapshots and returns a ready-to-use `ref`.
5. **Verify**: take another `android_snapshot` and/or `android_screenshot` (actual image). Never assume a change worked without checking.
6. **If something fails**: run `android_logcat` (it extracts the latest `FATAL EXCEPTION` when present) and fix the issue.

When the screen changes, `ref`s become stale. When in doubt, take a new snapshot. Stale refs return `NOT_FOUND`/`NO_SNAPSHOT`.

## Tools

| Tool | Permission | Purpose |
|---|---|---|
| `android_panel` | — | Open/close/toggle the panel in Desktop (`action`: open/close/toggle) |
| `android_devices` | — | List devices, AVDs, active lease and detected tools |
| `android_attach` / `android_detach` | `android_lifecycle` when booting an AVD | Attach/release the device for this session |
| `android_snapshot` | — | Numbered tree (`includeImage: true` adds a screenshot; `full: true` includes containers) |
| `android_wait` | — | Wait until `text`, `id`, `desc` or `foreground` appears (`timeoutMs`, default 5000); returns and caches the matched `ref` |
| `android_screenshot` | — | Real PNG screenshot |
| `android_tap` | `android_control` | Tap by `ref`, `id`, `desc`, `text` or coords (`nx`/`ny` or `x`/`y`); prefers clickable nodes |
| `android_long_press` | `android_control` | Long press with the same target as `android_tap`; `durationMs` (default 700) |
| `android_double_tap` | `android_control` | Double tap with the same target as `android_tap` |
| `android_swipe` | `android_control` | Scroll by `direction` (finger movement) or coordinates; `durationMs` |
| `android_type` | `android_control` | Type into the focused field (printable ASCII; `\n` = Enter) |
| `android_key` | `android_control` | `back`, `home`, `recents`, `enter`, `backspace`, `arrow_*`, `power`, etc. |
| `android_launch` | `android_control` | Open a package/activity or deep link (`url`); `stop: true` force-stops first |
| `android_install` | `android_install` | Install an APK from the workspace (`-r`) |
| `android_logcat` | `android_control` only with `clear: true` | Read logs and the latest crash |
| `android_avd` | `android_lifecycle` on start/stop | List, start (without attaching) or stop an emulator |

`attach`/`install`/`tap`/etc. fail with `DEVICE_NOT_ATTACHED` when there is no lease: call `android_attach` first. If `adb` or `emulator` is not found, `android_devices` reports it; check the plugin options `sdkPath`/`adbPath`/`emulatorPath` or the `ANDROID_HOME`/`ANDROID_SDK_ROOT` environment variables.

## Semantics: where to look

- **Flutter publishes labels in `content-desc`**, not `text`. `android_snapshot` shows them as `desc="..."` (and `text=` when the value comes from `text`). `android_tap({ desc: "..." })` searches there; `android_tap({ text: "..." })` searches `text`, `hint` and `desc`.
- `text`/`desc`/`id` selectors **prefer enabled clickable nodes** when several match; if more than one remains, use a `ref` or pass `index` (1-based over all raw matches, without the preference). If a click changes nothing, the tapped node is likely a non-actionable container: use a `ref` or narrow by `id`.
- **`android_wait`** avoids animation races: `android_wait { text: "Channels", timeoutMs: 8000 }` or `android_wait { foreground: "com.example.app" }`. It returns `TIMEOUT` if the condition never appears; the matching snapshot is cached and its `ref` works with `android_tap`.
- `Semantics(identifier: 'nav_channels')` surfaces as `resource-id` (sometimes with a `pkg:id/` prefix). Use it with `android_tap({ id: "nav_channels" })`: it is the stable selector. Prefer adding `identifier` to unlabeled controls (fields, icon buttons) and frequently tapped elements.
- An empty `TextField` may have no `content-desc`: look for `hint`/`EditText` in the snapshot. `text` only appears once there is content.
- `&#10;` is a line break: Flutter merges title and subtitle into one node. Match by substring, not equality.
- Icons without `semanticLabel` and `CustomPaint`/`GestureDetector` without `Semantics` **do not produce a node**. For those, use `android_screenshot` and tap by `nx`/`ny` (0..1 over the current screen) or `x`/`y` in display pixels reported by the snapshot. Do not guess coordinates when a node exists.
- `password` fields are masked as `••••` in the snapshot; do not expect to read their contents.
- WebViews, games and canvases may expose few nodes. That is normal: use a screenshot plus normalized coordinates.

## Pitfalls that invalidate measurements

1. **Searching only `text=` on Flutter** → "empty" tree. Use `content-desc` / `resource-id` / `hint`.
2. **Capturing with a modal open**: an `AlertDialog` hijacks the tree and you only see its nodes. Few nodes → suspect a modal. `android_key({ key: "back" })` closes it **only if the modal is showing**; otherwise you leave the app.
3. **Late modals/notices** (2 s after launch): the first snapshot may miss them and the second may catch them. Wait and repeat (or use `android_wait`).
4. **Typing before focus settles**: tap the field, take snapshots until you see the `EditText` with `focused`, then call `android_type`. Otherwise the text is lost silently.
5. **Do not enable TalkBack** to "improve" the tree. `uiautomator dump` already enables accessibility by itself; TalkBack only adds green boxes.
6. **Do not change AVD resolution/density** just to "make it fit" in a screenshot.
7. **Do not conclude "it cannot be done" after one measurement**: dismiss modals and take another snapshot.

One selector vocabulary works for agent and tests: `Semantics(identifier:)` / `resource-id` on Android and `find.bySemanticsIdentifier` in Flutter.

## Typical workflows

### Install and verify an APK from the workspace

```
android_devices
android_attach { avdName: "Pixel_8" }       # or { serial: "emulator-5554" }
android_install { path: "app/build/app/outputs/flutter-apk/app-debug.apk" }
android_launch { package: "com.example.app", stop: true }
android_wait { text: "Channels", timeoutMs: 8000 }
android_tap { desc: "Channels" }            # or { id: "nav_channels" } or { ref: 3 }
android_snapshot
android_screenshot                          # visual check
```

`path` is relative to the workspace (or absolute inside it); anything outside the workspace fails with `WORKSPACE`. The APK must exist first (build it with your normal flow, e.g. `flutter build apk --debug`).

### Crash or black screen

```
android_logcat { lines: 400 }
android_screenshot
android_snapshot { includeImage: true }
```

`android_logcat` highlights the latest `FATAL EXCEPTION` with its stack. If the crash comes from a Flutter debug build, the VM service may be exposed in logcat (`Dart VM service is listening on ...`); that belongs to the `flutter run`/hot reload flow, not these tools.

### Keyboard and forms

```
android_tap { ref: 2 }                      # search field from the last snapshot
android_snapshot                            # confirm focused=true on the EditText
android_type { text: "match 2026" }
android_key { key: "enter" }
```

MVP limitation: `android_type` only accepts **printable ASCII** (and `\n` → Enter). Accents or emoji fail with `UNSUPPORTED`; phase 2 adds an ADBKeyboard IME. For a one-off non-ASCII string you can use the panel keyboard by focusing the surface.

### Long press and double tap

```
android_long_press { desc: "Settings" }     # context menus, drag handles (durationMs 700 default)
android_double_tap { text: "Paragraph" }    # select a word, zoom, etc.
```

## Permissions

Device-mutating actions go through `ctx.permission.assert` with these permission actions:
`android_control`, `android_install`, `android_lifecycle` (there is no `android_shell` yet in the MVP). When working against a physical phone, add `ask` rules in `opencode.jsonc`:

```jsonc
{
  "permissions": [
    { "action": "android_control", "resource": "*", "effect": "ask" },
    { "action": "android_install", "resource": "*", "effect": "ask" },
    { "action": "android_lifecycle", "resource": "*", "effect": "ask" }
  ]
}
```

Read-only calls (`devices`, `snapshot`, `screenshot`, `wait`, `logcat` without `clear`) require no permission.

## Known MVP limits

- The panel only paints frames with a **local server** (captures through `adb` on your machine). On a remote server the tools work on that host, but the panel shows a notice.
- Adaptive stream: with `ffmpeg` it uses `screenrecord` H.264 → MJPEG (540p, 60 fps cap, captures at stream width via screenrecord --size, no ffmpeg `fps` filter because it buffers the latest frame; the cap is enforced in JS and an AUD is injected when the screen goes idle). Without `ffmpeg` it falls back to `screencap` (~2–4 fps). `streamMode` can force `mjpeg` or `screencap`.
- One device per session; one lease per device. If another agent/session holds it, `DEVICE_BUSY`.
- `android_avd stop` only applies to emulators (`emulator-*`); it never powers off physical phones.
- Closing or reloading the plugin does not kill a booted emulator; stop it with `android_avd { action: "stop" }`.
