// Local frame source for the Android panel: polls `adb exec-out screencap -p`
// from the Desktop machine and paints the PNG into a live Images surface.
//
// The panel only talks to the device through this FrameSource. A future phase
// can add a second implementation (screenrecord + ffmpeg -> MJPEG, or RPC
// frames for remote servers) behind the same setTarget/snapshot/dispose API
// without changing panel.js.

"use strict";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const FPS_WINDOW_MS = 2000;
const RELEASE_GRACE_SECONDS = 3;

/**
 * @param {unknown} value
 * @returns {value is Uint8Array}
 */
function isBytes(value) {
  return value instanceof Uint8Array || (ArrayBuffer.isView(value) && typeof (/** @type {any} */ (value).length) === "number");
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ width: number, height: number } | null}
 */
function pngSize(bytes) {
  if (!isBytes(bytes) || bytes.length < 24) return null;
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000) return null;
  return { width, height };
}

/**
 * @typedef {{
 *   sessionID: string,
 *   serial: string,
 *   adbPath: string,
 * }} StreamTarget
 *
 * @typedef {{
 *   active: boolean,
 *   serial: string,
 *   image: ImageId | null,
 *   width: number,
 *   height: number,
 *   fps: number,
 *   frames: number,
 *   capturing: boolean,
 *   error: string,
 *   backend: string,
 * }} StreamSnapshot
 */

/**
 * @param {{
 *   Process: ProcessService | null,
 *   Images: ImagesService | null,
 *   pollMs: number,
 *   timeoutMs: number,
 *   onChange: () => void,
 * }} env
 */
function createScreencapStream(env) {
  const { Process, Images, pollMs, timeoutMs, onChange } = env;

  /** @type {StreamTarget | null} */
  let current = null;
  let generation = 0;
  let disposed = false;
  let capturing = false;
  let frames = 0;
  /** @type {number[]} */
  let stamps = [];
  let error = "";
  /** @type {ImageId | null} */
  let image = null;
  let frameWidth = 0;
  let frameHeight = 0;
  /** @type {TaskHandle | null} */
  let loopTask = null;
  /** Settles when the most recently started run loop has fully stopped. */
  let activeRun = Promise.resolve();

  /** @param {ImageId | null} img */
  function safeRelease(img) {
    if (img === null || Images === null) return;
    try {
      Images.Release(img);
    } catch {
      // The host may have released it already.
    }
  }

  /**
   * Releases an image once the run that may still be uploading to it settles.
   * A fallback delay bounds the wait even if cancelling the task left its
   * promise pending.
   * @param {ImageId | null} img
   * @param {Promise<void>} previousRun
   */
  function scheduleRelease(img, previousRun) {
    if (img === null) return;
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      safeRelease(img);
    };
    void previousRun.then(releaseOnce, releaseOnce);
    if (typeof task.delay === "function") {
      task.delay(Math.ceil(timeoutMs / 1000) + RELEASE_GRACE_SECONDS, releaseOnce);
    } else {
      releaseOnce();
    }
  }

  function changed() {
    if (!disposed) onChange();
  }

  /** @returns {StreamSnapshot} */
  function snapshot() {
    const now = Date.now();
    while (stamps.length > 0 && now - stamps[0] > FPS_WINDOW_MS) stamps.shift();
    const fps = Math.round((stamps.length / (FPS_WINDOW_MS / 1000)) * 10) / 10;
    return {
      active: current !== null,
      serial: current?.serial ?? "",
      image: disposed ? null : image,
      width: frameWidth,
      height: frameHeight,
      fps,
      frames,
      capturing,
      error,
      backend: "screencap",
    };
  }

  /**
   * @param {StreamTarget | null} next
   */
  function setTarget(next) {
    if (disposed) return;
    const normalized =
      next !== null && next.serial.length > 0 && next.adbPath.length > 0 ? next : null;
    if (normalized === null && current === null) return;
    if (
      normalized !== null &&
      current !== null &&
      normalized.serial === current.serial &&
      normalized.adbPath === current.adbPath
    ) {
      return;
    }

    generation += 1;
    const previousRun = activeRun;
    const previousImage = image;
    image = null;
    frameWidth = 0;
    frameHeight = 0;
    scheduleRelease(previousImage, previousRun);
    if (loopTask !== null) {
      try {
        task.cancel(loopTask);
      } catch {
        // The task may have finished on its own.
      }
      loopTask = null;
    }
    current = normalized;
    frames = 0;
    stamps = [];
    error = "";
    capturing = false;

    if (normalized === null) {
      activeRun = Promise.resolve();
      changed();
      return;
    }
    if (Process === null || Images === null) {
      activeRun = Promise.resolve();
      error = "The panel requires OpenCode Desktop with the Process and Images services";
      changed();
      return;
    }

    const runGeneration = generation;
    const target = normalized;
    let resolveRun = () => {};
    activeRun = new Promise((resolve) => {
      resolveRun = resolve;
    });
    /** @type {TaskHandle | null} */
    let handle = null;
    handle = task.spawn(async () => {
      try {
        await runLoop(runGeneration, target);
      } catch (err) {
        if (!disposed && runGeneration === generation && current === target) {
          error = (err instanceof Error ? err.message : String(err)).slice(0, 240);
          capturing = false;
          changed();
        }
      } finally {
        resolveRun();
        if (handle !== null && loopTask === handle) loopTask = null;
      }
    });
    loopTask = handle;
    changed();
  }

  /**
   * @param {number} runGeneration
   * @param {StreamTarget} target
   */
  async function runLoop(runGeneration, target) {
    if (Process === null || Images === null) {
      error = "The panel requires OpenCode Desktop with the Process and Images services";
      changed();
      return;
    }
    while (!disposed && runGeneration === generation && current === target) {
      const started = Date.now();
      capturing = true;
      error = "";
      /** @type {ProcessOutput | null} */
      let result = null;
      let failure = "";
      try {
        result = await Process.RunAsync({
          program: target.adbPath,
          args: ["-s", target.serial, "exec-out", "screencap", "-p"],
          encoding: "bytes",
          timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
        });
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      // A newer target owns the shared state now; leave capturing/image alone.
      if (disposed || runGeneration !== generation || current !== target) return;
      capturing = false;
      if (result === null || result.ok !== true) {
        const detail = result !== null ? (result.stderr || result.error || "").trim() : "";
        error = (failure || detail || "screencap failed").slice(0, 240);
      } else {
        const bytes = result.stdoutBytes;
        const size = bytes !== undefined ? pngSize(bytes) : null;
        if (bytes === undefined || size === null) {
          error = "screencap did not return a valid PNG";
        } else {
          if (image === null || size.width !== frameWidth || size.height !== frameHeight) {
            let created = null;
            try {
              created = Images.CreateSurface(size.width, size.height);
            } catch (err) {
              created = null;
              error = `Could not create the image surface: ${err instanceof Error ? err.message : String(err)}`;
            }
            if (created !== null) {
              const oldImage = image;
              image = created;
              frameWidth = size.width;
              frameHeight = size.height;
              safeRelease(oldImage);
            } else if (error === "") {
              error = "Could not create the image surface";
            }
          }
          if (image !== null && error === "") {
            const targetImage = image;
            let updated = false;
            try {
              updated = await Images.UpdateEncodedAsync(targetImage, bytes);
            } catch {
              updated = false;
            }
            if (disposed || runGeneration !== generation || current !== target) return;
            if (updated) {
              frames += 1;
              stamps.push(Date.now());
              error = "";
            } else {
              error = "Could not decode the PNG frame";
            }
          }
        }
      }
      if (disposed || runGeneration !== generation || current !== target) return;
      changed();
      const elapsed = Date.now() - started;
      const delayMs = Math.max(50, (error === "" ? pollMs : Math.max(pollMs, 1000)) - elapsed);
      try {
        await task.wait(delayMs / 1000);
      } catch {
        return;
      }
    }
    if (!disposed && runGeneration === generation) {
      capturing = false;
      changed();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    const previousRun = activeRun;
    const previousImage = image;
    image = null;
    frameWidth = 0;
    frameHeight = 0;
    scheduleRelease(previousImage, previousRun);
    if (loopTask !== null) {
      try {
        task.cancel(loopTask);
      } catch {
        // The task may have finished on its own.
      }
      loopTask = null;
    }
    current = null;
    capturing = false;
    frames = 0;
    stamps = [];
    error = "";
    activeRun = Promise.resolve();
  }

  return { setTarget, snapshot, dispose };
}

// ---------------------------------------------------------------------------
// Smooth path: `adb screenrecord` (H.264) -> ffmpeg (MJPEG) -> Images surface.
// Falls back to the screencap stream when ffmpeg is missing or the pipeline
// cannot produce frames (auto mode).
// ---------------------------------------------------------------------------

const AUD_BYTES = new Uint8Array([0, 0, 0, 1, 0x09, 0xf0]);
const AUD_SILENCE_MS = 120;
const MAX_JPEG_FRAME_BYTES = 8 * 1024 * 1024;
const DISPLAY_SIZE_TIMEOUT_SECONDS = 3;
const DEFAULT_MAX_STREAM_FPS = 60;

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInt(value, min, max, fallback) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

/** @param {unknown} value @returns {number} */
function evenStreamWidth(value) {
  const clamped = clampInt(value, 240, 1080, 540);
  return clamped % 2 === 0 ? clamped : clamped - 1;
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {Uint8Array}
 */
function concatBytes(a, b) {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} first
 * @param {number} second
 * @param {number} from
 * @returns {number}
 */
function indexOfPair(bytes, first, second, from) {
  for (let index = from; index < bytes.length - 1; index += 1) {
    if (bytes[index] === first && bytes[index + 1] === second) return index;
  }
  return -1;
}

/**
 * Tolerant printable-ASCII snippet from raw output bytes, used in error messages.
 * @param {string} current
 * @param {unknown} chunk
 * @param {number} max
 * @returns {string}
 */
function appendAscii(current, chunk, max) {
  if (!isBytes(chunk)) return current;
  let out = current;
  for (let index = 0; index < chunk.length && out.length < max; index += 1) {
    const code = chunk[index];
    if (code === 10 || code === 13 || (code >= 32 && code <= 126)) {
      out += String.fromCharCode(code);
    }
  }
  return out.slice(-max);
}

/**
 * Classifies the head of a chunk that followed an injected AUD.
 * "check" means only zeros so far (hold it); "yes" is an Annex-B start code;
 * "no" means the AUD split a NAL unit and the stream must be restarted.
 * @param {Uint8Array} bytes
 * @returns {"check" | "yes" | "no"}
 */
function annexBStartVerdict(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  if (zeros === bytes.length) return zeros <= 3 ? "check" : "no";
  return zeros >= 2 && bytes[zeros] === 1 ? "yes" : "no";
}

/**
 * @param {Uint8Array} frame
 * @returns {{ width: number, height: number } | null}
 */
function jpegSize(frame) {
  if (!isBytes(frame) || frame.length < 4 || frame[0] !== 0xff || frame[1] !== 0xd8) return null;
  let index = 2;
  while (index + 3 < frame.length) {
    if (frame[index] !== 0xff) {
      index += 1;
      continue;
    }
    let marker = frame[index + 1];
    while (marker === 0xff && index + 2 < frame.length) {
      index += 1;
      marker = frame[index + 1];
    }
    index += 2;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (index + 1 >= frame.length) return null;
    const length = (frame[index] << 8) | frame[index + 1];
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (index + 6 >= frame.length) return null;
      const height = (frame[index + 3] << 8) | frame[index + 4];
      const width = (frame[index + 5] << 8) | frame[index + 6];
      if (width <= 0 || height <= 0 || width > 20000 || height > 20000) return null;
      return { width, height };
    }
    index += length;
  }
  return null;
}

/**
 * Splits a concatenated MJPEG byte stream into complete JPEG frames.
 * Scans each incoming chunk once and copies each frame only once, instead of
 * re-concatenating and re-scanning the whole pending frame on every chunk.
 * @param {(frame: Uint8Array) => void} onFrame
 */
function createMjpegParser(onFrame) {
  let inFrame = false;
  let pendingFF = false;
  let lastByte = -1;
  /** @type {Uint8Array[]} */
  let parts = [];
  let length = 0;

  function reset() {
    inFrame = false;
    pendingFF = false;
    lastByte = -1;
    parts = [];
    length = 0;
  }

  function emit() {
    const frame = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      frame.set(part, offset);
      offset += part.length;
    }
    reset();
    onFrame(frame);
  }

  return {
    /** @param {unknown} chunk */
    push(chunk) {
      if (!isBytes(chunk) || chunk.length === 0) return;
      let cursor = 0;
      while (cursor < chunk.length) {
        if (!inFrame) {
          if (pendingFF && chunk[cursor] === 0xd8) {
            pendingFF = false;
            inFrame = true;
            parts = [new Uint8Array([0xff, 0xd8])];
            length = 2;
            lastByte = 0xd8;
            cursor += 1;
            continue;
          }
          const start = indexOfPair(chunk, 0xff, 0xd8, cursor);
          if (start < 0) {
            pendingFF = chunk[chunk.length - 1] === 0xff;
            return;
          }
          pendingFF = false;
          inFrame = true;
          parts = [];
          length = 0;
          lastByte = -1;
          cursor = start;
          continue;
        }
        if (lastByte === 0xff && chunk[cursor] === 0xd9) {
          parts.push(chunk.subarray(cursor, cursor + 1));
          length += 1;
          cursor += 1;
          if (length > MAX_JPEG_FRAME_BYTES) {
            reset();
          } else {
            emit();
          }
          continue;
        }
        const end = indexOfPair(chunk, 0xff, 0xd9, cursor);
        if (end < 0) {
          const rest = chunk.subarray(cursor);
          parts.push(rest);
          length += rest.length;
          lastByte = rest[rest.length - 1];
          cursor = chunk.length;
          if (length > MAX_JPEG_FRAME_BYTES) reset();
          continue;
        }
        const part = chunk.subarray(cursor, end + 2);
        parts.push(part);
        length += part.length;
        lastByte = part[part.length - 1];
        cursor = end + 2;
        if (length > MAX_JPEG_FRAME_BYTES) {
          reset();
        } else {
          emit();
        }
      }
    },
  };
}

/**
 * Reads the current oriented display size (`dumpsys window displays`, falling
 * back to `wm size`) so screenrecord can capture at the stream resolution
 * instead of encoding the full panel inside the guest.
 * @param {any} Process
 * @param {StreamTarget} target
 * @returns {Promise<{ width: number, height: number } | null>}
 */
async function queryDisplaySize(Process, target) {
  if (Process === null || typeof Process.RunAsync !== "function") return null;
  const run = async (/** @type {string[]} */ shellArgs) => {
    try {
      const result = await Process.RunAsync({
        program: target.adbPath,
        args: ["-s", target.serial, "shell", ...shellArgs],
        timeout: DISPLAY_SIZE_TIMEOUT_SECONDS,
      });
      if (result === null || result.ok !== true) return "";
      return typeof result.stdout === "string"
        ? result.stdout
        : typeof result.stdoutText === "string"
          ? result.stdoutText
          : "";
    } catch {
      return "";
    }
  };
  // `cur=` is the current orientation (rotates in landscape), unlike wm size.
  const current = parseDisplaySize(await run(["dumpsys", "window", "displays"]));
  if (current !== null) return current;
  return parseDisplaySize(await run(["wm", "size"]));
}

/**
 * @param {string} text
 * @returns {{ width: number, height: number } | null}
 */
function parseDisplaySize(text) {
  const current = /cur=(\d+)x(\d+)/.exec(text);
  const override = /Override size:\s*(\d+)x(\d+)/.exec(text);
  const physical = /Physical size:\s*(\d+)x(\d+)/.exec(text);
  const match = current ?? override ?? physical;
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * Picks a capture size around outWidth, preserving the display aspect ratio
 * and snapping to multiples of 16 (what Android AVC encoders accept best).
 * Fewer guest pixels means less H.264 work on the emulator.
 * @param {{ width: number, height: number }} display
 * @param {number} outWidth
 * @returns {{ width: number, height: number }}
 */
function captureSizeFor(display, outWidth) {
  const snap16 = (/** @type {number} */ value) => Math.max(16, Math.round(value / 16) * 16);
  const maxWidth = Math.max(16, Math.floor(display.width / 16) * 16);
  const width = Math.min(maxWidth, snap16(Math.min(display.width, outWidth)));
  const height = snap16((display.height * width) / display.width);
  return { width, height };
}

/**
 * Exact even output height for streamWidth from the display aspect ratio, so
 * snapping the capture size to 16 px does not change the displayed aspect.
 * @param {{ width: number, height: number }} display
 * @param {number} outWidth
 * @returns {number}
 */
function outputHeightFor(display, outWidth) {
  return Math.max(2, Math.round((display.height * outWidth) / display.width / 2) * 2);
}

/**
 * @param {{
 *   Process: ProcessService | null,
 *   Images: ImagesService | null,
 *   ffmpegPath: string,
 *   streamWidth?: number,
 *   streamFps?: number,
 *   streamJpegQuality?: number,
 *   timeoutMs?: number,
 *   onChange: () => void,
 *   onFatal?: (reason: string) => void,
 * }} env
 */
function createScreenrecordStream(env) {
  const { Process, Images, ffmpegPath, onChange, onFatal } = env;
  const outWidth = evenStreamWidth(env.streamWidth);
  const outFps = clampInt(env.streamFps, 1, DEFAULT_MAX_STREAM_FPS, DEFAULT_MAX_STREAM_FPS);
  const jpegQuality = clampInt(env.streamJpegQuality, 2, 20, 5);
  const minFrameIntervalMs = 1000 / outFps - 2;
  const captureTimeoutMs =
    typeof env.timeoutMs === "number" && Number.isFinite(env.timeoutMs) && env.timeoutMs > 0
      ? env.timeoutMs
      : 10_000;
  let lastAcceptedAt = 0;

  /** @type {StreamTarget | null} */
  let current = null;
  let generation = 0;
  let disposed = false;
  let capturing = false;
  let frames = 0;
  /** @type {number[]} */
  let stamps = [];
  let error = "";
  /** @type {ImageId | null} */
  let image = null;
  let frameWidth = 0;
  let frameHeight = 0;
  /** @type {TaskHandle | null} */
  let loopTask = null;
  /** @type {Promise<void>} */
  let activeRun = Promise.resolve();
  /** @type {{ kill: () => void } | null} */
  let pipeline = null;

  /** @param {ImageId | null} img */
  function safeRelease(img) {
    if (img === null || Images === null) return;
    try {
      Images.Release(img);
    } catch {
      // The host may have released it already.
    }
  }

  /**
   * @param {ImageId | null} img
   * @param {Promise<void>} previousRun
   */
  function scheduleRelease(img, previousRun) {
    if (img === null) return;
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      safeRelease(img);
    };
    void previousRun.then(releaseOnce, releaseOnce);
    if (typeof task.delay === "function") {
      task.delay(Math.ceil(captureTimeoutMs / 1000) + RELEASE_GRACE_SECONDS, releaseOnce);
    } else {
      releaseOnce();
    }
  }

  function changed() {
    if (!disposed) onChange();
  }

  /** @returns {StreamSnapshot} */
  function snapshot() {
    const now = Date.now();
    while (stamps.length > 0 && now - stamps[0] > FPS_WINDOW_MS) stamps.shift();
    const fps = Math.round((stamps.length / (FPS_WINDOW_MS / 1000)) * 10) / 10;
    return {
      active: current !== null,
      serial: current?.serial ?? "",
      image: disposed ? null : image,
      width: frameWidth,
      height: frameHeight,
      fps,
      frames,
      capturing,
      error,
      backend: "screenrecord",
    };
  }

  function killPipeline() {
    const active = pipeline;
    pipeline = null;
    if (active !== null) {
      try {
        active.kill();
      } catch {
        // The pipeline may have finished on its own.
      }
    }
  }

  /**
   * @param {Uint8Array} frame
   * @param {number} gen
   */
  async function processFrame(frame, gen) {
    if (disposed || gen !== generation || Images === null) return;
    const size = jpegSize(frame);
    if (size === null) return;
    if (image === null || size.width !== frameWidth || size.height !== frameHeight) {
      let created = null;
      try {
        created = Images.CreateSurface(size.width, size.height);
      } catch (err) {
        if (gen === generation) {
          error = `Could not create the image surface: ${err instanceof Error ? err.message : String(err)}`;
          changed();
        }
        return;
      }
      if (created === null) {
        if (gen === generation) {
          error = "Could not create the image surface";
          changed();
        }
        return;
      }
      const old = image;
      image = created;
      frameWidth = size.width;
      frameHeight = size.height;
      safeRelease(old);
    }
    const targetImage = image;
    let updated = false;
    try {
      updated = await Images.UpdateEncodedAsync(targetImage, frame);
    } catch {
      updated = false;
    }
    if (disposed || gen !== generation) return;
    if (updated) {
      frames += 1;
      stamps.push(Date.now());
      error = "";
      changed();
    } else {
      error = "Could not decode the JPEG frame";
      changed();
    }
  }

  /**
   * @param {number} gen
   * @param {StreamTarget} target
   * @param {{ width: number, height: number } | null} captureSize
   * @param {number | null} outHeight
   * @returns {Promise<{ cancelled: boolean, error: string }>}
   */
  function runPipeline(gen, target, captureSize, outHeight) {
    return new Promise((resolve) => {
      if (Process === null || Images === null || typeof Process.Spawn !== "function") {
        resolve({ cancelled: false, error: "The panel requires OpenCode Desktop with the Process and Images services" });
        return;
      }
      let settled = false;
      let ffExited = false;
      let adbSnippet = "";
      let ffSnippet = "";
      let audPending = false;
      let lastChunkAt = 0;
      let expectStart = false;
      /** @type {Uint8Array} */
      let postAudHead = new Uint8Array(0);
      /** @type {TaskHandle | null} */
      let audTimer = null;
      /** @type {TaskHandle | null} */
      let pumpTimer = null;
      /** @type {ProcessHandle | null} */
      let ffHandle = null;
      /** @type {ProcessHandle | null} */
      let adbHandle = null;
      /** @type {Uint8Array | null} */
      let latestFrame = null;
      /** @type {Promise<void> | null} */
      let inFlight = null;

      const clearAudTimer = () => {
        if (audTimer !== null) {
          try {
            task.cancel(audTimer);
          } catch {
            // Already fired or cancelled.
          }
          audTimer = null;
        }
      };

      // One watchdog per silence window instead of a new task.delay per H.264
      // chunk. While chunks keep flowing it only re-checks when the window
      // expires; once the screen is idle it injects one AUD and stays asleep.
      const scheduleAudCheck = () => {
        if (settled || audTimer !== null || !audPending) return;
        const check = () => {
          audTimer = null;
          if (settled || !audPending || ffExited || ffHandle === null) return;
          const elapsed = Date.now() - lastChunkAt;
          if (elapsed < AUD_SILENCE_MS) {
            audTimer = task.delay((AUD_SILENCE_MS - elapsed) / 1000, check);
            return;
          }
          audPending = false;
          expectStart = true;
          postAudHead = new Uint8Array(0);
          try {
            ffHandle.WriteBytes(AUD_BYTES);
          } catch {
            // ffmpeg may have exited between checks.
          }
        };
        audTimer = task.delay(AUD_SILENCE_MS / 1000, check);
      };

      const clearPumpTimer = () => {
        if (pumpTimer !== null) {
          try {
            task.cancel(pumpTimer);
          } catch {
            // Already fired or cancelled.
          }
          pumpTimer = null;
        }
      };

      const pump = () => {
        if (settled || inFlight !== null || latestFrame === null) return;
        clearPumpTimer();
        const frame = latestFrame;
        latestFrame = null;
        lastAcceptedAt = Date.now();
        inFlight = processFrame(frame, gen)
          .catch((err) => {
            if (gen === generation) {
              error = err instanceof Error ? err.message : String(err);
              changed();
            }
          })
          .finally(() => {
            inFlight = null;
            if (!settled && latestFrame !== null) schedulePump();
          });
      };

      const schedulePump = () => {
        if (settled || inFlight !== null || latestFrame === null) return;
        const waitMs = Math.max(0, minFrameIntervalMs - (Date.now() - lastAcceptedAt));
        if (waitMs <= 0) {
          pump();
          return;
        }
        if (pumpTimer !== null) return;
        pumpTimer = task.delay(waitMs / 1000, () => {
          pumpTimer = null;
          if (!settled) pump();
        });
      };

      /**
       * @param {boolean} cancelled
       * @param {string} reason
       */
      const finish = (cancelled, reason) => {
        if (settled) return;
        settled = true;
        latestFrame = null;
        clearAudTimer();
        clearPumpTimer();
        try {
          adbHandle?.Kill();
        } catch {
          // Already exited.
        }
        try {
          ffHandle?.Kill();
        } catch {
          // Already exited.
        }
        if (pipeline === activePipeline) pipeline = null;
        // Wait for any JPEG upload in flight before letting the caller release
        // the surface when changing target or disposing.
        const pending = inFlight;
        if (pending === null) {
          resolve({ cancelled, error: reason });
        } else {
          void pending.then(
            () => resolve({ cancelled, error: reason }),
            () => resolve({ cancelled, error: reason }),
          );
        }
      };

      const activePipeline = {
        kill() {
          finish(true, "");
        },
      };
      pipeline = activePipeline;

      const ffArgs = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-flags",
        "low_delay",
        "-threads",
        "1",
        "-probesize",
        "32",
        "-analyzeduration",
        "0",
        "-f",
        "h264",
        "-i",
        "pipe:0",
        "-an",
        "-vf",
        // Do not use the fps filter here: it buffers the last picture waiting
        // for the next frame, so a screen that stops changing never paints.
        // Throttling and latest-frame coalescing happen in JS below.
        `scale=${outWidth}:${outHeight !== null ? outHeight : "-2"}:flags=fast_bilinear`,
        "-c:v",
        "mjpeg",
        "-threads",
        "1",
        "-q:v",
        String(jpegQuality),
        "-flush_packets",
        "1",
        "-f",
        "image2pipe",
        "pipe:1",
      ];
      const adbArgs = [
        "-s",
        target.serial,
        "exec-out",
        "screenrecord",
        "--output-format=h264",
        "--bit-rate",
        "4000000",
        ...(captureSize !== null
          ? ["--size", `${captureSize.width}x${captureSize.height}`]
          : []),
        "--time-limit",
        "0",
        "-",
      ];

      try {
        ffHandle = Process.Spawn({
          program: ffmpegPath,
          args: ffArgs,
          encoding: "bytes",
          keepStdin: true,
        });
      } catch (err) {
        finish(false, `Could not start ffmpeg: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (settled) return;
      if (ffHandle === null) {
        finish(false, "Process.Spawn did not return a handle for ffmpeg");
        return;
      }

      const parser = createMjpegParser((frame) => {
        if (settled) return;
        // Latest-frame queue: while a decode is in flight only the newest
        // frame is kept, so a slow decode can never build an unbounded backlog.
        latestFrame = frame;
        schedulePump();
      });

      ffHandle.OutputBytes.Connect((stream, bytes) => {
        if (settled) return;
        if (stream === "stdout") {
          parser.push(bytes);
        } else {
          ffSnippet = appendAscii(ffSnippet, bytes, 400);
        }
      });
      ffHandle.Exited.Connect((exit) => {
        ffExited = true;
        if (settled) return;
        const detail = exit.error || ffSnippet.trim();
        const reason =
          detail !== ""
            ? detail
            : exit.timedOut
              ? "ffmpeg timed out"
              : `ffmpeg exited (code ${exit.code ?? "?"})`;
        finish(false, reason);
      });

      try {
        adbHandle = Process.Spawn({
          program: target.adbPath,
          args: adbArgs,
          encoding: "bytes",
        });
      } catch (err) {
        finish(false, `Could not start adb: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (settled) return;
      if (adbHandle === null) {
        finish(false, "Process.Spawn did not return a handle for adb");
        return;
      }

      adbHandle.OutputBytes.Connect((stream, bytes) => {
        if (settled) return;
        if (stream !== "stdout") {
          adbSnippet = appendAscii(adbSnippet, bytes, 300);
          return;
        }
        if (ffExited || ffHandle === null) return;
        if (adbSnippet.length < 300) adbSnippet = appendAscii(adbSnippet, bytes, 300);
        let chunk = bytes;
        if (expectStart) {
          // We injected an AUD on silence. The next bytes must start a new
          // Annex-B NAL; otherwise the AUD landed inside a NAL and the stream
          // is corrupt until the next IDR, so restart screenrecord.
          postAudHead = concatBytes(postAudHead, chunk);
          const verdict = annexBStartVerdict(postAudHead);
          if (verdict === "check" && postAudHead.length < 8) return;
          if (verdict !== "yes") {
            finish(false, "The flush AUD landed inside a NAL; restarting screenrecord");
            return;
          }
          expectStart = false;
          chunk = postAudHead;
          postAudHead = new Uint8Array(0);
        }
        try {
          if (!ffHandle.WriteBytes(chunk)) {
            finish(false, "ffmpeg closed its input early");
            return;
          }
        } catch (err) {
          finish(false, `Could not write to ffmpeg: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        audPending = true;
        lastChunkAt = Date.now();
        scheduleAudCheck();
      });
      adbHandle.Exited.Connect((exit) => {
        if (settled) return;
        const snippet = adbSnippet.replace(/\s+/g, " ").trim();
        const reason =
          exit.error ||
          (snippet.length > 0
            ? snippet
            : exit.timedOut
              ? "screenrecord timed out"
              : `screenrecord exited (code ${exit.code ?? "?"})`);
        finish(false, reason);
      });
    });
  }

  /**
   * @param {number} gen
   * @param {StreamTarget} target
   */
  async function runLoop(gen, target) {
    if (
      Process === null ||
      Images === null ||
      typeof Process.Spawn !== "function" ||
      typeof ffmpegPath !== "string" ||
      ffmpegPath.length === 0
    ) {
      error = "Smooth stream unavailable: Process/Images or ffmpeg missing";
      changed();
      if (onFatal) onFatal(error);
      return;
    }
    let failedAttempts = 0;
    while (!disposed && gen === generation && current === target) {
      capturing = true;
      changed();
      const framesBefore = frames;
      const display = await queryDisplaySize(Process, target);
      if (disposed || gen !== generation || current !== target) return;
      const captureSize = display !== null ? captureSizeFor(display, outWidth) : null;
      const outHeight = display !== null ? outputHeightFor(display, outWidth) : null;
      const result = await runPipeline(gen, target, captureSize, outHeight);
      if (disposed || gen !== generation || current !== target) return;
      capturing = false;
      if (result.cancelled) return;
      const produced = frames > framesBefore;
      if (produced) {
        failedAttempts = 0;
        error = "";
      } else {
        failedAttempts += 1;
        error = (result.error || "screenrecord/ffmpeg no produjo frames").slice(0, 240);
      }
      changed();
      if (failedAttempts >= 2) {
        if (onFatal !== undefined) onFatal(error);
        return;
      }
      try {
        await task.wait(produced ? 0.15 : 0.35);
      } catch {
        return;
      }
    }
    if (!disposed && gen === generation) {
      capturing = false;
      changed();
    }
  }

  /**
   * @param {StreamTarget | null} next
   */
  function setTarget(next) {
    if (disposed) return;
    const normalized =
      next !== null && next.serial.length > 0 && next.adbPath.length > 0 ? next : null;
    if (normalized === null && current === null) return;
    if (
      normalized !== null &&
      current !== null &&
      normalized.serial === current.serial &&
      normalized.adbPath === current.adbPath
    ) {
      return;
    }
    generation += 1;
    const previousRun = activeRun;
    const previousImage = image;
    image = null;
    frameWidth = 0;
    frameHeight = 0;
    scheduleRelease(previousImage, previousRun);
    killPipeline();
    if (loopTask !== null) {
      try {
        task.cancel(loopTask);
      } catch {
        // The task may have finished on its own.
      }
      loopTask = null;
    }
    current = normalized;
    frames = 0;
    stamps = [];
    lastAcceptedAt = 0;
    error = "";
    capturing = false;
    if (normalized === null) {
      activeRun = Promise.resolve();
      changed();
      return;
    }
    if (Process === null || Images === null || typeof Process.Spawn !== "function") {
      activeRun = Promise.resolve();
      error = "The panel requires OpenCode Desktop with the Process and Images services";
      changed();
      if (onFatal !== undefined) onFatal(error);
      return;
    }
    const runGeneration = generation;
    const target = normalized;
    let resolveRun = () => {};
    activeRun = new Promise((resolve) => {
      resolveRun = resolve;
    });
    /** @type {TaskHandle | null} */
    let handle = null;
    handle = task.spawn(async () => {
      try {
        await runLoop(runGeneration, target);
      } catch (err) {
        if (!disposed && runGeneration === generation && current === target) {
          error = (err instanceof Error ? err.message : String(err)).slice(0, 240);
          capturing = false;
          if (onFatal !== undefined) onFatal(error);
          changed();
        }
      } finally {
        resolveRun();
        if (handle !== null && loopTask === handle) loopTask = null;
      }
    });
    loopTask = handle;
    changed();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    killPipeline();
    const previousRun = activeRun;
    const previousImage = image;
    image = null;
    frameWidth = 0;
    frameHeight = 0;
    scheduleRelease(previousImage, previousRun);
    if (loopTask !== null) {
      try {
        task.cancel(loopTask);
      } catch {
        // The task may have finished on its own.
      }
      loopTask = null;
    }
    current = null;
    capturing = false;
    frames = 0;
    stamps = [];
    error = "";
    activeRun = Promise.resolve();
  }

  return { setTarget, snapshot, dispose };
}

/**
 * Stream used when `streamMode: "mjpeg"` was requested but the host has no
 * ffmpeg or no Process service: show an explicit error instead of silently
 * using screencap.
 * @param {string} message
 * @param {() => void} onChange
 */
function createUnavailableStream(message, onChange) {
  /** @type {StreamTarget | null} */
  let target = null;
  let disposed = false;
  return {
    /** @param {StreamTarget | null} next */
    setTarget(next) {
      if (disposed) return;
      const normalized = next !== null && next.serial.length > 0 ? next : null;
      const changed =
        (target?.serial ?? "") !== (normalized?.serial ?? "") ||
        (target?.adbPath ?? "") !== (normalized?.adbPath ?? "");
      target = normalized;
      if (changed && typeof onChange === "function") onChange();
    },
    snapshot() {
      return {
        active: target !== null,
        serial: target?.serial ?? "",
        image: null,
        width: 0,
        height: 0,
        fps: 0,
        frames: 0,
        capturing: false,
        error: target !== null ? message : "",
        backend: "unavailable",
      };
    },
    dispose() {
      disposed = true;
      target = null;
    },
  };
}

/**
 * Chooses the live source for the panel: MJPEG through ffmpeg when available
 * and allowed, falling back to the screencap poller. `streamMode`:
 * "auto" (default, falls back), "mjpeg" (no fallback) or "screencap".
 * @param {any} env
 */
function createAndroidStream(env) {
  const mode =
    env.streamMode === "screencap" || env.streamMode === "mjpeg" ? env.streamMode : "auto";
  const canMjpeg =
    env.Process !== null &&
    env.Images !== null &&
    typeof env.Process?.Spawn === "function" &&
    typeof env.ffmpegPath === "string" &&
    env.ffmpegPath.length > 0;
  const useMjpeg = canMjpeg && mode !== "screencap";

  /** @type {StreamTarget | null} */
  let target = null;
  let disposed = false;
  let fellBack = false;
  /** @type {any} */
  let impl = null;

  const emptySnapshot = () => ({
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

  const handleFatal = () => {
    if (disposed || fellBack || !useMjpeg || mode !== "auto") return;
    fellBack = true;
    const previous = impl;
    impl = createScreencapStream(env);
    try {
      previous?.dispose();
    } catch {
      // Ignore.
    }
    if (target !== null) impl.setTarget(target);
  };

  if (mode === "mjpeg" && !canMjpeg) {
    impl = createUnavailableStream(
      'streamMode "mjpeg" requires ffmpeg and the Process service; fix the configuration or use "auto"/"screencap"',
      env.onChange,
    );
  } else if (useMjpeg) {
    impl = createScreenrecordStream({
      Process: env.Process,
      Images: env.Images,
      ffmpegPath: env.ffmpegPath,
      ...(env.streamWidth !== undefined ? { streamWidth: env.streamWidth } : {}),
      ...(env.streamFps !== undefined ? { streamFps: env.streamFps } : {}),
      ...(env.streamJpegQuality !== undefined
        ? { streamJpegQuality: env.streamJpegQuality }
        : {}),
      ...(env.timeoutMs !== undefined ? { timeoutMs: env.timeoutMs } : {}),
      onChange: env.onChange,
      onFatal: handleFatal,
    });
  } else {
    impl = createScreencapStream(env);
  }

  return {
    /** @param {StreamTarget | null} next */
    setTarget(next) {
      if (disposed) return;
      target = next;
      impl?.setTarget(next);
    },
    snapshot() {
      return impl?.snapshot() ?? emptySnapshot();
    },
    dispose() {
      disposed = true;
      if (impl !== null) {
        try {
          impl.dispose();
        } catch {
          // Ignore.
        }
        impl = null;
      }
    },
  };
}

module.exports = {
  createScreencapStream,
  createScreenrecordStream,
  createAndroidStream,
  pngSize,
  jpegSize,
  annexBStartVerdict,
  createMjpegParser,
  parseDisplaySize,
  captureSizeFor,
};
