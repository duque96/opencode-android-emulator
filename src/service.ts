import {
  AdbClient,
  isEmulatorSerial,
  isOnlineState,
  validateAsciiText,
  type AdbDeviceLine,
  type DisplayInfo,
} from "./adb";
import { resolveTools, type ResolvedTools } from "./discovery";
import {
  AndroidError,
  asAndroidError,
  errorMessage,
} from "./errors";
import {
  listAvdNames,
  startAvdProcess,
  waitForEmulatorGone,
  waitForNewEmulator,
} from "./emulator";
import type { ResolvedOptions } from "./options";
import {
  buildSnapshot,
  formatMatchedNode,
  formatSnapshot,
  keyeventForName,
  matchNodes,
  parsePngSize,
  parseUiXml,
  selectNode,
  type SnapshotNode,
  type TapSelector,
} from "./ui-tree";
import { resolveWorkspaceApk } from "./workspace";
import type {
  ActionInput,
  ActionResult,
  AttachRequest,
  AvdActionInput,
  AvdActionResult,
  AvdInfo,
  DeviceInfo,
  DeviceKind,
  DeviceListResult,
  InstallResult,
  LaunchInput,
  LeaseInfo,
  LogcatActionResult,
  LogcatInput,
  ScreenshotResult,
  SessionState,
  SnapshotResult,
  SwipeInput,
  TapInput,
  ToolsStatus,
  WaitInput,
  WaitResult,
} from "./types";

interface Lease {
  sessionID: string;
  serial: string;
  kind: DeviceKind;
  avdName?: string;
  model?: string;
  androidVersion?: string;
  display: DisplayInfo;
  attachedAt: number;
}

interface CachedSnapshot {
  serial: string;
  takenAt: number;
  nodes: SnapshotNode[];
}

interface DisplayCacheEntry {
  at: number;
  info: DisplayInfo;
}

const DISPLAY_CACHE_MS = 1_500;
const SNAPSHOT_TTL_MS = 10 * 60_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AndroidError("CANCELLED", "cancelled"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AndroidError("CANCELLED", "cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class DeviceService {
  readonly options: ResolvedOptions;
  readonly workspaceDir: string;
  private readonly tools: ResolvedTools;
  private readonly adbClient: AdbClient | null;
  private readonly leases = new Map<string, Lease>();
  private readonly leaseOwnerBySerial = new Map<string, string>();
  private readonly snapshots = new Map<string, CachedSnapshot>();
  private readonly displayCache = new Map<string, DisplayCacheEntry>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly attachControllers = new Map<string, AbortController>();
  /** Generation of the attach currently allowed to commit, per session. */
  private readonly sessionGenerations = new Map<string, number>();
  private generationCounter = 0;
  private closed = false;

  constructor(input: {
    options: ResolvedOptions;
    workspaceDir: string;
    tools?: ResolvedTools;
    /** Test seam: replaces the AdbClient built from discovered tools. */
    adbClient?: AdbClient;
  }) {
    this.options = input.options;
    this.workspaceDir = input.workspaceDir;
    this.tools = input.tools ?? resolveTools(input.options);
    this.adbClient =
      input.adbClient ??
      (this.tools.adb !== null ? new AdbClient(this.tools.adb, input.options.adbTimeoutMs) : null);
  }

  get resolvedTools(): ResolvedTools {
    return this.tools;
  }

  get adb(): AdbClient {
    if (this.adbClient === null) {
      throw new AndroidError(
        "TOOLS_MISSING",
        "adb was not found. Install Android SDK platform-tools, set ANDROID_HOME/ANDROID_SDK_ROOT, or pass the adbPath plugin option.",
      );
    }
    return this.adbClient;
  }

  toolsStatus(): ToolsStatus {
    return {
      adb: this.tools.adb !== null,
      emulator: this.tools.emulator !== null,
      avdmanager: this.tools.avdmanager !== null,
      ffmpeg: this.tools.ffmpeg !== null,
      ...(this.tools.adb !== null ? { adbPath: this.tools.adb } : {}),
      ...(this.tools.emulator !== null ? { emulatorPath: this.tools.emulator } : {}),
      ...(this.tools.ffmpeg !== null ? { ffmpegPath: this.tools.ffmpeg } : {}),
      ...(this.tools.sdkPath !== null ? { sdkPath: this.tools.sdkPath } : {}),
    };
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AndroidError("CANCELLED", "Android emulator plugin is shutting down"));
    }
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const guarded = next.catch(() => undefined);
    this.queues.set(key, guarded);
    void guarded.finally(() => {
      if (this.queues.get(key) === guarded) this.queues.delete(key);
    });
    return next;
  }

  private leaseInfo(lease: Lease): LeaseInfo {
    return {
      id: lease.serial,
      serial: lease.serial,
      kind: lease.kind,
      ...(lease.avdName !== undefined ? { avdName: lease.avdName } : {}),
      ...(lease.model !== undefined ? { model: lease.model } : {}),
      ...(lease.androidVersion !== undefined ? { androidVersion: lease.androidVersion } : {}),
      display: { ...lease.display },
      attachedAt: lease.attachedAt,
    };
  }

  getState(sessionID: string): SessionState {
    const lease = this.leases.get(sessionID);
    return {
      sessionID,
      device: lease ? this.leaseInfo(lease) : null,
      tools: this.toolsStatus(),
    };
  }

  private requireLease(sessionID: string): Lease {
    const lease = this.leases.get(sessionID);
    if (!lease) {
      throw new AndroidError(
        "DEVICE_NOT_ATTACHED",
        "No Android device is attached to this session. Call android_attach first (or pick a device in the Android panel).",
      );
    }
    return lease;
  }

  /**
   * A queued device task was enqueued against `queuedSerial`; if the session
   * was re-attached to another device while it waited, it must not run there.
   */
  private requireSameLease(sessionID: string, queuedSerial: string): Lease {
    const current = this.requireLease(sessionID);
    if (current.serial !== queuedSerial) {
      throw new AndroidError(
        "DEVICE_CHANGED",
        `The session was re-attached from ${queuedSerial} to ${current.serial} while this operation was queued; nothing was run. Retry on the current device.`,
        { queued: queuedSerial, current: current.serial },
      );
    }
    return current;
  }

  /** Aborts an in-flight attach for this session and invalidates its commit. */
  private cancelAttach(sessionID: string): void {
    const controller = this.attachControllers.get(sessionID);
    if (controller !== undefined) {
      this.attachControllers.delete(sessionID);
      controller.abort();
    }
    this.sessionGenerations.delete(sessionID);
  }

  private requireEmulatorPath(): string {
    if (this.tools.emulator === null) {
      throw new AndroidError(
        "TOOLS_MISSING",
        "emulator was not found. Install the Android Emulator package or pass the emulatorPath plugin option.",
      );
    }
    return this.tools.emulator;
  }

  private async displayFor(
    serial: string,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<DisplayInfo> {
    const cached = this.displayCache.get(serial);
    if (!options.force && cached !== undefined && Date.now() - cached.at < DISPLAY_CACHE_MS) {
      return cached.info;
    }
    const info = await this.adb.displayInfo(serial, { signal: options.signal });
    this.displayCache.set(serial, { at: Date.now(), info });
    return info;
  }

  private isLeasedBySerial(serial: string): boolean {
    return this.leaseOwnerBySerial.has(serial);
  }

  private detachLease(sessionID: string): void {
    const lease = this.leases.get(sessionID);
    if (!lease) return;
    this.leases.delete(sessionID);
    if (this.leaseOwnerBySerial.get(lease.serial) === sessionID) {
      this.leaseOwnerBySerial.delete(lease.serial);
    }
    this.snapshots.delete(sessionID);
  }

  async listDevices(
    sessionID?: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DeviceListResult> {
    const errors: string[] = [];
    let deviceLines: AdbDeviceLine[] = [];
    if (this.adbClient === null) {
      errors.push("adb not found");
    } else {
      try {
        deviceLines = await this.adbClient.devices({ signal: options.signal });
      } catch (err) {
        if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
        errors.push(errorMessage(err));
      }
    }

    let avdNames: string[] = [];
    if (this.tools.emulator !== null) {
      try {
        avdNames = await listAvdNames(this.tools.emulator, { signal: options.signal });
      } catch (err) {
        if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
        errors.push(errorMessage(err));
      }
    }

    const devices: DeviceInfo[] = [];
    const avdSerialByName = new Map<string, string>();
    const activeSerial = sessionID !== undefined ? this.leases.get(sessionID)?.serial : undefined;

    for (const line of deviceLines) {
      if (line.serial.length === 0) continue;
      const kind: DeviceKind = isEmulatorSerial(line.serial) ? "emulator" : "physical";
      let avdName: string | undefined;
      if (kind === "emulator" && isOnlineState(line.state) && this.adbClient !== null) {
        try {
          avdName = await this.adbClient.avdNameOf(line.serial, { signal: options.signal });
        } catch (err) {
          if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
          avdName = undefined;
        }
        if (avdName !== undefined) avdSerialByName.set(avdName, line.serial);
      }
      const owner = this.leaseOwnerBySerial.get(line.serial);
      devices.push({
        id: line.serial,
        serial: line.serial,
        kind,
        state: line.state,
        ...(avdName !== undefined ? { avdName } : {}),
        ...(line.attributes.model !== undefined ? { model: line.attributes.model } : {}),
        ...(line.attributes.product !== undefined ? { product: line.attributes.product } : {}),
        attached: activeSerial === line.serial,
        busy: owner !== undefined && owner !== sessionID,
      });
    }

    const avds: AvdInfo[] = [];
    const seenAvds = new Set<string>();
    for (const name of avdNames) {
      seenAvds.add(name);
      const serial = avdSerialByName.get(name);
      avds.push({
        name,
        running: serial !== undefined,
        ...(serial !== undefined ? { serial } : {}),
      });
    }
    // Emulators running with an AVD name not returned by -list-avds (e.g. emulator binary missing).
    for (const [name, serial] of avdSerialByName) {
      if (seenAvds.has(name)) continue;
      avds.push({ name, running: true, serial });
    }

    return {
      sessionID: sessionID ?? "",
      activeDeviceId: activeSerial ?? null,
      devices,
      avds,
      tools: this.toolsStatus(),
      errors,
    };
  }

  private async resolveAvdSerial(
    avdName: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    const online = await this.adb.onlineDevices({ signal: options.signal });
    for (const device of online) {
      if (!isEmulatorSerial(device.serial)) continue;
      const name = await this.adb
        .avdNameOf(device.serial, { signal: options.signal })
        .catch((err: unknown) => {
          if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
          return undefined;
        });
      if (name === avdName) return device.serial;
    }
    return undefined;
  }

  private async bootAvd(
    avdName: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ serial: string; logPath: string }> {
    const emulatorPath = this.requireEmulatorPath();
    const existing = await this.resolveAvdSerial(avdName, options);
    if (existing !== undefined) {
      return {
        serial: existing,
        logPath: "",
      };
    }
    const available = await listAvdNames(emulatorPath, { signal: options.signal });
    if (available.length > 0 && !available.includes(avdName)) {
      throw new AndroidError(
        "DEVICE_NOT_FOUND",
        `AVD ${JSON.stringify(avdName)} does not exist. Available AVDs: ${available.join(", ")}`,
        { avdName, available },
      );
    }
    const before = new Set((await this.adb.devices({ signal: options.signal })).map((d) => d.serial));
    const started = startAvdProcess({
      emulatorPath,
      avdName: avdName,
      sdkPath: this.tools.sdkPath,
      headless: this.options.headless,
      gpu: this.options.gpu,
      noSnapshotLoad: this.options.noSnapshotLoad,
      noBootAnim: this.options.noBootAnim,
      noAudio: this.options.noAudio,
    });
    try {
      const serial = await waitForNewEmulator(this.adb, before, {
        timeoutMs: this.options.bootTimeoutMs,
        signal: options.signal,
        logPath: started.logPath,
        avdName,
        started,
      });
      return { serial, logPath: started.logPath };
    } catch (err) {
      const androidErr = asAndroidError(err, "BOOT_TIMEOUT");
      const appearedSerial =
        typeof androidErr.details?.serial === "string" ? androidErr.details.serial : undefined;
      if (appearedSerial !== undefined) {
        try {
          await this.adb.emulatorKill(appearedSerial, { timeoutMs: 5_000 });
        } catch {
          // Best effort: the queued emulator may not have a console yet.
        }
      }
      started.kill();
      throw new AndroidError(androidErr.code, androidErr.message, {
        ...androidErr.details,
        logPath: started.logPath,
      });
    }
  }

  /**
   * Whether an attach request would boot an AVD. Used by the tool layer to
   * require android_lifecycle permission before starting an emulator.
   */
  async attachNeedsBoot(request: AttachRequest): Promise<boolean> {
    if (request.serial !== undefined) return false;
    const adb = this.adb;
    if (request.avdName !== undefined) {
      if (request.boot === false) return false;
      const running = await this.resolveAvdSerial(request.avdName);
      if (running !== undefined) return false;
      return this.tools.emulator !== null;
    }
    const online = await adb.onlineDevices().catch((err: unknown) => {
      if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
      return [];
    });
    if (online.length > 0) return false;
    if (this.tools.emulator === null) return false;
    const avds = await listAvdNames(this.tools.emulator).catch(() => []);
    return avds.length > 0 || this.options.defaultAvd !== undefined;
  }

  async attach(
    sessionID: string,
    request: AttachRequest,
    options: { signal?: AbortSignal; allowBoot?: boolean } = {},
  ): Promise<SessionState> {
    const controller = new AbortController();
    const previousAttach = this.attachControllers.get(sessionID);
    if (previousAttach !== undefined) previousAttach.abort();
    const generation = ++this.generationCounter;
    this.sessionGenerations.set(sessionID, generation);
    this.attachControllers.set(sessionID, controller);
    const forwardAbort = (): void => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", forwardAbort, { once: true });
    const signal = controller.signal;

    try {
      return await this.enqueue("lifecycle", async () => {
        if (this.closed) throw new AndroidError("CANCELLED", "Android emulator plugin is shutting down");
        const isCancelled = (): boolean =>
          this.closed || signal.aborted || this.sessionGenerations.get(sessionID) !== generation;
        const ensureNotCancelled = (): void => {
          if (isCancelled()) throw new AndroidError("CANCELLED", "attach cancelled before it completed");
        };
        ensureNotCancelled();
        const adb = this.adb;
        let targetSerial: string | undefined;
        let bootedAvd: string | undefined;

        if (request.serial !== undefined) {
          const devices = await adb.devices({ signal });
          const found = devices.find((device) => device.serial === request.serial);
          if (!found) {
            throw new AndroidError(
              "DEVICE_NOT_FOUND",
              `Device ${request.serial} is not listed by adb. Call android_devices to see available serials.`,
              { serial: request.serial },
            );
          }
          if (!isOnlineState(found.state)) {
            throw new AndroidError(
              "DEVICE_OFFLINE",
              `Device ${request.serial} is in state ${JSON.stringify(found.state)}. Authorize USB debugging or wait for it to come online.`,
              { serial: request.serial, state: found.state },
            );
          }
          targetSerial = found.serial;
        } else if (request.avdName !== undefined) {
          const running = await this.resolveAvdSerial(request.avdName, { signal });
          ensureNotCancelled();
          if (running !== undefined) {
            targetSerial = running;
          } else if (request.boot === false) {
            throw new AndroidError(
              "DEVICE_NOT_FOUND",
              `AVD ${request.avdName} is not running and boot is false`,
              { avdName: request.avdName },
            );
          } else {
            this.requireEmulatorPath();
            if (options.allowBoot !== true) {
              throw new AndroidError(
                "BOOT_NOT_APPROVED",
                `AVD ${request.avdName} is stopped and booting it requires android_lifecycle permission; call android_attach again`,
                { avdName: request.avdName },
              );
            }
            const booted = await this.bootAvd(request.avdName, { signal });
            ensureNotCancelled();
            targetSerial = booted.serial;
            bootedAvd = request.avdName;
          }
        } else {
          const online = await adb.onlineDevices({ signal });
          const emulators = online.filter((device) => isEmulatorSerial(device.serial));
          const pool = emulators.length > 0 ? emulators : online;
          if (pool.length === 1) {
            targetSerial = pool[0].serial;
          } else if (pool.length > 1) {
            throw new AndroidError(
              "INVALID_ARGUMENT",
              `Multiple devices are online (${pool.map((d) => d.serial).join(", ")}). Pass serial or avdName.`,
              { serials: pool.map((d) => d.serial) },
            );
          } else {
            const avds =
              this.tools.emulator !== null ? await listAvdNames(this.tools.emulator, { signal }) : [];
            ensureNotCancelled();
            const wanted = this.options.defaultAvd ?? (avds.length === 1 ? avds[0] : undefined);
            if (wanted === undefined) {
              throw new AndroidError(
                "NO_DEVICE",
                avds.length === 0
                  ? "No Android device is online and no AVDs were found. Create an AVD or connect a device."
                  : `No device is online. Pass avdName to boot one of: ${avds.join(", ")}`,
                { avds },
              );
            }
            this.requireEmulatorPath();
            if (options.allowBoot !== true) {
              throw new AndroidError(
                "BOOT_NOT_APPROVED",
                `No device is online and booting AVD ${wanted} requires android_lifecycle permission; call android_attach again`,
                { avdName: wanted },
              );
            }
            const booted = await this.bootAvd(wanted, { signal });
            ensureNotCancelled();
            targetSerial = booted.serial;
            bootedAvd = wanted;
          }
        }
        ensureNotCancelled();

        const otherOwner = this.leaseOwnerBySerial.get(targetSerial);
        if (otherOwner !== undefined && otherOwner !== sessionID) {
          throw new AndroidError(
            "DEVICE_BUSY",
            `Device ${targetSerial} is attached to another session. Detach it first or pick another device.`,
            { serial: targetSerial },
          );
        }

        // Read metadata before replacing any existing lease so a failure leaves
        // the previous attachment untouched.
        const display = await this.displayFor(targetSerial, { force: true, signal });
        ensureNotCancelled();
        const kind: DeviceKind = isEmulatorSerial(targetSerial) ? "emulator" : "physical";
        let avdName: string | undefined = bootedAvd;
        if (avdName === undefined && kind === "emulator") {
          avdName = await adb.avdNameOf(targetSerial, { signal }).catch((err: unknown) => {
            if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
            return undefined;
          });
        }
        const [model, androidVersion] = await Promise.all([
          adb.getProp(targetSerial, "ro.product.model", { signal }),
          adb.getProp(targetSerial, "ro.build.version.release", { signal }),
        ]);
        ensureNotCancelled();

        this.detachLease(sessionID);
        const lease: Lease = {
          sessionID,
          serial: targetSerial,
          kind,
          ...(avdName !== undefined && avdName.length > 0 ? { avdName } : {}),
          ...(model.length > 0 ? { model } : {}),
          ...(androidVersion.length > 0 ? { androidVersion } : {}),
          display,
          attachedAt: Date.now(),
        };
        this.leases.set(sessionID, lease);
        this.leaseOwnerBySerial.set(targetSerial, sessionID);
        this.snapshots.delete(sessionID);
        return this.getState(sessionID);
      });
    } finally {
      options.signal?.removeEventListener("abort", forwardAbort);
      if (this.attachControllers.get(sessionID) === controller) {
        this.attachControllers.delete(sessionID);
      }
      if (this.sessionGenerations.get(sessionID) === generation) {
        this.sessionGenerations.delete(sessionID);
      }
    }
  }

  detach(sessionID: string): SessionState {
    this.cancelAttach(sessionID);
    this.detachLease(sessionID);
    return this.getState(sessionID);
  }

  releaseSession(sessionID: string): void {
    this.cancelAttach(sessionID);
    this.detachLease(sessionID);
  }

  /** Runs an action requested by the Android panel (human). Agent tools call the typed methods below. */
  async performAction(
    sessionID: string,
    action: ActionInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const adb = this.adb;
      switch (action.kind) {
        case "tap": {
          const display = await this.displayFor(current.serial, { signal: options.signal });
          let x: number;
          let y: number;
          if ("nx" in action && action.nx !== undefined && "ny" in action && action.ny !== undefined) {
            x = this.normalizedToPx(action.nx, display.width, "nx");
            y = this.normalizedToPx(action.ny, display.height, "ny");
          } else if ("x" in action && action.x !== undefined && "y" in action && action.y !== undefined) {
            x = this.validatePixel(action.x, display.width, "x");
            y = this.validatePixel(action.y, display.height, "y");
          } else {
            throw new AndroidError("INVALID_ARGUMENT", "tap requires nx+ny or x+y");
          }
          await adb.inputTap(current.serial, x, y, { signal: options.signal });
          return { kind: "tap", serial: current.serial, x, y };
        }
        case "swipe": {
          const display = await this.displayFor(current.serial, { signal: options.signal });
          const points = this.resolveSwipe(action, display);
          const durationMs = clamp(Math.round(action.durationMs ?? 320), 20, 10_000);
          await adb.inputSwipe(
            current.serial,
            points.x1,
            points.y1,
            points.x2,
            points.y2,
            durationMs,
            { signal: options.signal },
          );
          return {
            kind: "swipe",
            serial: current.serial,
            ...points,
            durationMs,
            ...("direction" in action && action.direction !== undefined ? { direction: action.direction } : {}),
          };
        }
        case "key": {
          if (typeof action.key !== "string" || action.key.length === 0) {
            throw new AndroidError("INVALID_ARGUMENT", "key must be a non-empty string");
          }
          const code = keyeventForName(action.key);
          if (code === null) {
            throw new AndroidError("INVALID_ARGUMENT", `Unknown key name: ${JSON.stringify(action.key)}`);
          }
          await adb.inputKeyevent(current.serial, code, { signal: options.signal });
          return { kind: "key", serial: current.serial, key: action.key, keyCode: code };
        }
        case "text": {
          if (typeof action.text !== "string") {
            throw new AndroidError("INVALID_ARGUMENT", "text must be a string");
          }
          validateAsciiText(action.text);
          await adb.inputText(current.serial, action.text, { signal: options.signal });
          return { kind: "text", serial: current.serial, text: action.text };
        }
        case "touch": {
          if (
            action.phase !== "down" &&
            action.phase !== "move" &&
            action.phase !== "up" &&
            action.phase !== "cancel"
          ) {
            throw new AndroidError(
              "INVALID_ARGUMENT",
              `touch phase must be down, move, up or cancel (got ${JSON.stringify(action.phase)})`,
            );
          }
          const display = await this.displayFor(current.serial, { signal: options.signal });
          let x: number;
          let y: number;
          if ("nx" in action && action.nx !== undefined && "ny" in action && action.ny !== undefined) {
            x = this.normalizedToPx(action.nx, display.width, "nx");
            y = this.normalizedToPx(action.ny, display.height, "ny");
          } else if ("x" in action && action.x !== undefined && "y" in action && action.y !== undefined) {
            x = this.validatePixel(action.x, display.width, "x");
            y = this.validatePixel(action.y, display.height, "y");
          } else {
            throw new AndroidError("INVALID_ARGUMENT", "touch requires nx+ny or x+y");
          }
          await adb.inputMotionEvent(current.serial, action.phase, x, y, {
            signal: options.signal,
          });
          return { kind: "touch", serial: current.serial, phase: action.phase, x, y };
        }
        default: {
          const exhaustive: never = action;
          throw new AndroidError("INVALID_ARGUMENT", `Unknown action: ${JSON.stringify(exhaustive)}`);
        }
      }
    });
  }

  private normalizedToPx(normalized: number, dimension: number, name: string): number {
    if (typeof normalized !== "number" || !Number.isFinite(normalized)) {
      throw new AndroidError("INVALID_ARGUMENT", `${name} must be a finite number in [0, 1]`);
    }
    if (normalized < 0 || normalized > 1) {
      throw new AndroidError("INVALID_ARGUMENT", `${name} must be within [0, 1] (got ${normalized})`);
    }
    return clamp(Math.round(normalized * dimension), 0, Math.max(0, dimension - 1));
  }

  private validatePixel(value: number, dimension: number, name: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new AndroidError("INVALID_ARGUMENT", `${name} must be a finite pixel coordinate`);
    }
    if (value < 0 || value > dimension) {
      throw new AndroidError(
        "INVALID_ARGUMENT",
        `${name}=${value} is outside the display width/height ${dimension}`,
      );
    }
    return clamp(Math.round(value), 0, Math.max(0, dimension - 1));
  }

  private resolveSwipe(
    action: Extract<ActionInput, { kind: "swipe" }>,
    display: DisplayInfo,
  ): { x1: number; y1: number; x2: number; y2: number } {
    if ("direction" in action && action.direction !== undefined) {
      const vectors: Record<string, [number, number, number, number]> = {
        up: [0.5, 0.72, 0.5, 0.28],
        down: [0.5, 0.28, 0.5, 0.72],
        left: [0.8, 0.5, 0.2, 0.5],
        right: [0.2, 0.5, 0.8, 0.5],
      };
      const vector = vectors[action.direction];
      if (vector === undefined) {
        throw new AndroidError(
          "INVALID_ARGUMENT",
          `Unknown swipe direction: ${JSON.stringify(action.direction)} (use up, down, left or right)`,
        );
      }
      return {
        x1: this.normalizedToPx(vector[0], display.width, "nx1"),
        y1: this.normalizedToPx(vector[1], display.height, "ny1"),
        x2: this.normalizedToPx(vector[2], display.width, "nx2"),
        y2: this.normalizedToPx(vector[3], display.height, "ny2"),
      };
    }
    if ("nx1" in action && action.nx1 !== undefined) {
      return {
        x1: this.normalizedToPx(action.nx1, display.width, "nx1"),
        y1: this.normalizedToPx(action.ny1, display.height, "ny1"),
        x2: this.normalizedToPx(action.nx2, display.width, "nx2"),
        y2: this.normalizedToPx(action.ny2, display.height, "ny2"),
      };
    }
    if ("x1" in action && action.x1 !== undefined) {
      return {
        x1: this.validatePixel(action.x1, display.width, "x1"),
        y1: this.validatePixel(action.y1, display.height, "y1"),
        x2: this.validatePixel(action.x2, display.width, "x2"),
        y2: this.validatePixel(action.y2, display.height, "y2"),
      };
    }
    throw new AndroidError("INVALID_ARGUMENT", "swipe requires direction or explicit coordinates");
  }

  async screenshot(
    sessionID: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ScreenshotResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const png = await this.adb.screenshotPng(current.serial, {
        signal: options.signal,
        timeoutMs: this.options.captureTimeoutMs,
      });
      const size = parsePngSize(png);
      if (size === null) {
        throw new AndroidError("ADB_ERROR", "screencap PNG has invalid dimensions");
      }
      return { serial: current.serial, png, width: size.width, height: size.height };
    });
  }

  async takeSnapshot(
    sessionID: string,
    options: { includeScreenshot?: boolean; full?: boolean; signal?: AbortSignal } = {},
  ): Promise<SnapshotResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const adb = this.adb;
      const xml = await adb.dumpUiXml(current.serial, { signal: options.signal });
      const raw = parseUiXml(xml);
      const snapshot = buildSnapshot(raw, { includeContainers: options.full === true });
      const display = await this.displayFor(current.serial, { signal: options.signal });
      const foreground = await adb.foreground(current.serial, { signal: options.signal });
      const text = formatSnapshot(snapshot, {
        width: display.width,
        height: display.height,
        rotation: display.rotation,
        ...(foreground !== undefined ? { foreground } : {}),
      });
      this.snapshots.set(sessionID, {
        serial: current.serial,
        takenAt: Date.now(),
        nodes: snapshot.nodes,
      });
      let png: Buffer | undefined;
      let width = display.width;
      let height = display.height;
      if (options.includeScreenshot === true) {
        png = await adb.screenshotPng(current.serial, {
          signal: options.signal,
          timeoutMs: this.options.captureTimeoutMs,
        });
        const size = parsePngSize(png);
        if (size !== null) {
          width = size.width;
          height = size.height;
        }
      }
      return {
        serial: current.serial,
        text,
        display,
        ...(foreground !== undefined ? { foreground } : {}),
        width,
        height,
        nodeCount: snapshot.nodes.length,
        totalNodes: snapshot.totalNodes,
        ...(png !== undefined ? { png } : {}),
      };
    });
  }

  private latestSnapshot(sessionID: string, serial: string): CachedSnapshot {
    const cached = this.snapshots.get(sessionID);
    if (cached === undefined || cached.serial !== serial) {
      throw new AndroidError(
        "NO_SNAPSHOT",
        "No fresh snapshot is cached for this device. Run android_snapshot first, then tap by ref.",
      );
    }
    if (Date.now() - cached.takenAt > SNAPSHOT_TTL_MS) {
      this.snapshots.delete(sessionID);
      throw new AndroidError("NO_SNAPSHOT", "The last snapshot is stale. Run android_snapshot again.");
    }
    return cached;
  }

  private async resolveTapTarget(
    sessionID: string,
    current: Lease,
    input: TapInput,
    signal?: AbortSignal,
  ): Promise<{
    x: number;
    y: number;
    via: "coords" | "normalized" | "ref" | "selector";
    ref?: number;
    label?: string;
    resourceId?: string;
    candidates?: number;
  }> {
    const adb = this.adb;
    const hasPx = input.x !== undefined || input.y !== undefined;
    const hasNorm = input.nx !== undefined || input.ny !== undefined;
    const hasSelector =
      input.ref !== undefined ||
      input.id !== undefined ||
      input.desc !== undefined ||
      input.text !== undefined;
    const modes = [hasPx, hasNorm, hasSelector].filter(Boolean).length;
    if (modes !== 1) {
      throw new AndroidError(
        "INVALID_ARGUMENT",
        "Provide exactly one of: x+y, nx+ny, or a selector (ref/id/desc/text)",
      );
    }
    if (hasPx) {
      if (input.x === undefined || input.y === undefined) {
        throw new AndroidError("INVALID_ARGUMENT", "tap requires both x and y");
      }
      const display = await this.displayFor(current.serial, { signal });
      return {
        x: this.validatePixel(input.x, display.width, "x"),
        y: this.validatePixel(input.y, display.height, "y"),
        via: "coords",
      };
    }
    if (hasNorm) {
      if (input.nx === undefined || input.ny === undefined) {
        throw new AndroidError("INVALID_ARGUMENT", "tap requires both nx and ny");
      }
      const display = await this.displayFor(current.serial, { signal });
      return {
        x: this.normalizedToPx(input.nx, display.width, "nx"),
        y: this.normalizedToPx(input.ny, display.height, "ny"),
        via: "normalized",
      };
    }
    if (input.ref !== undefined) {
      const cached = this.latestSnapshot(sessionID, current.serial);
      const selected = selectNode(cached.nodes, { ref: input.ref });
      const node = selected.node;
      if (!node.enabled) {
        throw new AndroidError("INVALID_ARGUMENT", `Node [${node.ref}] is disabled and cannot be tapped`);
      }
      return {
        x: node.centerX,
        y: node.centerY,
        via: "ref",
        ref: node.ref,
        label: node.label,
        ...(node.resourceId ? { resourceId: node.resourceId } : {}),
        candidates: 1,
      };
    }
    // Selector: take a fresh dump so the tap targets what is on screen now.
    const xml = await adb.dumpUiXml(current.serial, { signal });
    const fresh = buildSnapshot(parseUiXml(xml));
    const selector: TapSelector = {
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.desc !== undefined ? { desc: input.desc } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.index !== undefined ? { index: input.index } : {}),
    };
    const selected = selectNode(fresh.nodes, selector);
    const node = selected.node;
    if (!node.enabled) {
      throw new AndroidError("INVALID_ARGUMENT", `Node ${formatMatchedNode(node)} is disabled and cannot be tapped`);
    }
    return {
      x: node.centerX,
      y: node.centerY,
      via: "selector",
      ref: node.ref,
      label: node.label,
      ...(node.resourceId ? { resourceId: node.resourceId } : {}),
      candidates: selected.candidates,
    };
  }

  async tap(
    sessionID: string,
    input: TapInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const target = await this.resolveTapTarget(sessionID, current, input, options.signal);
      await this.adb.inputTap(current.serial, target.x, target.y, { signal: options.signal });
      return { kind: "tap", serial: current.serial, ...target };
    });
  }

  async longPress(
    sessionID: string,
    input: TapInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const target = await this.resolveTapTarget(sessionID, current, input, options.signal);
      const durationMs = clamp(Math.round(input.durationMs ?? 700), 300, 10_000);
      await this.adb.inputLongPress(current.serial, target.x, target.y, durationMs, {
        signal: options.signal,
      });
      return { kind: "longPress", serial: current.serial, ...target, durationMs };
    });
  }

  async doubleTap(
    sessionID: string,
    input: TapInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const target = await this.resolveTapTarget(sessionID, current, input, options.signal);
      await this.adb.inputDoubleTap(current.serial, target.x, target.y, { signal: options.signal });
      return { kind: "doubleTap", serial: current.serial, ...target };
    });
  }

  /**
   * Polls the UI until a node/foreground condition matches. Does not hold the
   * device queue while waiting so panel touches keep flowing. On a node match
   * the matching snapshot is cached, so its ref can be passed to tap directly.
   */
  async waitFor(
    sessionID: string,
    input: WaitInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<WaitResult> {
    const lease = this.requireLease(sessionID);
    const conditions: Array<
      | { key: "text"; value: string }
      | { key: "id"; value: string }
      | { key: "desc"; value: string }
      | { key: "foreground"; value: string }
    > = [];
    for (const key of ["text", "id", "desc", "foreground"] as const) {
      const value = input[key];
      if (value !== undefined) {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw new AndroidError("INVALID_ARGUMENT", `${key} must be a non-empty string`);
        }
        conditions.push({ key, value: value.trim() });
      }
    }
    if (conditions.length !== 1) {
      throw new AndroidError(
        "INVALID_ARGUMENT",
        "Provide exactly one of: text, id, desc (wait for a UI node) or foreground (wait for an app/activity)",
      );
    }
    const condition = conditions[0];
    if (condition === undefined) {
      throw new AndroidError("INVALID_ARGUMENT", "A wait condition is required");
    }
    const timeoutMs = clamp(Math.round(input.timeoutMs ?? 5000), 100, 60_000);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const pollIntervalMs = 200;
    let polls = 0;
    let lastError: string | undefined;

    const timeoutError = (serial: string): AndroidError => {
      const what =
        condition.key === "foreground"
          ? `foreground matching ${JSON.stringify(condition.value)}`
          : `${condition.key === "text" ? "text" : condition.key === "desc" ? "content-desc" : "resource-id"} matching ${JSON.stringify(condition.value)}`;
      return new AndroidError(
        "TIMEOUT",
        `Timed out after ${timeoutMs}ms waiting for ${what} on ${serial}${lastError !== undefined ? ` (last error: ${lastError})` : ""}`,
        { timeoutMs, polls, elapsedMs: Date.now() - startedAt, ...(lastError !== undefined ? { lastError } : {}) },
      );
    };

    for (;;) {
      if (options.signal?.aborted) {
        throw new AndroidError("CANCELLED", "wait cancelled");
      }
      const current = this.requireSameLease(sessionID, lease.serial);
      const adb = this.adb;
      const remainingBeforePoll = deadline - Date.now();
      if (remainingBeforePoll <= 0) throw timeoutError(current.serial);
      polls += 1;
      const pollOptions = {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        timeoutMs: Math.max(1, remainingBeforePoll),
      };

      if (condition.key === "foreground") {
        const foreground = await adb.foreground(current.serial, pollOptions);
        if (
          foreground !== undefined &&
          foreground.toLowerCase().includes(condition.value.toLowerCase())
        ) {
          return {
            kind: "wait",
            serial: current.serial,
            elapsedMs: Date.now() - startedAt,
            polls,
            condition: { foreground: condition.value },
            foreground,
          };
        }
      } else {
        try {
          const xml = await adb.dumpUiXml(current.serial, pollOptions);
          const snapshot = buildSnapshot(parseUiXml(xml));
          const selector: TapSelector =
            condition.key === "text"
              ? { text: condition.value }
              : condition.key === "id"
                ? { id: condition.value }
                : { desc: condition.value };
          const rawMatches = matchNodes(snapshot.nodes, selector);
          if (rawMatches.length > 0) {
            const enabled = rawMatches.filter((node) => node.enabled);
            const clickable = enabled.filter((node) => node.clickable);
            const node = clickable[0] ?? enabled[0] ?? rawMatches[0];
            if (node === undefined) continue;
            this.snapshots.set(sessionID, {
              serial: current.serial,
              takenAt: Date.now(),
              nodes: snapshot.nodes,
            });
            return {
              kind: "wait",
              serial: current.serial,
              elapsedMs: Date.now() - startedAt,
              polls,
              condition: { [condition.key]: condition.value },
              matched: {
                ref: node.ref,
                x: node.centerX,
                y: node.centerY,
                ...(node.text ? { text: node.text } : {}),
                ...(node.contentDesc ? { desc: node.contentDesc } : {}),
                ...(node.resourceId ? { resourceId: node.resourceId } : {}),
                ...(node.clickable ? { clickable: true } : {}),
              },
            };
          }
        } catch (err) {
          if (err instanceof AndroidError && err.code === "CANCELLED") throw err;
          // Transient dump failures while the UI animates should not abort the wait.
          lastError = errorMessage(err);
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError(current.serial);
      await sleep(Math.min(pollIntervalMs, remaining), options.signal);
    }
  }

  async swipe(
    sessionID: string,
    input: SwipeInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const display = await this.displayFor(current.serial, { signal: options.signal });
      const hasDirection = input.direction !== undefined;
      const hasPx =
        input.x1 !== undefined || input.y1 !== undefined || input.x2 !== undefined || input.y2 !== undefined;
      const hasNorm =
        input.nx1 !== undefined || input.ny1 !== undefined || input.nx2 !== undefined || input.ny2 !== undefined;
      const modes = [hasDirection, hasPx, hasNorm].filter(Boolean).length;
      if (modes !== 1) {
        throw new AndroidError(
          "INVALID_ARGUMENT",
          "Provide exactly one of: direction, x1/y1/x2/y2, or nx1/ny1/nx2/ny2",
        );
      }
      let points: { x1: number; y1: number; x2: number; y2: number };
      if (hasDirection) {
        points = this.resolveSwipe({ kind: "swipe", direction: input.direction! }, display);
      } else if (hasNorm) {
        if (
          input.nx1 === undefined ||
          input.ny1 === undefined ||
          input.nx2 === undefined ||
          input.ny2 === undefined
        ) {
          throw new AndroidError("INVALID_ARGUMENT", "swipe requires nx1, ny1, nx2 and ny2");
        }
        points = this.resolveSwipe(
          { kind: "swipe", nx1: input.nx1, ny1: input.ny1, nx2: input.nx2, ny2: input.ny2 },
          display,
        );
      } else {
        if (
          input.x1 === undefined ||
          input.y1 === undefined ||
          input.x2 === undefined ||
          input.y2 === undefined
        ) {
          throw new AndroidError("INVALID_ARGUMENT", "swipe requires x1, y1, x2 and y2");
        }
        points = this.resolveSwipe(
          { kind: "swipe", x1: input.x1, y1: input.y1, x2: input.x2, y2: input.y2 },
          display,
        );
      }
      const durationMs = clamp(Math.round(input.durationMs ?? 320), 20, 10_000);
      await this.adb.inputSwipe(
        current.serial,
        points.x1,
        points.y1,
        points.x2,
        points.y2,
        durationMs,
        { signal: options.signal },
      );
      return {
        kind: "swipe",
        serial: current.serial,
        ...points,
        durationMs,
        ...(input.direction !== undefined ? { direction: input.direction } : {}),
      };
    });
  }

  async typeText(
    sessionID: string,
    text: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    validateAsciiText(text);
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      await this.adb.inputText(current.serial, text, { signal: options.signal });
      return { kind: "text", serial: current.serial, text };
    });
  }

  async pressKey(
    sessionID: string,
    key: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    const code = keyeventForName(key);
    if (code === null) {
      throw new AndroidError(
        "INVALID_ARGUMENT",
        `Unknown key ${JSON.stringify(key)}. Use a name like back, home, recents, enter, tab, escape, backspace, arrow_up/down/left/right, volume_up/down, power, wakeup, or a numeric keycode.`,
      );
    }
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      await this.adb.inputKeyevent(current.serial, code, { signal: options.signal });
      return { kind: "key", serial: current.serial, key, keyCode: code };
    });
  }

  async launchApp(
    sessionID: string,
    input: LaunchInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ActionResult> {
    if ((input.package === undefined || input.package.length === 0) && (input.url === undefined || input.url.length === 0)) {
      throw new AndroidError("INVALID_ARGUMENT", "launch requires package or url");
    }
    if (input.url !== undefined && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input.url)) {
      throw new AndroidError("INVALID_ARGUMENT", "url must include a scheme (for example https:// or myapp://)");
    }
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const output = await this.adb.launch(
        current.serial,
        {
          ...(input.package !== undefined ? { package: input.package } : {}),
          ...(input.activity !== undefined ? { activity: input.activity } : {}),
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.stop !== undefined ? { stop: input.stop } : {}),
        },
        { signal: options.signal },
      );
      return {
        kind: "launch",
        serial: current.serial,
        ...(input.package !== undefined ? { package: input.package } : {}),
        ...(input.activity !== undefined ? { activity: input.activity } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        output,
      };
    });
  }

  async installApk(
    sessionID: string,
    input: { path: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<InstallResult> {
    const lease = this.requireLease(sessionID);
    const file = resolveWorkspaceApk(this.workspaceDir, input.path);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const result = await this.adb.installApk(current.serial, file.path, { signal: options.signal });
      return {
        kind: "install",
        serial: current.serial,
        path: file.path,
        relativePath: file.relativePath,
        output: result.output,
      };
    });
  }

  async logcat(
    sessionID: string,
    input: LogcatInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<LogcatActionResult> {
    const lease = this.requireLease(sessionID);
    return this.enqueue(`device:${lease.serial}`, async () => {
      const current = this.requireSameLease(sessionID, lease.serial);
      const adb = this.adb;
      if (input.clear === true) {
        await adb.clearLogcat(current.serial, { signal: options.signal });
      }
      const result = await adb.logcat(
        current.serial,
        input.lines ?? 200,
        input.filter,
        { signal: options.signal },
      );
      return {
        kind: "logcat",
        ...result,
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.clear === true ? { cleared: true } : {}),
      };
    });
  }

  async avdAction(
    sessionID: string,
    input: AvdActionInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<AvdActionResult> {
    if (input.action === "list") {
      const listed = await this.listDevices(sessionID, options);
      return { kind: "avd", action: "list", avds: listed.avds, devices: listed.devices };
    }
    if (input.action === "start") {
      return this.enqueue("lifecycle", async () => {
        let avdName = input.avdName;
        if (avdName === undefined) {
          const available = this.tools.emulator !== null ? await listAvdNames(this.tools.emulator, options) : [];
          avdName = this.options.defaultAvd ?? (available.length === 1 ? available[0] : undefined);
          if (avdName === undefined) {
            throw new AndroidError(
              "INVALID_ARGUMENT",
              available.length === 0
                ? "No AVDs found. Create one with avdmanager or Android Studio."
                : `Pass avdName; available: ${available.join(", ")}`,
            );
          }
        }
        const running = await this.resolveAvdSerial(avdName, options);
        if (running !== undefined) {
          return { kind: "avd", action: "start", avdName, serial: running, alreadyRunning: true };
        }
        const booted = await this.bootAvd(avdName, options);
        // Give the launcher a moment to settle before the first screenshot.
        await sleep(750);
        return {
          kind: "avd",
          action: "start",
          avdName,
          serial: booted.serial,
          alreadyRunning: false,
          ...(booted.logPath ? { logPath: booted.logPath } : {}),
        };
      });
    }
    // stop
    return this.enqueue("lifecycle", async () => {
      const adb = this.adb;
      let serial = input.serial ?? this.leases.get(sessionID)?.serial;
      if (serial === undefined && input.avdName !== undefined) {
        serial = await this.resolveAvdSerial(input.avdName, options);
        if (serial === undefined) {
          throw new AndroidError("DEVICE_NOT_FOUND", `AVD ${input.avdName} is not running`);
        }
      }
      if (serial === undefined) {
        throw new AndroidError("INVALID_ARGUMENT", "avd stop requires serial, avdName, or an attached device");
      }
      if (!isEmulatorSerial(serial)) {
        throw new AndroidError("INVALID_ARGUMENT", `Device ${serial} is not an emulator; refusing to stop it`);
      }
      const devices = await adb.devices({ signal: options.signal });
      const listed = devices.find((device) => device.serial === serial);
      if (listed === undefined) {
        this.releaseLeasesForSerial(serial);
        return { kind: "avd", action: "stop", serial, stopped: true, note: "not running" };
      }
      try {
        await adb.emulatorKill(serial, { signal: options.signal });
      } catch (err) {
        // The emulator may have gone away between discovery and kill.
        const again = await adb.devices({ signal: options.signal }).catch(() => []);
        if (again.some((device) => device.serial === serial)) throw err;
      }
      await waitForEmulatorGone(adb, serial, { signal: options.signal });
      this.releaseLeasesForSerial(serial);
      return { kind: "avd", action: "stop", serial, stopped: true };
    });
  }

  async checkDeviceOnline(serial: string, options: { signal?: AbortSignal } = {}): Promise<DisplayInfo> {
    const devices = await this.adb.devices({ signal: options.signal });
    const found = devices.find((device) => device.serial === serial);
    if (found === undefined) {
      throw new AndroidError("DEVICE_NOT_FOUND", `Device ${serial} is no longer connected`, { serial });
    }
    if (!isOnlineState(found.state)) {
      throw new AndroidError("DEVICE_OFFLINE", `Device ${serial} is ${found.state}`, { serial, state: found.state });
    }
    return this.displayFor(serial, { force: true, signal: options.signal });
  }

  private releaseLeasesForSerial(serial: string): void {
    const owner = this.leaseOwnerBySerial.get(serial);
    if (owner !== undefined) {
      this.detachLease(owner);
      return;
    }
    for (const [sessionID, lease] of this.leases) {
      if (lease.serial === serial) this.detachLease(sessionID);
    }
  }

  dispose(): void {
    this.closed = true;
    for (const controller of this.attachControllers.values()) controller.abort();
    this.attachControllers.clear();
    this.sessionGenerations.clear();
    this.leases.clear();
    this.leaseOwnerBySerial.clear();
    this.snapshots.clear();
    this.displayCache.clear();
  }
}
