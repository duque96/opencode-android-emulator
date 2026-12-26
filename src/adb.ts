import { AndroidError } from "./errors";
import { run, type RunResult } from "./runner";
import {
  isPng,
  parsePngSize,
  parseSurfaceRotation,
  parseWmSize,
  stripForegroundPackage,
} from "./ui-tree";

export interface AdbDeviceLine {
  serial: string;
  state: string;
  attributes: Record<string, string>;
}

export interface AdbOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface DisplayInfo {
  /** Logical width in the current rotation (what normalized input maps to). */
  width: number;
  /** Logical height in the current rotation. */
  height: number;
  physicalWidth: number;
  physicalHeight: number;
  overrideWidth?: number;
  overrideHeight?: number;
  /** 0..3, matching Surface.ROTATION_*. */
  rotation: number;
}

export interface LaunchTarget {
  package?: string;
  activity?: string;
  url?: string;
  stop?: boolean;
}

export interface LogcatResult {
  lines: string[];
  total: number;
  serial: string;
}

const DEFAULT_ADB_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const KEYCODE_ENTER = 66;

let remoteDumpSequence = 0;
// Unique remote path per dump: wait/snapshot/tap-selectors can run at the same
// time against one device, and a shared file would let `cat` read a truncated
// or newer XML written by another dump.
function nextRemoteDumpPath(): string {
  remoteDumpSequence = (remoteDumpSequence + 1) % 1_000_000;
  return `/sdcard/.opencode-android-emulator-ui-${process.pid}-${Date.now().toString(36)}-${remoteDumpSequence}.xml`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AndroidError("CANCELLED", "operation cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new AndroidError("CANCELLED", "operation cancelled"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function posixQuote(value: string): string {
  if (value.length === 0) return "''";
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function parseAdbDevices(output: string): AdbDeviceLine[] {
  const lines = output.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim().startsWith("List of devices attached"));
  const relevant = headerIndex >= 0 ? lines.slice(headerIndex + 1) : lines;
  const devices: AdbDeviceLine[] = [];
  for (const rawLine of relevant) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const attributes: Record<string, string> = {};
    for (const part of parts.slice(2)) {
      const colon = part.indexOf(":");
      if (colon > 0) attributes[part.slice(0, colon)] = part.slice(colon + 1);
    }
    devices.push({ serial, state, attributes });
  }
  return devices;
}

export function isEmulatorSerial(serial: string): boolean {
  return serial.startsWith("emulator-");
}

export function isOnlineState(state: string): boolean {
  return state === "device";
}

export function encodeInputText(text: string): string {
  // `input text` uses %s for spaces. Everything is passed as a single
  // argument; the POSIX shell quoting happens in AdbClient.shell().
  return text.replaceAll(" ", "%s");
}

export function validateAsciiText(text: string): void {
  if (text.length === 0) throw new AndroidError("INVALID_ARGUMENT", "text must not be empty");
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code > 0x7e) {
      throw new AndroidError(
        "UNSUPPORTED",
        "The MVP only supports printable ASCII text with android_type. For accents/emoji, phase 2 adds an ADBKeyboard IME; use android_key or adb shell for now.",
        { unsupported: char },
      );
    }
  }
}

export class AdbClient {
  readonly path: string;
  private readonly defaultTimeoutMs: number;

  constructor(adbPath: string, defaultTimeoutMs: number = DEFAULT_ADB_TIMEOUT_MS) {
    this.path = adbPath;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  async run(args: readonly string[], options: AdbOptions = {}): Promise<RunResult> {
    const result = await run(this.path, args, {
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      signal: options.signal,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    });
    if (result.aborted) throw new AndroidError("CANCELLED", "adb command cancelled");
    return result;
  }

  private failure(action: string, result: RunResult): never {
    const details = {
      code: result.code ?? undefined,
      timedOut: result.timedOut || undefined,
      stderr: result.stderrText.trim().slice(0, 1500) || undefined,
      error: result.error,
    };
    const reason = result.error ?? details.stderr ?? `exit code ${result.code ?? "unknown"}`;
    throw new AndroidError("ADB_ERROR", `${action} failed: ${reason}`, details);
  }

  async devices(options: AdbOptions = {}): Promise<AdbDeviceLine[]> {
    const result = await this.run(["devices", "-l"], options);
    if (!result.ok) this.failure("adb devices", result);
    return parseAdbDevices(result.stdoutText);
  }

  async onlineDevices(options: AdbOptions = {}): Promise<AdbDeviceLine[]> {
    return (await this.devices(options)).filter(
      (device) => isOnlineState(device.state) && device.serial.length > 0,
    );
  }

  async shell(serial: string, tokens: readonly string[], options: AdbOptions = {}): Promise<RunResult> {
    const command = tokens.map(posixQuote).join(" ");
    return this.run(["-s", serial, "shell", command], options);
  }

  async shellText(serial: string, tokens: readonly string[], options: AdbOptions = {}): Promise<string> {
    const result = await this.shell(serial, tokens, options);
    if (!result.ok) this.failure(`adb shell ${tokens.join(" ")}`, result);
    return result.stdoutText.replaceAll("\r", "").trim();
  }

  async getProp(serial: string, prop: string, options: AdbOptions = {}): Promise<string> {
    try {
      return await this.shellText(serial, ["getprop", prop], options);
    } catch {
      return "";
    }
  }

  async screenshotPng(serial: string, options: AdbOptions = {}): Promise<Buffer> {
    const result = await this.execOut(serial, ["screencap", "-p"], options);
    if (!isPng(result) || parsePngSize(result) === null) {
      const preview = result.subarray(0, 200).toString("utf8").replace(/\s+/g, " ").trim();
      throw new AndroidError("ADB_ERROR", `screencap did not return a PNG (${preview || "empty output"})`, {
        bytes: result.length,
      });
    }
    return result;
  }

  async execOut(serial: string, tokens: readonly string[], options: AdbOptions = {}): Promise<Buffer> {
    // Like shell(), quote every token and send one device-side command string:
    // adb joins the remaining argv with spaces and the device shell re-parses
    // it, so unquoted tokens with spaces/metacharacters would be split again.
    const command = tokens.map(posixQuote).join(" ");
    const result = await this.run(["-s", serial, "exec-out", command], options);
    if (!result.ok) this.failure(`adb exec-out ${tokens.join(" ")}`, result);
    return result.stdout;
  }

  async dumpUiXml(serial: string, options: AdbOptions = {}): Promise<string> {
    // Right after boot, while a modal/window animates, or with the screen
    // off, UiAutomation can return "null root node" for a moment. Retry a few
    // times before failing, but never beyond the caller's timeout budget.
    const remotePath = nextRemoteDumpPath();
    const quotedPath = posixQuote(remotePath);
    const budgetMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const deadline = Date.now() + budgetMs;
    const remainingOptions = (): AdbOptions => ({
      ...options,
      timeoutMs: Math.max(1, deadline - Date.now()),
    });
    let lastError = "uiautomator dump returned no hierarchy";
    let cleaned = false;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (deadline - Date.now() <= 0) {
          lastError = `timed out after ${budgetMs}ms (${lastError})`;
          break;
        }
        const dump = await this.shell(serial, ["uiautomator", "dump", remotePath], remainingOptions());
        if (!dump.ok) {
          lastError = `${dump.stderrText || dump.stdoutText || dump.error || "uiautomator dump failed"}`.trim();
        } else {
          const combined = `${dump.stdoutText}\n${dump.stderrText}`;
          if (/ERROR:/i.test(combined)) {
            lastError = combined.trim();
          } else {
            // Read and delete in one device-side command; the remote path is
            // unique so no other dump can overwrite it between dump and cat.
            const cat = await this.execOut(
              serial,
              ["sh", "-c", `cat ${quotedPath}; rm -f ${quotedPath}`],
              remainingOptions(),
            );
            const xml = cat.toString("utf8").replace(/^\uFEFF/, "");
            if (/<hierarchy\b/.test(xml)) {
              cleaned = true;
              return xml;
            }
            lastError = `invalid hierarchy (${cat.length} bytes)`;
          }
        }
        if (attempt < 2) {
          const waitMs = 450 * (attempt + 1);
          if (deadline - Date.now() <= waitMs) {
            lastError = `${lastError} (timed out after ${budgetMs}ms)`;
            break;
          }
          await sleep(waitMs, options.signal);
        }
      }
      throw new AndroidError(
        "ADB_ERROR",
        `uiautomator dump failed: ${lastError.slice(0, 500)}`,
      );
    } finally {
      if (!cleaned) {
        try {
          await this.shell(serial, ["rm", "-f", remotePath], { timeoutMs: 2_000 });
        } catch {
          // Best effort: cleanup of the unique remote dump file.
        }
      }
    }
  }

  async foreground(serial: string, options: AdbOptions = {}): Promise<string | undefined> {
    try {
      const script = "dumpsys window 2>/dev/null | grep -m1 -E 'mCurrentFocus|mFocusedApp'";
      const raw = await this.shellText(serial, ["sh", "-c", script], options);
      return stripForegroundPackage(raw);
    } catch {
      return undefined;
    }
  }

  async displayInfo(serial: string, options: AdbOptions = {}): Promise<DisplayInfo> {
    const wm = await this.shellText(serial, ["wm", "size"], options);
    const parsed = parseWmSize(wm);
    const base = parsed.override ?? parsed.physical;
    if (!base) {
      throw new AndroidError("ADB_ERROR", `Could not determine display size from "wm size": ${wm.slice(0, 200)}`);
    }
    let rotation = 0;
    try {
      const input = await this.shell(serial, ["dumpsys", "input"], {
        ...options,
        maxBytes: 16 * 1024 * 1024,
      });
      if (input.ok) rotation = parseSurfaceRotation(input.stdoutText);
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
      rotation = 0;
    }
    const swapped = rotation === 1 || rotation === 3;
    return {
      width: swapped ? base.height : base.width,
      height: swapped ? base.width : base.height,
      physicalWidth: parsed.physical?.width ?? base.width,
      physicalHeight: parsed.physical?.height ?? base.height,
      ...(parsed.override
        ? { overrideWidth: parsed.override.width, overrideHeight: parsed.override.height }
        : {}),
      rotation,
    };
  }

  async inputTap(serial: string, x: number, y: number, options: AdbOptions = {}): Promise<void> {
    await this.shellText(serial, ["input", "tap", String(Math.round(x)), String(Math.round(y))], options);
  }

  async inputSwipe(
    serial: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs: number,
    options: AdbOptions = {},
  ): Promise<void> {
    await this.shellText(
      serial,
      [
        "input",
        "swipe",
        String(Math.round(x1)),
        String(Math.round(y1)),
        String(Math.round(x2)),
        String(Math.round(y2)),
        String(Math.max(20, Math.round(durationMs))),
      ],
      options,
    );
  }

  async inputLongPress(
    serial: string,
    x: number,
    y: number,
    durationMs: number,
    options: AdbOptions = {},
  ): Promise<void> {
    // A swipe that starts and ends on the same pixel holds the touch down
    // without moving past touch slop, which Android delivers as a long press.
    await this.inputSwipe(serial, x, y, x, y, durationMs, options);
  }

  async inputDoubleTap(serial: string, x: number, y: number, options: AdbOptions = {}): Promise<void> {
    // Run both taps inside one device-side shell so the host round-trip does
    // not push the second tap past Android's double-tap timeout.
    const px = String(Math.round(x));
    const py = String(Math.round(y));
    await this.shellText(serial, ["sh", "-c", `input tap ${px} ${py}; input tap ${px} ${py}`], options);
  }

  async inputKeyevent(serial: string, keyCode: number, options: AdbOptions = {}): Promise<void> {
    await this.shellText(serial, ["input", "keyevent", String(keyCode)], options);
  }

  async inputMotionEvent(
    serial: string,
    phase: "down" | "move" | "up" | "cancel",
    x: number,
    y: number,
    options: AdbOptions = {},
  ): Promise<void> {
    await this.shellText(
      serial,
      [
        "input",
        "motionevent",
        phase.toUpperCase(),
        String(Math.round(x)),
        String(Math.round(y)),
      ],
      options,
    );
  }

  async inputText(serial: string, text: string, options: AdbOptions = {}): Promise<void> {
    validateAsciiText(text);
    const segments = text.split(/\r?\n/);
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (segment.length > 0) {
        await this.shellText(serial, ["input", "text", encodeInputText(segment)], options);
      }
      if (index < segments.length - 1) {
        await this.shellText(serial, ["input", "keyevent", String(KEYCODE_ENTER)], options);
      }
    }
  }

  async installApk(
    serial: string,
    apkPath: string,
    options: AdbOptions = {},
  ): Promise<{ output: string }> {
    const result = await this.run(["-s", serial, "install", "-r", apkPath], {
      timeoutMs: options.timeoutMs ?? 180_000,
      signal: options.signal,
      maxBytes: 4 * 1024 * 1024,
    });
    const output = `${result.stdoutText}\n${result.stderrText}`.trim();
    if (!result.ok || !/\bSuccess\b/i.test(result.stdoutText)) {
      throw new AndroidError("ADB_ERROR", `adb install failed: ${output.slice(0, 1500)}`, {
        apkPath,
        code: result.code ?? undefined,
      });
    }
    return { output };
  }

  async clearLogcat(serial: string, options: AdbOptions = {}): Promise<void> {
    await this.shellText(serial, ["logcat", "-c"], options);
  }

  async logcat(
    serial: string,
    lines: number,
    filter: string | undefined,
    options: AdbOptions = {},
  ): Promise<LogcatResult> {
    const wanted = Math.min(1000, Math.max(1, Math.round(lines)));
    let result = await this.shell(serial, ["logcat", "-d", "-t", String(wanted)], {
      ...options,
      maxBytes: 8 * 1024 * 1024,
    });
    let raw: string;
    if (result.ok) {
      raw = result.stdoutText;
    } else {
      // Older devices may not support `-t` with `-d`.
      result = await this.shell(serial, ["logcat", "-d"], {
        ...options,
        maxBytes: 8 * 1024 * 1024,
      });
      if (!result.ok) this.failure("adb logcat", result);
      raw = result.stdoutText;
    }
    let all = raw.replaceAll("\r", "").split("\n");
    if (all.length > 0 && all[all.length - 1] === "") all.pop();
    if (filter !== undefined && filter.length > 0) {
      const lower = filter.toLowerCase();
      all = all.filter((line) => line.toLowerCase().includes(lower));
    }
    const total = all.length;
    const selected = all.slice(-wanted);
    return { lines: selected, total, serial };
  }

  async forceStop(serial: string, packageName: string, options: AdbOptions = {}): Promise<void> {
    await this.shellText(serial, ["am", "force-stop", packageName], options);
  }

  async resolveActivity(serial: string, packageName: string, options: AdbOptions = {}): Promise<string | undefined> {
    try {
      const output = await this.shellText(
        serial,
        ["cmd", "package", "resolve-activity", "--brief", packageName],
        options,
      );
      const lines = output.split(/\r?\n/).filter((line) => line.includes("/"));
      const last = lines[lines.length - 1];
      return last?.trim();
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
      return undefined;
    }
  }

  private checkActivityOutput(action: string, output: string): string {
    const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const bad = lines.find((line) => /^Error:|Exception|Error type \d|does not exist|unable to resolve/i.test(line));
    if (bad) {
      throw new AndroidError("ADB_ERROR", `${action} failed: ${bad}`);
    }
    return lines.join("\n");
  }

  async launch(serial: string, target: LaunchTarget, options: AdbOptions = {}): Promise<string> {
    if (target.stop && target.package) {
      await this.forceStop(serial, target.package, options);
    }
    if (target.url) {
      const output = await this.shellText(
        serial,
        ["am", "start", "-a", "android.intent.action.VIEW", "-d", target.url],
        options,
      );
      return this.checkActivityOutput("am start (url)", output);
    }
    if (!target.package) {
      throw new AndroidError("INVALID_ARGUMENT", "launch requires package or url");
    }
    let component: string | undefined;
    if (target.activity) {
      if (target.activity.includes("/")) {
        component = target.activity;
      } else if (target.activity.startsWith(".")) {
        component = `${target.package}/${target.activity}`;
      } else if (target.activity.includes(".")) {
        component = `${target.package}/${target.activity}`;
      } else {
        component = `${target.package}/.${target.activity}`;
      }
    } else {
      component = await this.resolveActivity(serial, target.package, options);
    }
    if (component) {
      const output = await this.shellText(serial, ["am", "start", "-n", component], options);
      return this.checkActivityOutput("am start", output);
    }
    const output = await this.shellText(
      serial,
      ["monkey", "-p", target.package, "-c", "android.intent.category.LAUNCHER", "1"],
      options,
    );
    if (/No activities found|monkey aborted/i.test(output)) {
      throw new AndroidError("ADB_ERROR", `Could not find a launcher activity for ${target.package}: ${output.slice(0, 400)}`);
    }
    return output;
  }

  async avdNameOf(serial: string, options: AdbOptions = {}): Promise<string | undefined> {
    try {
      const result = await this.run(["-s", serial, "emu", "avd", "name"], {
        timeoutMs: Math.min(options.timeoutMs ?? 5_000, 5_000),
        signal: options.signal,
      });
      if (result.ok) {
        const first = result.stdoutText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0 && line !== "OK");
        if (first && !/^KO:/.test(first)) return first;
      }
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
    }
    const prop = await this.getProp(serial, "ro.boot.qemu.avd_name", options);
    return prop.length > 0 ? prop : undefined;
  }

  async emulatorKill(serial: string, options: AdbOptions = {}): Promise<void> {
    const result = await this.run(["-s", serial, "emu", "kill"], {
      timeoutMs: options.timeoutMs ?? 10_000,
      signal: options.signal,
    });
    if (!result.ok) this.failure("adb emu kill", result);
  }
}
