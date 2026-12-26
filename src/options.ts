export interface PluginOptions {
  /** Explicit SDK root. Falls back to ANDROID_HOME/ANDROID_SDK_ROOT and standard locations. */
  sdkPath?: string;
  /** Explicit adb binary. */
  adbPath?: string;
  /** Explicit emulator binary. */
  emulatorPath?: string;
  /** Explicit avdmanager binary. */
  avdmanagerPath?: string;
  /** Explicit ffmpeg binary (screenrecord -> MJPEG smooth stream). */
  ffmpegPath?: string;
  /** Stream backend: "auto" (MJPEG with screencap fallback), "mjpeg" or "screencap". Default "auto". */
  streamMode?: "auto" | "mjpeg" | "screencap";
  /** Output width in pixels for the MJPEG stream. Default 540 (240..1080, even). */
  streamWidth?: number;
  /** Output frame rate cap for the MJPEG stream. Default 30 (1..30). */
  streamFps?: number;
  /** ffmpeg MJPEG quality (2 best .. 20 smallest). Default 5. */
  streamJpegQuality?: number;
  /** AVD used by the panel when no device is selected. */
  defaultAvd?: string;
  /** Launch AVDs without a window (the OpenCode panel is the emulator window). Default true. */
  headless?: boolean;
  /** GPU mode passed to the emulator. Default "host" (use "auto"/"swiftshader_indirect" if host fails). */
  gpu?: string;
  /** Emulator boot timeout in milliseconds. Default 180000. */
  bootTimeoutMs?: number;
  /** Start AVDs with -no-snapshot-load. Default true. */
  noSnapshotLoad?: boolean;
  /** Start AVDs with -no-boot-anim. Default true. */
  noBootAnim?: boolean;
  /** Start AVDs with -no-audio. Defaults to headless. */
  noAudio?: boolean;
  /** Panel capture interval in milliseconds. Default 500. */
  streamPollMs?: number;
  /** Frame capture timeout in milliseconds. Default 10000. */
  captureTimeoutMs?: number;
  /** Timeout for regular adb commands in milliseconds. Default 15000. */
  adbTimeoutMs?: number;
}

const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const DEFAULT_STREAM_POLL_MS = 500;
const DEFAULT_CAPTURE_TIMEOUT_MS = 10_000;
const DEFAULT_ADB_TIMEOUT_MS = 15_000;
const MIN_POLL_MS = 150;
const MAX_POLL_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;

export type ResolvedOptions = Required<
  Pick<
    PluginOptions,
    | "headless"
    | "gpu"
    | "bootTimeoutMs"
    | "noSnapshotLoad"
    | "noBootAnim"
    | "noAudio"
    | "streamPollMs"
    | "streamMode"
    | "streamWidth"
    | "streamFps"
    | "streamJpegQuality"
    | "captureTimeoutMs"
    | "adbTimeoutMs"
  >
> &
  Pick<
    PluginOptions,
    "sdkPath" | "adbPath" | "emulatorPath" | "avdmanagerPath" | "ffmpegPath" | "defaultAvd"
  >;

function optString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optBool(raw: Record<string, unknown>, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === "boolean" ? value : undefined;
}

function optNumber(raw: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = raw[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function resolveStreamMode(value: unknown): "auto" | "mjpeg" | "screencap" {
  return value === "mjpeg" || value === "screencap" || value === "auto" ? value : "auto";
}

function resolveEvenWidth(value: number | undefined): number {
  const width = value ?? 540;
  return width % 2 === 0 ? width : width - 1;
}

export function resolveOptions(input: unknown): ResolvedOptions {
  const raw =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const headless = optBool(raw, "headless") ?? true;
  const sdkPath = optString(raw, "sdkPath");
  const adbPath = optString(raw, "adbPath");
  const emulatorPath = optString(raw, "emulatorPath");
  const avdmanagerPath = optString(raw, "avdmanagerPath");
  const ffmpegPath = optString(raw, "ffmpegPath");
  const defaultAvd = optString(raw, "defaultAvd");
  const gpu = optString(raw, "gpu") ?? "host";
  const bootTimeoutMs = optNumber(raw, "bootTimeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS) ?? DEFAULT_BOOT_TIMEOUT_MS;
  const streamPollMs = optNumber(raw, "streamPollMs", MIN_POLL_MS, MAX_POLL_MS) ?? DEFAULT_STREAM_POLL_MS;
  const streamWidth = resolveEvenWidth(optNumber(raw, "streamWidth", 240, 1080));
  const streamFps = optNumber(raw, "streamFps", 1, 30) ?? 30;
  const streamJpegQuality = optNumber(raw, "streamJpegQuality", 2, 20) ?? 5;
  const captureTimeoutMs =
    optNumber(raw, "captureTimeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS) ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const adbTimeoutMs = optNumber(raw, "adbTimeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS) ?? DEFAULT_ADB_TIMEOUT_MS;

  return {
    ...(sdkPath !== undefined ? { sdkPath } : {}),
    ...(adbPath !== undefined ? { adbPath } : {}),
    ...(emulatorPath !== undefined ? { emulatorPath } : {}),
    ...(avdmanagerPath !== undefined ? { avdmanagerPath } : {}),
    ...(ffmpegPath !== undefined ? { ffmpegPath } : {}),
    ...(defaultAvd !== undefined ? { defaultAvd } : {}),
    headless,
    gpu,
    bootTimeoutMs,
    noSnapshotLoad: optBool(raw, "noSnapshotLoad") ?? true,
    noBootAnim: optBool(raw, "noBootAnim") ?? true,
    noAudio: optBool(raw, "noAudio") ?? headless,
    streamPollMs,
    streamMode: resolveStreamMode(raw["streamMode"]),
    streamWidth,
    streamFps,
    streamJpegQuality,
    captureTimeoutMs,
    adbTimeoutMs,
  };
}
