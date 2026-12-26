import type { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { Registration } from "@opencode/plugin/promise/registration";
import { AndroidError, asAndroidError, isAndroidError } from "./errors";
import type { DeviceService } from "./service";
import type { SwipeInput, TapInput, WaitInput } from "./types";

type TextContent = { type: "text"; text: string };
type FileContent = { type: "file"; uri: string; mime: string; name?: string };
type ToolContent = TextContent | FileContent;

interface ToolResultPayload {
  content: ToolContent[];
  metadata: Record<string, unknown>;
}

const TOOL_OPTIONS = { namespace: "android", codemode: true } as const;
const NAMESPACE = {
  name: "android",
  description:
    "Inspect and drive the Android emulator or device attached to this session. Start with android_devices / android_attach, then android_snapshot before tapping, and verify changes with android_screenshot.",
} as const;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireString(rec: Record<string, unknown>, key: string): string {
  const value = optString(rec, key);
  if (value === undefined) {
    throw new AndroidError("INVALID_ARGUMENT", `${key} is required`);
  }
  return value;
}

function optNumber(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optBool(rec: Record<string, unknown>, key: string): boolean | undefined {
  const value = rec[key];
  return typeof value === "boolean" ? value : undefined;
}

function readTapInput(rec: Record<string, unknown>): TapInput {
  return {
    ...(optNumber(rec, "ref") !== undefined ? { ref: optNumber(rec, "ref")! } : {}),
    ...(optString(rec, "id") !== undefined ? { id: optString(rec, "id")! } : {}),
    ...(optString(rec, "desc") !== undefined ? { desc: optString(rec, "desc")! } : {}),
    ...(optString(rec, "text") !== undefined ? { text: optString(rec, "text")! } : {}),
    ...(optNumber(rec, "index") !== undefined ? { index: optNumber(rec, "index")! } : {}),
    ...(optNumber(rec, "nx") !== undefined ? { nx: optNumber(rec, "nx")! } : {}),
    ...(optNumber(rec, "ny") !== undefined ? { ny: optNumber(rec, "ny")! } : {}),
    ...(optNumber(rec, "x") !== undefined ? { x: optNumber(rec, "x")! } : {}),
    ...(optNumber(rec, "y") !== undefined ? { y: optNumber(rec, "y")! } : {}),
  };
}

const TAP_PROPERTIES = {
  ref: { type: "integer", description: "Node ref from the last android_snapshot (or android_wait match)" },
  id: { type: "string", description: "resource-id to match (exact first, then substring)" },
  desc: { type: "string", description: "content-desc to match (exact first, then substring)" },
  text: { type: "string", description: "Substring matching text, hint or content-desc" },
  index: { type: "integer", description: "Which match to use (1-based) when several nodes match; indexes all raw matches and bypasses clickable preference" },
  nx: { type: "number", description: "Normalized x in [0, 1]" },
  ny: { type: "number", description: "Normalized y in [0, 1]" },
  x: { type: "number", description: "X in device pixels" },
  y: { type: "number", description: "Y in device pixels" },
} as const;

function tapTargetLabel(result: Record<string, unknown>): string {
  return typeof result.label === "string"
    ? ` (${typeof result.ref === "number" ? `[${result.ref}] ` : ""}${JSON.stringify(result.label)}${typeof result.resourceId === "string" ? ` id=${result.resourceId}` : ""})`
    : "";
}

function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
  };
}

function textPayload(text: string, metadata: Record<string, unknown> = {}): ToolResultPayload {
  return { content: [{ type: "text", text }], metadata };
}

function payload(content: ToolContent[], metadata: Record<string, unknown> = {}): ToolResultPayload {
  return { content, metadata };
}

function pngContent(png: Buffer, name: string): FileContent {
  return {
    type: "file",
    uri: `data:image/png;base64,${png.toString("base64")}`,
    mime: "image/png",
    name,
  };
}

async function withAndroidErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isAndroidError(err)) {
      throw new ToolError({
        message: `[${err.code}] ${err.message}`,
        metadata: { ...err.toJSON() },
      });
    }
    const android = asAndroidError(err);
    throw new ToolError({
      message: `[${android.code}] ${android.message}`,
      metadata: { ...android.toJSON() },
    });
  }
}

async function assertPermission(
  ctx: Plugin.Context,
  context: ToolContext,
  input: {
    action: string;
    resources: string[];
    metadata?: Record<string, unknown>;
    save?: string[];
  },
): Promise<void> {
  await ctx.permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action: input.action,
    resources: input.resources,
    save: input.save ?? input.resources,
    metadata: input.metadata ?? {},
    source: {
      type: "tool",
      messageID: context.messageID,
      id: context.id,
    },
  });
}

function attachedSerial(service: DeviceService, sessionID: string): string {
  const state = service.getState(sessionID);
  if (state.device === null) {
    throw new AndroidError(
      "DEVICE_NOT_ATTACHED",
      "No Android device is attached to this session. Call android_attach first (list devices with android_devices).",
    );
  }
  return state.device.serial;
}

function extractCrash(lines: readonly string[]): string | undefined {
  let start = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].includes("FATAL EXCEPTION")) {
      start = index;
      break;
    }
  }
  if (start < 0) return undefined;
  const end = Math.min(lines.length, start + 80);
  return lines.slice(start, end).join("\n");
}

function formatTools(service: DeviceService): string {
  const tools = service.toolsStatus();
  const adb = tools.adb ? `adb=${tools.adbPath ?? "found"}` : "adb=MISSING";
  const emulator = tools.emulator ? `emulator=${tools.emulatorPath ?? "found"}` : "emulator=MISSING";
  const ffmpeg = tools.ffmpeg ? `ffmpeg=${tools.ffmpegPath ?? "found"}` : "ffmpeg=MISSING (screencap only)";
  return `${adb} · ${emulator} · ${ffmpeg}`;
}

function lineForDevice(device: {
  serial: string;
  kind: string;
  state: string;
  attached: boolean;
  busy: boolean;
  avdName?: string;
  model?: string;
}): string {
  const flags = [
    device.kind,
    device.state,
    device.attached ? "attached-here" : "",
    device.busy ? "busy-other-session" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const extra = [
    device.avdName ? `avd=${device.avdName}` : "",
    device.model ? `model=${device.model}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `- ${device.serial} [${flags}]${extra ? ` ${extra}` : ""}`;
}

export type PanelAction = "open" | "close" | "toggle";

export async function registerAndroidTools(
  ctx: Plugin.Context,
  service: DeviceService,
  emitPanel: (action: PanelAction, sessionID: string) => Promise<void>,
): Promise<Registration> {
  return ctx.tool.transform((editor) => {
    editor.namespace(NAMESPACE);

    editor.add({
      name: "panel",
      description:
        "Open, close or toggle the live Android emulator panel in OpenCode Desktop for this session, like opening a browser tab. Requires an OpenCode Desktop window with the plugin GUI connected; it returns immediately.",
      input: objectSchema({
        action: {
          type: "string",
          enum: ["open", "close", "toggle"],
          description: "open (default), close or toggle the Android panel",
        },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const rawAction = optString(rec, "action") ?? "open";
        if (rawAction !== "open" && rawAction !== "close" && rawAction !== "toggle") {
          throw new ToolError({
            message: `[INVALID_ARGUMENT] action must be open, close or toggle (got ${JSON.stringify(rawAction)})`,
            metadata: { code: "INVALID_ARGUMENT" },
          });
        }
        await withAndroidErrors(() => emitPanel(rawAction, context.sessionID));
        const past = rawAction === "close" ? "closed" : rawAction === "toggle" ? "toggled" : "opened";
        return textPayload(`Android panel ${past} (requested from OpenCode Desktop).`, {
          action: rawAction,
          sessionID: context.sessionID,
        });
      },
    });

    editor.add({
      name: "devices",
      description:
        "List adb devices (running emulators, physical phones), stopped AVDs, the device attached to this session, and which host tools were found. Call this first when you do not know a serial or AVD name.",
      input: objectSchema({
        refresh: { type: "boolean", description: "Unused in the MVP; lists are always fresh" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        void input;
        return withAndroidErrors(async () => {
          const listed = await service.listDevices(context.sessionID);
          const lines: string[] = [];
          lines.push(`Tools: ${formatTools(service)}`);
          lines.push(`Active device: ${listed.activeDeviceId ?? "none"}`);
          lines.push(`Devices (${listed.devices.length}):`);
          if (listed.devices.length === 0) lines.push("- (none)");
          for (const device of listed.devices) lines.push(lineForDevice(device));
          lines.push(`AVDs (${listed.avds.length}):`);
          if (listed.avds.length === 0) lines.push("- (none)");
          for (const avd of listed.avds) {
            lines.push(
              `- ${avd.name} [${avd.running ? "running" : "stopped"}${avd.serial ? `, ${avd.serial}` : ""}]`,
            );
          }
          for (const error of listed.errors) lines.push(`warning: ${error}`);
          return textPayload(lines.join("\n"), { ...listed });
        });
      },
    });

    editor.add({
      name: "attach",
      description:
        "Attach this session to an Android device. Pass serial for a running device (from android_devices), or avdName to attach a running AVD or boot it headless when it is stopped (booting requires android_lifecycle permission). With no arguments, attaches the only online device or boots the default/single AVD. Only one device per session; re-attaching replaces the previous lease.",
      input: objectSchema({
        serial: { type: "string", description: "Device serial from android_devices, e.g. emulator-5554" },
        avdName: { type: "string", description: "AVD name to attach or boot, e.g. Pixel_8" },
        boot: { type: "boolean", description: "When false, never boot a stopped AVD (default true)" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const request = {
          ...(optString(rec, "serial") !== undefined ? { serial: optString(rec, "serial")! } : {}),
          ...(optString(rec, "avdName") !== undefined ? { avdName: optString(rec, "avdName")! } : {}),
          ...(optBool(rec, "boot") !== undefined ? { boot: optBool(rec, "boot")! } : {}),
        };
        const needsBoot = await withAndroidErrors(() => service.attachNeedsBoot(request));
        if (needsBoot) {
          await assertPermission(ctx, context, {
            action: "android_lifecycle",
            resources: [request.avdName ?? "avd"],
            metadata: { tool: "android_attach", avdName: request.avdName ?? null },
          });
        }
        return withAndroidErrors(async () => {
          const state = await service.attach(context.sessionID, request, {
            signal: context.signal,
            allowBoot: needsBoot,
          });
          const device = state.device;
          if (device === null) {
            return textPayload("No device attached.", { ...state });
          }
          const details = [
            device.serial,
            device.kind,
            device.avdName ? `avd=${device.avdName}` : "",
            device.model ? `model=${device.model}` : "",
            device.androidVersion ? `Android ${device.androidVersion}` : "",
            `display ${device.display.width}x${device.display.height}`,
            `rotation ${device.display.rotation}`,
          ].filter(Boolean);
          return textPayload(`Attached: ${details.join(" · ")}`, { ...state });
        });
      },
    });

    editor.add({
      name: "detach",
      description:
        "Release this session's device lease. The emulator keeps running; other sessions may attach to it afterwards.",
      input: objectSchema({}),
      options: TOOL_OPTIONS,
      execute: async (_input, context) => {
        return withAndroidErrors(async () => {
          const state = service.detach(context.sessionID);
          return textPayload("Detached. No device is attached to this session.", { ...state });
        });
      },
    });

    editor.add({
      name: "screenshot",
      description:
        "Capture the attached device's screen as a PNG image. Use it to verify visual changes, read screens without accessibility labels, or inspect dialogs. For interacting, prefer android_snapshot first.",
      input: objectSchema({}),
      options: TOOL_OPTIONS,
      execute: async (_input, context) => {
        return withAndroidErrors(async () => {
          const shot = await service.screenshot(context.sessionID, { signal: context.signal });
          return payload(
            [
              { type: "text", text: `Screenshot of ${shot.serial} (${shot.width}x${shot.height}, ${shot.png.length} bytes)` },
              pngContent(shot.png, `android-screenshot-${Date.now()}.png`),
            ],
            { serial: shot.serial, width: shot.width, height: shot.height, bytes: shot.png.length },
          );
        });
      },
    });

    editor.add({
      name: "snapshot",
      description:
        "Dump the accessibility tree as a compact numbered list (Set-of-Marks) of visible controls/labels, with bounds, center, resource-id, content-desc, text/hint and flags. Password fields are masked. Non-interactive layout containers are hidden by default; pass full:true for the verbose tree. Flutter labels live in content-desc (desc=); Semantics(identifier:) surfaces as resource-id (id=). The numbers are valid refs for android_tap until the next snapshot; screen changes make them stale, so re-snapshot. Nodes without labels (WebView/games/CustomPaint) are not listed: use android_screenshot and nx/ny coordinates.",
      input: objectSchema({
        includeImage: {
          type: "boolean",
          description: "Also include a PNG screenshot in the result (default false)",
        },
        full: {
          type: "boolean",
          description: "Include non-interactive layout containers too (verbose mode, default false)",
        },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const includeImage = optBool(rec, "includeImage") === true;
        const full = optBool(rec, "full") === true;
        return withAndroidErrors(async () => {
          const result = await service.takeSnapshot(context.sessionID, {
            includeScreenshot: includeImage,
            full,
            signal: context.signal,
          });
          const content: ToolContent[] = [{ type: "text", text: result.text }];
          if (result.png !== undefined) {
            content.push(pngContent(result.png, `android-snapshot-${Date.now()}.png`));
          }
          return payload(content, {
            serial: result.serial,
            width: result.width,
            height: result.height,
            nodeCount: result.nodeCount,
            totalNodes: result.totalNodes,
            ...(result.foreground !== undefined ? { foreground: result.foreground } : {}),
          });
        });
      },
    });

    editor.add({
      name: "tap",
      description:
        "Tap the attached device. Provide exactly one target: ref (number from the last android_snapshot or android_wait match), id (resource-id, e.g. Semantics(identifier:) value), desc (content-desc), text (matches text/hint/content-desc), or coordinates: nx+ny (0..1 normalized on the current display) or x+y (device pixels). Selector taps take a fresh dump and prefer enabled clickable nodes; ambiguous matches fail unless index (1-based, indexes all raw matches and bypasses that preference) is given. Requires android_control permission.",
      input: objectSchema({ ...TAP_PROPERTIES }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        const tapInput = readTapInput(rec);
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_tap", ...tapInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.tap(context.sessionID, tapInput, { signal: context.signal });
          const target = tapTargetLabel(result);
          return textPayload(
            `Tapped${target} at (${String(result.x)}, ${String(result.y)}) via ${String(result.via)}`,
            result,
          );
        });
      },
    });

    editor.add({
      name: "long_press",
      description:
        "Long-press the attached device (context menus, drag handles, selection, etc.). Uses the same targets as android_tap: exactly one of ref, id, desc, text, nx+ny or x+y. durationMs defaults to 700 (300..10000). Selector targets take a fresh dump. Requires android_control permission.",
      input: objectSchema({
        ...TAP_PROPERTIES,
        durationMs: { type: "number", description: "Hold time in ms (300..10000, default 700)" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        const pressInput: TapInput = {
          ...readTapInput(rec),
          ...(optNumber(rec, "durationMs") !== undefined ? { durationMs: optNumber(rec, "durationMs")! } : {}),
        };
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_long_press", ...pressInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.longPress(context.sessionID, pressInput, { signal: context.signal });
          const target = tapTargetLabel(result);
          return textPayload(
            `Long-pressed${target} at (${String(result.x)}, ${String(result.y)}) for ${String(result.durationMs)}ms via ${String(result.via)}`,
            result,
          );
        });
      },
    });

    editor.add({
      name: "double_tap",
      description:
        "Double-tap the attached device (zoom, select word, etc.). Uses the same targets as android_tap: exactly one of ref, id, desc, text, nx+ny or x+y. Both taps are sent in one device-side shell command to stay within Android's double-tap window. Requires android_control permission.",
      input: objectSchema({ ...TAP_PROPERTIES }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        const tapInput = readTapInput(rec);
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_double_tap", ...tapInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.doubleTap(context.sessionID, tapInput, { signal: context.signal });
          const target = tapTargetLabel(result);
          return textPayload(
            `Double-tapped${target} at (${String(result.x)}, ${String(result.y)}) via ${String(result.via)}`,
            result,
          );
        });
      },
    });

    editor.add({
      name: "wait",
      description:
        "Wait until a UI condition appears on the attached device. Provide exactly one of: text (matches text/hint/content-desc case-insensitively), id (resource-id exact then substring), desc (content-desc exact then substring), or foreground (substring of the focused package/activity, e.g. com.example.app). timeoutMs defaults to 5000 (100..60000). Polls with a fresh UI dump and returns as soon as it matches; on a node match the snapshot is cached so the returned ref works with android_tap. Fails with TIMEOUT when the condition never appears. Read-only, no permission.",
      input: objectSchema({
        text: { type: "string", description: "Text/hint/content-desc substring to wait for" },
        id: { type: "string", description: "resource-id to wait for (exact first, then substring)" },
        desc: { type: "string", description: "content-desc to wait for (exact first, then substring)" },
        foreground: { type: "string", description: "Focused package/activity substring to wait for" },
        timeoutMs: { type: "number", description: "Timeout in ms (100..60000, default 5000)" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const waitInput: WaitInput = {
          ...(optString(rec, "text") !== undefined ? { text: optString(rec, "text")! } : {}),
          ...(optString(rec, "id") !== undefined ? { id: optString(rec, "id")! } : {}),
          ...(optString(rec, "desc") !== undefined ? { desc: optString(rec, "desc")! } : {}),
          ...(optString(rec, "foreground") !== undefined ? { foreground: optString(rec, "foreground")! } : {}),
          ...(optNumber(rec, "timeoutMs") !== undefined ? { timeoutMs: optNumber(rec, "timeoutMs")! } : {}),
        };
        return withAndroidErrors(async () => {
          const result = await service.waitFor(context.sessionID, waitInput, { signal: context.signal });
          const elapsed = `${String(result.elapsedMs)}ms (${String(result.polls)} poll${result.polls === 1 ? "" : "s"})`;
          if (result.foreground !== undefined) {
            return textPayload(`Foreground ${result.foreground} after ${elapsed}`, { ...result });
          }
          const matched = result.matched;
          if (matched === undefined) {
            return textPayload(`Condition met after ${elapsed}`, { ...result });
          }
          const bits: string[] = [];
          if (matched.desc) bits.push(`desc=${JSON.stringify(matched.desc)}`);
          if (matched.text && matched.text !== matched.desc) bits.push(`text=${JSON.stringify(matched.text)}`);
          if (matched.resourceId) bits.push(`id=${matched.resourceId}`);
          const label = bits.length > 0 ? bits.join(" ") : "node";
          return textPayload(
            `Found [${matched.ref}] ${label} at (${matched.x}, ${matched.y}) after ${elapsed}`,
            { ...result },
          );
        });
      },
    });

    editor.add({
      name: "swipe",
      description:
        "Swipe or scroll on the attached device. Provide exactly one form: direction is the way the finger moves (\"up\" scrolls towards the end of a list, \"down\" towards the top, left/right change pages); or explicit coordinates: nx1+ny1+nx2+ny2 normalized [0,1] or x1+y1+x2+y2 in device pixels. durationMs defaults to 320. Requires android_control permission.",
      input: objectSchema({
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        nx1: { type: "number" },
        ny1: { type: "number" },
        nx2: { type: "number" },
        ny2: { type: "number" },
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        durationMs: { type: "number", description: "Gesture duration in ms (20..10000, default 320)" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        const direction = optString(rec, "direction");
        const swipeInput: SwipeInput = {
          ...(direction === "up" || direction === "down" || direction === "left" || direction === "right"
            ? { direction }
            : {}),
          ...(optNumber(rec, "x1") !== undefined ? { x1: optNumber(rec, "x1")! } : {}),
          ...(optNumber(rec, "y1") !== undefined ? { y1: optNumber(rec, "y1")! } : {}),
          ...(optNumber(rec, "x2") !== undefined ? { x2: optNumber(rec, "x2")! } : {}),
          ...(optNumber(rec, "y2") !== undefined ? { y2: optNumber(rec, "y2")! } : {}),
          ...(optNumber(rec, "nx1") !== undefined ? { nx1: optNumber(rec, "nx1")! } : {}),
          ...(optNumber(rec, "ny1") !== undefined ? { ny1: optNumber(rec, "ny1")! } : {}),
          ...(optNumber(rec, "nx2") !== undefined ? { nx2: optNumber(rec, "nx2")! } : {}),
          ...(optNumber(rec, "ny2") !== undefined ? { ny2: optNumber(rec, "ny2")! } : {}),
          ...(optNumber(rec, "durationMs") !== undefined ? { durationMs: optNumber(rec, "durationMs")! } : {}),
        };
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_swipe", ...swipeInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.swipe(context.sessionID, swipeInput, { signal: context.signal });
          const dir = typeof result.direction === "string" ? ` direction=${result.direction}` : "";
          return textPayload(
            `Swiped${dir} from (${String(result.x1)}, ${String(result.y1)}) to (${String(result.x2)}, ${String(result.y2)}) in ${String(result.durationMs)}ms`,
            result,
          );
        });
      },
    });

    editor.add({
      name: "type",
      description:
        "Type text into the currently focused field on the attached device. MVP supports printable ASCII only (accents/emoji fail with UNSUPPORTED); newlines press Enter between segments. Tap the field first and, for Flutter, wait until the IME is shown. Requires android_control permission.",
      input: objectSchema(
        {
          text: { type: "string", description: "Printable ASCII text; \\n sends Enter" },
        },
        ["text"],
      ),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const text = requireString(rec, "text");
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_type", characters: text.length },
        });
        return withAndroidErrors(async () => {
          const result = await service.typeText(context.sessionID, text, { signal: context.signal });
          return textPayload(`Typed ${text.length} character(s)`, result);
        });
      },
    });

    editor.add({
      name: "key",
      description:
        "Press a key on the attached device. Accepts names such as back, home, recents, enter, tab, escape, backspace, delete, arrow_up/down/left/right, volume_up/down, power, wakeup, sleep, menu, search, space, or a numeric Android keycode. Requires android_control permission.",
      input: objectSchema(
        {
          key: { type: "string", description: "Key name (back, home, recents, enter, ...) or numeric keycode" },
        },
        ["key"],
      ),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const key = requireString(asRecord(input), "key");
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_key", key },
        });
        return withAndroidErrors(async () => {
          const result = await service.pressKey(context.sessionID, key, { signal: context.signal });
          return textPayload(`Pressed ${key} (keycode ${String(result.keyCode)})`, result);
        });
      },
    });

    editor.add({
      name: "launch",
      description:
        "Launch an app or open a deep link on the attached device. Provide package (with optional activity, or resolved automatically) or url (with scheme). stop:true force-stops the package first. Requires android_control permission.",
      input: objectSchema({
        package: { type: "string", description: "Android package name, e.g. com.example.app" },
        activity: { type: "string", description: "Optional activity: .MainActivity, com.example.MainActivity or full component" },
        url: { type: "string", description: "Deep link URL with scheme, e.g. myapp://home" },
        stop: { type: "boolean", description: "Force-stop the package before launching" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const launchInput = {
          ...(optString(rec, "package") !== undefined ? { package: optString(rec, "package")! } : {}),
          ...(optString(rec, "activity") !== undefined ? { activity: optString(rec, "activity")! } : {}),
          ...(optString(rec, "url") !== undefined ? { url: optString(rec, "url")! } : {}),
          ...(optBool(rec, "stop") !== undefined ? { stop: optBool(rec, "stop")! } : {}),
        };
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: [serial],
          metadata: { tool: "android_launch", ...launchInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.launchApp(context.sessionID, launchInput, { signal: context.signal });
          const target = launchInput.url ?? launchInput.package ?? "";
          const output = typeof result.output === "string" ? result.output.split(/\r?\n/)[0] : "";
          return textPayload(`Launched ${target}${output ? `: ${output}` : ""}`, result);
        });
      },
    });

    editor.add({
      name: "install",
      description:
        "Install (replace) an APK on the attached device. path is relative to the workspace folder (or absolute inside it); anything outside the workspace is rejected. Requires android_install permission. Example: app/build/app/outputs/flutter-apk/app-debug.apk",
      input: objectSchema(
        {
          path: { type: "string", description: "APK path inside the workspace" },
        },
        ["path"],
      ),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const pathInput = requireString(asRecord(input), "path");
        const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
        await assertPermission(ctx, context, {
          action: "android_install",
          resources: [serial],
          metadata: { tool: "android_install", path: pathInput },
        });
        return withAndroidErrors(async () => {
          const result = await service.installApk(context.sessionID, { path: pathInput }, { signal: context.signal });
          return textPayload(
            `Installed ${result.relativePath} on ${result.serial}: ${result.output.split(/\r?\n/).find((line) => /success/i.test(line)) ?? result.output.split(/\r?\n/)[0] ?? "ok"}`,
            { ...result },
          );
        });
      },
    });

    editor.add({
      name: "logcat",
      description:
        "Read the attached device's logcat and extract the latest fatal crash context when present. Optional lines (default 200, max 1000), filter (case-insensitive substring), clear (clear the buffer first; requires android_control).",
      input: objectSchema({
        lines: { type: "integer", description: "Number of trailing lines (1..1000, default 200)" },
        filter: { type: "string", description: "Case-insensitive substring filter" },
        clear: { type: "boolean", description: "Clear the log buffer before reading" },
      }),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const logInput = {
          ...(optNumber(rec, "lines") !== undefined ? { lines: optNumber(rec, "lines")! } : {}),
          ...(optString(rec, "filter") !== undefined ? { filter: optString(rec, "filter")! } : {}),
          ...(optBool(rec, "clear") !== undefined ? { clear: optBool(rec, "clear")! } : {}),
        };
        if (logInput.clear === true) {
          const serial = await withAndroidErrors(async () => attachedSerial(service, context.sessionID));
          await assertPermission(ctx, context, {
            action: "android_control",
            resources: [serial],
            metadata: { tool: "android_logcat", clear: true },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.logcat(context.sessionID, logInput, { signal: context.signal });
          const crash = extractCrash(result.lines);
          const parts: string[] = [];
          if (crash !== undefined) parts.push(`Latest fatal crash:\n${crash}`);
          if (result.lines.length === 0) {
            parts.push("(no matching logcat lines)");
          } else {
            parts.push(`Logcat (${result.lines.length} of ${result.total} lines):\n${result.lines.join("\n")}`);
          }
          return textPayload(parts.join("\n\n"), { ...result, ...(crash !== undefined ? { crash } : {}) });
        });
      },
    });

    editor.add({
      name: "avd",
      description:
        "Manage AVDs without attaching: list AVDs/devices, start (boot headless, does not attach; then android_attach serial), or stop an emulator. start and stop require android_lifecycle permission. stop accepts serial, avdName, or defaults to this session's attached emulator.",
      input: objectSchema(
        {
          action: { type: "string", enum: ["list", "start", "stop"] },
          avdName: { type: "string", description: "AVD name for start/stop" },
          serial: { type: "string", description: "Emulator serial for stop" },
        },
        ["action"],
      ),
      options: TOOL_OPTIONS,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const action = requireString(rec, "action");
        if (action !== "list" && action !== "start" && action !== "stop") {
          throw new ToolError({
            message: `[INVALID_ARGUMENT] action must be list, start or stop (got ${JSON.stringify(action)})`,
            metadata: { code: "INVALID_ARGUMENT" },
          });
        }
        const avdName = optString(rec, "avdName");
        const serial = optString(rec, "serial");
        if (action !== "list") {
          await assertPermission(ctx, context, {
            action: "android_lifecycle",
            resources: [avdName ?? serial ?? "avd"],
            metadata: { tool: "android_avd", action, avdName: avdName ?? null, serial: serial ?? null },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.avdAction(
            context.sessionID,
            {
              action,
              ...(avdName !== undefined ? { avdName } : {}),
              ...(serial !== undefined ? { serial } : {}),
            },
            { signal: context.signal },
          );
          if (action === "list") {
            const avds = Array.isArray(result.avds) ? result.avds : [];
            const lines = [`AVDs (${avds.length}):`];
            for (const avd of avds as Array<{ name: string; running: boolean; serial?: string }>) {
              lines.push(`- ${avd.name} [${avd.running ? "running" : "stopped"}${avd.serial ? `, ${avd.serial}` : ""}]`);
            }
            return textPayload(lines.join("\n"), result);
          }
          if (action === "start") {
            const already = result.alreadyRunning === true;
            return textPayload(
              `AVD ${String(result.avdName)} ${already ? "is already running" : "booted"} as ${String(result.serial)}${already ? "" : " (not attached yet; call android_attach with that serial)"}`,
              result,
            );
          }
          return textPayload(`Stopped emulator ${String(result.serial)}${result.note ? ` (${String(result.note)})` : ""}`, result);
        });
      },
    });
  });
}
