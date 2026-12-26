import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AdbClient } from "./adb";
import { isEmulatorSerial } from "./adb";
import { AndroidError, asAndroidError } from "./errors";
import { run } from "./runner";

export interface PollOptions {
  timeoutMs: number;
  pollMs?: number;
  signal?: AbortSignal;
}

export interface StartAvdSpec {
  emulatorPath: string;
  avdName: string;
  sdkPath?: string | null;
  headless: boolean;
  gpu?: string;
  noSnapshotLoad?: boolean;
  noBootAnim?: boolean;
  noAudio?: boolean;
}

export interface EmulatorExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface StartedAvd {
  pid: number | undefined;
  logPath: string;
  args: string[];
  /** Latest exit information once the emulator process has exited or failed to spawn. */
  exitInfo: EmulatorExit | null;
  /** Resolves when the emulator process exits or fails to spawn. */
  exited: Promise<EmulatorExit>;
  /** Kills the direct emulator child if it has not exited. */
  kill(): void;
}

const DEFAULT_POLL_MS = 2_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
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

export function parseAvdList(output: string): string[] {
  const names = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (/^(INFO|WARNING|ERROR|DEBUG|PANIC)\b/i.test(line)) continue;
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(line)) names.add(line);
  }
  return [...names];
}

export async function listAvdNames(
  emulatorPath: string | null,
  options: { signal?: AbortSignal } = {},
): Promise<string[]> {
  if (!emulatorPath) return [];
  const result = await run(emulatorPath, ["-list-avds"], {
    timeoutMs: 10_000,
    maxBytes: 512 * 1024,
    signal: options.signal,
  });
  if (result.aborted) throw new AndroidError("CANCELLED", "operation cancelled");
  if (!result.ok) return [];
  return parseAvdList(result.stdoutText);
}

function sanitizeName(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9._-]/g, "_");
}

export function emulatorLogPath(avdName: string): string {
  return path.join(os.tmpdir(), `opencode-android-emulator-${sanitizeName(avdName)}.log`);
}

export function startAvdProcess(spec: StartAvdSpec): StartedAvd {
  const args = ["-avd", spec.avdName];
  if (spec.headless) args.push("-no-window");
  if (spec.headless || spec.noAudio) args.push("-no-audio");
  if (spec.noBootAnim) args.push("-no-boot-anim");
  if (spec.noSnapshotLoad) args.push("-no-snapshot-load");
  if (spec.gpu && spec.gpu !== "auto") args.push("-gpu", spec.gpu);

  const logPath = emulatorLogPath(spec.avdName);
  const fd = fs.openSync(logPath, "a");
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (spec.sdkPath) {
      env.ANDROID_HOME ??= spec.sdkPath;
      env.ANDROID_SDK_ROOT ??= spec.sdkPath;
    }
    const child = spawn(spec.emulatorPath, args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      env,
      windowsHide: true,
    });
    let resolveExit!: (info: EmulatorExit) => void;
    const exited = new Promise<EmulatorExit>((resolve) => {
      resolveExit = resolve;
    });
    const started: StartedAvd = {
      pid: child.pid,
      logPath,
      args,
      exitInfo: null,
      exited,
      kill(): void {
        if (started.exitInfo !== null) return;
        // The emulator launcher may spawn qemu as a child. The detached child
        // is a process-group leader on POSIX, so kill the whole group first to
        // avoid leaving an orphaned qemu behind.
        if (process.platform !== "win32" && started.pid !== undefined) {
          try {
            process.kill(-started.pid, "SIGKILL");
            return;
          } catch {
            // No process group or already gone: fall back to the direct child.
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the kill.
        }
      },
    };
    const settle = (info: EmulatorExit): void => {
      if (started.exitInfo !== null) return;
      started.exitInfo = info;
      resolveExit(info);
    };
    child.once("error", (err) => {
      settle({ code: null, signal: null, error: err.message });
    });
    child.once("exit", (code, signal) => {
      settle({ code, signal });
    });
    child.unref();
    return started;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Waits until an emulator serial that was not present before launch appears
 * online and reports sys.boot_completed=1.
 */
export async function waitForNewEmulator(
  adb: AdbClient,
  before: ReadonlySet<string>,
  options: PollOptions & {
    logPath?: string;
    avdName?: string;
    /** Optional spawned emulator process: exits fail fast instead of waiting for the timeout. */
    started?: StartedAvd;
    /** Extra settle time after boot_completed=1 so the launcher finishes painting (default 750 ms). */
    settleMs?: number;
  },
): Promise<string> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let candidate: string | undefined;
  let lastSeen = "no new emulator serial appeared";
  const cancelledError = (): AndroidError =>
    new AndroidError(
      "CANCELLED",
      "operation cancelled",
      candidate !== undefined ? { serial: candidate } : undefined,
    );
  const asCancelled = (err: unknown): AndroidError => {
    const android = asAndroidError(err, "CANCELLED");
    if (android.code !== "CANCELLED") return android;
    if (candidate !== undefined && android.details?.serial === undefined) {
      return new AndroidError("CANCELLED", android.message, { ...android.details, serial: candidate });
    }
    return android;
  };
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw cancelledError();
    const proc = options.started;
    if (proc !== undefined && proc.exitInfo !== null) {
      const exit = proc.exitInfo;
      const reason = exit.error ?? `code ${exit.code ?? "?"}${exit.signal ? `, signal ${exit.signal}` : ""}`;
      const logHint = proc.logPath ? ` (see ${proc.logPath})` : "";
      throw new AndroidError("EMULATOR_EXIT", `Emulator process exited before booting: ${reason}${logHint}`, {
        ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
        logPath: proc.logPath,
      });
    }
    try {
      const online = await adb.onlineDevices({ signal: options.signal, timeoutMs: 8_000 });
      const fresh = online.find((device) => !before.has(device.serial) && isEmulatorSerial(device.serial));
      if (fresh) {
        candidate = fresh.serial;
        const booted = await adb.getProp(candidate, "sys.boot_completed", {
          signal: options.signal,
          timeoutMs: 8_000,
        });
        lastSeen = `${candidate} boot_completed=${JSON.stringify(booted)}`;
        if (booted.trim() === "1") {
          const settleMs = options.settleMs ?? 750;
          if (settleMs > 0) await sleep(settleMs, options.signal);
          return candidate;
        }
      }
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw asCancelled(err);
      lastSeen = err instanceof Error ? err.message : String(err);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await sleep(Math.min(pollMs, remaining), options.signal);
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw asCancelled(err);
      throw asAndroidError(err, "BOOT_TIMEOUT");
    }
  }
  const avd = options.avdName ? ` "${options.avdName}"` : "";
  const logHint = options.logPath ? ` (see ${options.logPath})` : "";
  throw new AndroidError(
    "BOOT_TIMEOUT",
    `Timed out after ${Math.round(options.timeoutMs / 1000)}s waiting for emulator${avd} to boot: ${lastSeen}${logHint}`,
    {
      ...(candidate ? { serial: candidate } : {}),
      ...(options.avdName ? { avdName: options.avdName } : {}),
      ...(options.logPath ? { logPath: options.logPath } : {}),
    },
  );
}

export async function waitForBoot(adb: AdbClient, serial: string, options: PollOptions): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let last = "";
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new AndroidError("CANCELLED", "operation cancelled");
    try {
      last = await adb.getProp(serial, "sys.boot_completed", {
        signal: options.signal,
        timeoutMs: 8_000,
      });
      if (last.trim() === "1") return;
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
      last = err instanceof Error ? err.message : String(err);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining), options.signal);
  }
  throw new AndroidError(
    "BOOT_TIMEOUT",
    `Timed out after ${Math.round(options.timeoutMs / 1000)}s waiting for ${serial} to finish booting (last: ${last || "no answer"})`,
    { serial },
  );
}

export async function waitForEmulatorGone(
  adb: AdbClient,
  serial: string,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const pollMs = options.pollMs ?? 500;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new AndroidError("CANCELLED", "operation cancelled");
    try {
      const devices = await adb.devices({ signal: options.signal, timeoutMs: 5_000 });
      // A shutting-down emulator can linger briefly as `offline`; wait until
      // adb drops the serial entirely so device lists do not show a ghost.
      if (!devices.some((device) => device.serial === serial)) return;
    } catch (err) {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
    }
    await sleep(pollMs, options.signal);
  }
  throw new AndroidError("ADB_ERROR", `Emulator ${serial} did not stop in time`, { serial });
}
