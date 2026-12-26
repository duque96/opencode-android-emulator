// Runtime state for the Android Emulator GUI panel: session lease, device
// list, live stream target, pointer/keyboard forwarding over RPC to the
// server plugin (which owns the device lease and the operation queue).

"use strict";

const { createRpc } = require("./rpc");
const { createAndroidStream } = require("./stream");

const SYNC_INTERVAL_S = 2;
const SCROLL_THROTTLE_MS = 350;

/**
 * @typedef {{
 *   sessionId: string | null,
 *   directory: string,
 *   local: boolean,
 *   loaded: boolean,
 *   loadingDevices: boolean,
 *   devicesLoaded: boolean,
 *   busy: string | null,
 *   lease: any | null,
 *   selected: string,
 *   devices: any[],
 *   avds: any[],
 *   tools: any,
 *   listErrors: string[],
 *   syncError: string,
 *   actionError: string,
 * }} PanelState
 *
 * @typedef {{
 *   nx: number,
 *   ny: number,
 * }} PointerState
 */

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  if (err instanceof Error && err.message.trim() !== "") return err.message;
  if (typeof err === "string" && err.trim() !== "") return err;
  return "Unknown error";
}

/**
 * @param {{
 *   Server: ServerService,
 *   Process: ProcessService | null,
 *   Images: ImagesService | null,
 *   I18n: I18nService,
 *   options: {
 *     streamPollMs: number,
 *     captureTimeoutMs: number,
 *     streamMode?: "auto" | "mjpeg" | "screencap",
 *     streamWidth?: number,
 *     streamFps?: number,
 *     streamJpegQuality?: number,
 *   },
 *   changed: ScriptSignal<any[]>,
 * }} env
 */
function createRuntime(env) {
  const { Server, Process, Images, I18n, options, changed } = env;
  const rpc = createRpc(Server);

  /** @type {PanelState} */
  const state = {
    sessionId: null,
    directory: "",
    local: isLocalServer(),
    loaded: false,
    loadingDevices: false,
    devicesLoaded: false,
    busy: null,
    lease: null,
    selected: "",
    devices: [],
    avds: [],
    tools: { adb: false, emulator: false, ffmpeg: false },
    listErrors: [],
    syncError: "",
    actionError: "",
  };

  /** @type {PointerState | null} */
  let pointer = null;
  /** @type {Array<{ phase: "down" | "move" | "up" | "cancel", nx: number, ny: number }>} */
  let touchCommands = [];
  let touchPumping = false;
  let viewerActive = false;
  let selectedDirty = false;
  let syncGeneration = 0;
  let syncRunning = false;
  let deviceLoadGeneration = 0;
  let lastSyncSignature = "";
  let lastScrollAt = 0;
  let disposed = false;

  /** @type {any} */
  let stream = null;
  let streamConfigKey = "";

  const emptyStreamSnapshot = () => ({
    active: false,
    serial: "",
    image: null,
    width: 0,
    height: 0,
    fps: 0,
    frames: 0,
    capturing: false,
    error: "",
    backend: "",
  });

  function currentStreamConfigKey() {
    const ffmpegPath =
      state.tools && typeof state.tools.ffmpegPath === "string" ? state.tools.ffmpegPath : "";
    return [
      ffmpegPath,
      options.streamMode ?? "auto",
      String(options.streamWidth ?? ""),
      String(options.streamFps ?? ""),
      String(options.streamJpegQuality ?? ""),
      String(options.streamPollMs ?? ""),
      String(options.captureTimeoutMs ?? ""),
    ].join("|");
  }

  function ensureStream() {
    const key = currentStreamConfigKey();
    if (stream !== null && streamConfigKey === key) return stream;
    if (stream !== null) {
      stream.dispose();
      stream = null;
    }
    streamConfigKey = key;
    const ffmpegPath =
      state.tools && typeof state.tools.ffmpegPath === "string" ? state.tools.ffmpegPath : "";
    stream = createAndroidStream({
      Process,
      Images,
      pollMs: options.streamPollMs,
      timeoutMs: options.captureTimeoutMs,
      ffmpegPath,
      ...(options.streamMode !== undefined ? { streamMode: options.streamMode } : {}),
      ...(options.streamWidth !== undefined ? { streamWidth: options.streamWidth } : {}),
      ...(options.streamFps !== undefined ? { streamFps: options.streamFps } : {}),
      ...(options.streamJpegQuality !== undefined
        ? { streamJpegQuality: options.streamJpegQuality }
        : {}),
      onChange: () => {
        if (!disposed) changed.Fire();
      },
    });
    return stream;
  }

  function fire() {
    if (!disposed) changed.Fire();
  }

  /**
   * RPC requests must name the session's workspace directory so the server
   * routes them to the same location-scoped plugin instance that owns the
   * session lease. Without it the request hits the default location instance
   * (which has no lease) and the panel shows "No Android device attached".
   * @param {number} timeout
   */
  function rpcOptions(timeout) {
    return {
      timeout,
      ...(typeof state.directory === "string" && state.directory.length > 0
        ? { directory: state.directory }
        : {}),
    };
  }

  function isLocalServer() {
    try {
      return Server.IsLocal() === true;
    } catch {
      return false;
    }
  }

  /** @param {any} lease */
  function leaseKey(lease) {
    if (!lease || typeof lease !== "object") return "";
    const display = lease.display && typeof lease.display === "object" ? lease.display : {};
    return [
      lease.serial ?? "",
      lease.avdName ?? "",
      lease.model ?? "",
      display.width ?? 0,
      display.height ?? 0,
      display.rotation ?? 0,
    ].join("|");
  }

  /** @param {any} lease */
  function choiceForLease(lease) {
    if (!lease || typeof lease !== "object" || typeof lease.serial !== "string") return "";
    return `serial:${lease.serial}`;
  }

  function updateStreamTarget() {
    const configKey = currentStreamConfigKey();
    if (stream !== null && streamConfigKey !== configKey) {
      stream.dispose();
      stream = null;
    }
    if (
      !viewerActive ||
      !state.local ||
      state.lease === null ||
      !state.tools ||
      state.tools.adb !== true ||
      typeof state.tools.adbPath !== "string" ||
      state.tools.adbPath.length === 0
    ) {
      if (stream !== null) stream.setTarget(null);
      return;
    }
    ensureStream().setTarget({
      sessionID: state.sessionId ?? "",
      serial: state.lease.serial,
      adbPath: state.tools.adbPath,
    });
  }

  function chooseInitialSelection() {
    if (state.lease !== null) return choiceForLease(state.lease);
    const online = state.devices.filter(
      (device) => device && device.state === "device" && device.busy !== true,
    );
    if (online.length === 1) return `serial:${online[0].serial}`;
    const stoppedAvds = state.avds.filter((avd) => avd && avd.running !== true);
    if (online.length === 0 && stoppedAvds.length === 1 && state.tools && state.tools.emulator === true) {
      return `avd:${stoppedAvds[0].name}`;
    }
    return "";
  }

  /** @returns {{ value: string, label: string }[]} */
  function getChoices() {
    /** @type {{ value: string, label: string }[]} */
    const choices = [];
    const seen = new Set();
    if (state.lease !== null) {
      const value = choiceForLease(state.lease);
      if (value !== "") {
        const name =
          state.lease.avdName ??
          state.lease.model ??
          state.lease.serial;
        choices.push({
          value,
          label: `${I18n.T("device.attached")}: ${name} · ${state.lease.serial}`,
        });
        seen.add(value);
      }
    }
    for (const device of state.devices) {
      if (!device || typeof device.serial !== "string") continue;
      const value = `serial:${device.serial}`;
      if (seen.has(value)) continue;
      seen.add(value);
      const name = device.avdName ? `${I18n.T("device.avd")} ${device.avdName}` : (device.model ?? device.serial);
      const parts = [name, device.serial];
      if (device.state !== "device") parts.push(String(device.state));
      if (device.busy === true) parts.push(I18n.T("device.busy"));
      choices.push({ value, label: parts.join(" · ") });
    }
    for (const avd of state.avds) {
      if (!avd || typeof avd.name !== "string" || avd.running === true) continue;
      const value = `avd:${avd.name}`;
      if (seen.has(value)) continue;
      seen.add(value);
      choices.push({
        value,
        label: `${I18n.T("device.avd")} ${avd.name} · ${I18n.T("device.stopped")}`,
      });
    }
    return choices;
  }

  /** @param {string} value */
  function selectChoice(value) {
    if (typeof value !== "string") return;
    state.selected = value;
    selectedDirty = true;
    fire();
  }

  /**
   * @param {string} sessionId
   * @param {number} gen
   */
  async function loadDevices(sessionId, gen) {
    const myGen = ++deviceLoadGeneration;
    state.loadingDevices = true;
    fire();
    try {
      /** @type {any} */
      const res = await rpc.call("devices", { sessionID: sessionId }, rpcOptions(20));
      if (disposed || state.sessionId !== sessionId || myGen !== deviceLoadGeneration) return;
      state.devices = Array.isArray(res.devices) ? res.devices : [];
      state.avds = Array.isArray(res.avds) ? res.avds : [];
      if (res.tools && typeof res.tools === "object") state.tools = res.tools;
      state.listErrors = Array.isArray(res.errors)
        ? res.errors.filter((/** @type {any} */ entry) => typeof entry === "string")
        : [];
      state.devicesLoaded = true;
      if (!selectedDirty) state.selected = chooseInitialSelection();
      updateStreamTarget();
    } catch (err) {
      if (disposed || state.sessionId !== sessionId) return;
      state.listErrors = [errorMessage(err)];
    } finally {
      if (myGen === deviceLoadGeneration && state.sessionId === sessionId) {
        state.loadingDevices = false;
        fire();
      }
      void gen;
    }
  }

  /**
   * @param {string} sessionId
   * @param {number} gen
   */
  async function syncOnce(sessionId, gen) {
    if (!state.local) return;
    /** @type {any} */
    let res;
    try {
      res = await rpc.call("state", { sessionID: sessionId }, rpcOptions(15));
    } catch (err) {
      if (disposed || gen !== syncGeneration || state.sessionId !== sessionId) return;
      const message = errorMessage(err);
      if (state.syncError !== message) {
        state.syncError = message;
        fire();
      }
      return;
    }
    if (disposed || gen !== syncGeneration || state.sessionId !== sessionId) return;
    const clearedSyncError = state.syncError !== "";
    if (clearedSyncError) state.syncError = "";

    const previousKey = leaseKey(state.lease);
    const nextLease = res && typeof res === "object" && res.device && typeof res.device === "object"
      ? res.device
      : null;
    const nextTools = res && typeof res === "object" && res.tools && typeof res.tools === "object"
      ? res.tools
      : state.tools;
    state.lease = nextLease;
    state.tools = nextTools;
    state.loaded = true;
    const nextKey = leaseKey(nextLease);
    const leaseChanged = nextKey !== previousKey;
    if (leaseChanged) {
      selectedDirty = false;
      state.actionError = "";
      if (state.busy === "connecting" || state.busy === "detaching") state.busy = null;
      state.selected = choiceForLease(nextLease);
    } else if (nextLease !== null && !selectedDirty) {
      state.selected = choiceForLease(nextLease);
    }
    try {
      updateStreamTarget();
    } catch (err) {
      // A stream/UI setup failure must never prevent the attached device from
      // rendering or kill the sync loop.
      state.syncError = errorMessage(err);
    }

    const signature = [
      nextKey,
      String(state.tools.adb === true),
      String(state.tools.emulator === true),
      String(state.tools.adbPath ?? ""),
      String(state.tools.ffmpegPath ?? ""),
      state.selected,
      String(leaseChanged),
      state.syncError,
    ].join("|");
    if (signature !== lastSyncSignature || clearedSyncError) {
      lastSyncSignature = signature;
      fire();
    }

    if (!state.devicesLoaded || leaseChanged) {
      await loadDevices(sessionId, gen);
    }
  }

  /** @param {string} sessionId */
  function startSync(sessionId) {
    const gen = ++syncGeneration;
    syncRunning = true;
    void (async () => {
      try {
        while (!disposed && gen === syncGeneration && state.sessionId === sessionId) {
          if (!viewerActive) break;
          try {
            await syncOnce(sessionId, gen);
          } catch (err) {
            if (gen === syncGeneration && state.sessionId === sessionId) {
              state.syncError = errorMessage(err);
              fire();
            }
          }
          await task.wait(SYNC_INTERVAL_S);
        }
      } finally {
        if (gen === syncGeneration) syncRunning = false;
      }
    })();
  }

  function stopSync() {
    syncGeneration += 1;
    syncRunning = false;
  }

  /** @param {string} sessionId */
  function resetForSession(sessionId) {
    stopSync();
    deviceLoadGeneration += 1;
    state.sessionId = sessionId;
    state.loaded = false;
    state.loadingDevices = false;
    state.devicesLoaded = false;
    state.busy = null;
    state.lease = null;
    state.selected = "";
    state.devices = [];
    state.avds = [];
    state.tools = { adb: false, emulator: false, ffmpeg: false };
    state.listErrors = [];
    state.syncError = "";
    state.actionError = "";
    selectedDirty = false;
    lastSyncSignature = "";
    pointer = null;
    touchCommands = [];
    if (stream !== null) {
      stream.dispose();
      stream = null;
    }
    streamConfigKey = "";
  }

  /**
   * Called (deferred) from the panel render with its current active state.
   * Idempotent: it only reconciles viewing/sync loops with what the host shows.
   * @param {string} sessionId
   * @param {boolean} active
   * @param {string} [directory]
   */
  function reconcile(sessionId, active, directory) {
    if (disposed || typeof sessionId !== "string" || sessionId.length === 0) return;
    if (typeof directory === "string" && directory.length > 0) state.directory = directory;
    state.local = isLocalServer();
    if (!active) {
      if (state.sessionId === sessionId && viewerActive) {
        viewerActive = false;
        if (stream !== null) stream.setTarget(null);
        stopSync();
        fire();
      }
      return;
    }
    const switched = state.sessionId !== sessionId;
    if (switched) resetForSession(sessionId);
    viewerActive = true;
    if (!state.local) {
      if (stream !== null) stream.setTarget(null);
      return;
    }
    updateStreamTarget();
    if (!syncRunning) startSync(sessionId);
  }

  async function refreshDevices() {
    if (state.sessionId === null || state.busy !== null || state.loadingDevices) return;
    state.actionError = "";
    const sessionId = state.sessionId;
    if (!state.local) return;
    await loadDevices(sessionId, syncGeneration);
    fire();
  }

  async function attachSelected() {
    if (state.sessionId === null || state.busy !== null) return;
    const choice = state.selected;
    if (choice.startsWith("avd:") || choice.startsWith("serial:")) {
      // Continue below.
    } else {
      return;
    }
    const isAvd = choice.startsWith("avd:");
    const value = choice.slice(choice.indexOf(":") + 1);
    if (value.length === 0) return;
    const sessionId = state.sessionId;
    state.busy = isAvd ? "booting" : "connecting";
    state.actionError = "";
    state.syncError = "";
    selectedDirty = true;
    fire();
    try {
      /** @type {any} */
      const res = await rpc.call(
        "attach",
        isAvd ? { sessionID: sessionId, avdName: value } : { sessionID: sessionId, serial: value },
        rpcOptions(300),
      );
      if (disposed || state.sessionId !== sessionId) return;
      state.lease = res && typeof res === "object" && res.device && typeof res.device === "object" ? res.device : null;
      if (res && typeof res === "object" && res.tools && typeof res.tools === "object") {
        state.tools = res.tools;
      }
      selectedDirty = false;
      state.selected = choiceForLease(state.lease);
      updateStreamTarget();
      await loadDevices(sessionId, syncGeneration);
    } catch (err) {
      if (disposed || state.sessionId !== sessionId) return;
      state.actionError = errorMessage(err);
      // Keep the user's chosen device selected so a retry is one click away.
      state.selected = choice;
    } finally {
      if (!disposed && state.sessionId === sessionId) {
        state.busy = null;
        fire();
      }
    }
  }

  async function detach() {
    if (state.sessionId === null || state.busy !== null) return;
    const sessionId = state.sessionId;
    state.busy = "detaching";
    state.actionError = "";
    fire();
    try {
      /** @type {any} */
      const res = await rpc.call("detach", { sessionID: sessionId }, rpcOptions(30));
      if (disposed || state.sessionId !== sessionId) return;
      state.lease = res && typeof res === "object" && res.device && typeof res.device === "object" ? res.device : null;
      if (res && typeof res === "object" && res.tools && typeof res.tools === "object") {
        state.tools = res.tools;
      }
      selectedDirty = false;
      state.selected = "";
      updateStreamTarget();
      await loadDevices(sessionId, syncGeneration);
    } catch (err) {
      if (disposed || state.sessionId !== sessionId) return;
      state.actionError = errorMessage(err);
    } finally {
      if (!disposed && state.sessionId === sessionId) {
        state.busy = null;
        fire();
      }
    }
  }

  /**
   * @param {Record<string, any>} action
   */
  async function performAction(action) {
    if (state.sessionId === null || state.lease === null || state.busy !== null) return;
    const sessionId = state.sessionId;
    try {
      await rpc.call("action", { sessionID: sessionId, action }, rpcOptions(30));
      if (!disposed && state.sessionId === sessionId && state.actionError !== "") {
        state.actionError = "";
        fire();
      }
    } catch (err) {
      if (!disposed && state.sessionId === sessionId) {
        state.actionError = errorMessage(err);
        fire();
      }
    }
  }

  /**
   * Live touch queue: serializes DOWN/MOVE/UP RPCs for the session, coalescing
   * consecutive MOVE commands to the newest pointer position so a slow adb
   * round-trip never builds a backlog and the device follows the pointer live.
   * @param {"down" | "move" | "up" | "cancel"} phase
   * @param {number} nx
   * @param {number} ny
   */
  function enqueueTouch(phase, nx, ny) {
    if (disposed) return;
    if (
      phase === "move" &&
      touchCommands.length > 0 &&
      touchCommands[touchCommands.length - 1].phase === "move"
    ) {
      touchCommands[touchCommands.length - 1] = { phase, nx, ny };
      return;
    }
    if (
      phase === "up" &&
      touchCommands.length > 0 &&
      touchCommands[touchCommands.length - 1].phase === "move"
    ) {
      // UP already carries the final point; the queued intermediate MOVE is redundant.
      touchCommands.pop();
    }
    touchCommands.push({ phase, nx, ny });
    void pumpTouchCommands();
  }

  async function pumpTouchCommands() {
    if (touchPumping) return;
    touchPumping = true;
    try {
      while (touchCommands.length > 0) {
        const command = touchCommands.shift();
        if (command === undefined) break;
        if (disposed || state.sessionId === null || !state.local) {
          touchCommands = [];
          break;
        }
        const sessionId = state.sessionId;
        try {
          await rpc.call(
            "action",
            {
              sessionID: sessionId,
              action: { kind: "touch", phase: command.phase, nx: command.nx, ny: command.ny },
            },
            rpcOptions(15),
          );
          if (!disposed && state.sessionId === sessionId && state.actionError !== "") {
            state.actionError = "";
            fire();
          }
        } catch (err) {
          if (!disposed && state.sessionId === sessionId) {
            state.actionError = errorMessage(err);
            fire();
          }
        }
      }
    } finally {
      touchPumping = false;
      if (!disposed && touchCommands.length > 0) void pumpTouchCommands();
    }
  }

  /**
   * @param {number} nx
   * @param {number} ny
   */
  function touchPoint(nx, ny) {
    const clamp = (/** @type {number} */ value) =>
      Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    return { nx: clamp(nx), ny: clamp(ny) };
  }

  /** @param {SurfacePointerEvent} event */
  function onPointerDown(event) {
    if (disposed || !event.inside || state.lease === null || state.busy !== null) {
      pointer = null;
      return;
    }
    const point = touchPoint(event.nx, event.ny);
    pointer = { nx: point.nx, ny: point.ny };
    enqueueTouch("down", point.nx, point.ny);
  }

  /** @param {SurfacePointerEvent} event */
  function onPointerMove(event) {
    if (pointer === null || !event.inside) return;
    const point = touchPoint(event.nx, event.ny);
    pointer.nx = point.nx;
    pointer.ny = point.ny;
    enqueueTouch("move", point.nx, point.ny);
  }

  /** @param {SurfacePointerEvent} event */
  function onPointerUp(event) {
    const active = pointer;
    pointer = null;
    if (active === null || state.lease === null) return;
    const point = event.inside ? touchPoint(event.nx, event.ny) : { nx: active.nx, ny: active.ny };
    enqueueTouch("up", point.nx, point.ny);
  }

  /** @param {SurfaceScrollEvent} event */
  function onScroll(event) {
    if (disposed || !event.inside || state.lease === null || state.busy !== null) return;
    const now = Date.now();
    if (now - lastScrollAt < SCROLL_THROTTLE_MS) return;
    let direction = null;
    if (Math.abs(event.dy) >= Math.abs(event.dx) && Math.abs(event.dy) > 0) {
      direction = event.dy > 0 ? "up" : "down";
    } else if (Math.abs(event.dx) > 0) {
      direction = event.dx > 0 ? "left" : "right";
    }
    if (direction === null) return;
    lastScrollAt = now;
    void performAction({ kind: "swipe", direction });
  }

  /**
   * @param {SurfaceKeyEvent} event
   * @returns {Record<string, any> | null}
   */
  function keyToAction(event) {
    if (event.mod || event.ctrl || event.meta) return null;
    switch (event.key) {
      case "Enter":
        return { kind: "key", key: "enter" };
      case "Backspace":
        return { kind: "key", key: "backspace" };
      case "Escape":
        return { kind: "key", key: "escape" };
      case "Tab":
        return { kind: "key", key: "tab" };
      case "Delete":
        return { kind: "key", key: "forward_delete" };
      case "ArrowUp":
        return { kind: "key", key: "arrow_up" };
      case "ArrowDown":
        return { kind: "key", key: "arrow_down" };
      case "ArrowLeft":
        return { kind: "key", key: "arrow_left" };
      case "ArrowRight":
        return { kind: "key", key: "arrow_right" };
      default:
        break;
    }
    const text =
      typeof event.text === "string" && event.text.length > 0
        ? event.text
        : event.key.length === 1
          ? event.key
          : "";
    if (text.length > 0 && /^[\x20-\x7e]+$/.test(text)) {
      return { kind: "text", text };
    }
    return null;
  }

  /** @param {SurfaceKeyEvent} event */
  function onKeyDown(event) {
    if (disposed || state.lease === null || state.busy !== null) return;
    const action = keyToAction(event);
    if (action !== null) void performAction(action);
  }

  function dispose() {
    disposed = true;
    syncGeneration += 1;
    syncRunning = false;
    deviceLoadGeneration += 1;
    pointer = null;
    touchCommands = [];
    if (stream !== null) {
      stream.dispose();
      stream = null;
    }
  }

  return {
    state,
    reconcile,
    getChoices,
    getStream: () => (stream !== null ? stream.snapshot() : emptyStreamSnapshot()),
    getCurrentChoice: () => choiceForLease(state.lease),
    selectChoice,
    refreshDevices,
    attachSelected,
    detach,
    performAction,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onScroll,
    onKeyDown,
    dispose,
  };
}

module.exports = { createRuntime };
