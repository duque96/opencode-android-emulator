import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);

const live = process.env.ANDROID_EMULATOR_LIVE_STREAM === "1";

function loadStreamModule(): any {
  const code = fs.readFileSync(path.join(root, "gui/stream.js"), "utf8");
  const module = { exports: {} };
  new Function("module", "exports", "require", code)(module, module.exports, () => {
    throw new Error("stream.js has no runtime requires");
  });
  return module.exports;
}

function makeSignal() {
  const callbacks: Array<(...args: any[]) => void> = [];
  return {
    Connect(callback: (...args: any[]) => void) {
      callbacks.push(callback);
      return { Connected: true, Disconnect() {} };
    },
    Once(callback: (...args: any[]) => void) {
      callbacks.push(callback);
      return { Connected: true, Disconnect() {} };
    },
    Wait: () => new Promise<never>(() => {}),
    fire(...args: any[]) {
      for (const callback of callbacks.slice()) callback(...args);
    },
  };
}

/** Minimal ProcessService for Node: real child processes with typed Signals. */
function createNodeProcessService() {
  const handles: any[] = [];
  return {
    handles,
    Spawn(spec: { program: string; args?: string[]; encoding?: string; keepStdin?: boolean }) {
      const outputBytes = makeSignal();
      const output = makeSignal();
      const exited = makeSignal();
      let killed = false;
      let finished = false;
      const child = spawn(spec.program, spec.args ?? [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      const settle = (info: any) => {
        if (finished) return;
        finished = true;
        exited.fire(info);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        outputBytes.fire("stdout", new Uint8Array(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        outputBytes.fire("stderr", new Uint8Array(chunk));
      });
      child.on("error", (err) => {
        settle({ error: err.message, timedOut: false, killed });
      });
      child.on("exit", (code: number | null) => {
        settle({ code: code ?? undefined, timedOut: false, killed });
      });
      const handle = {
        Id: handles.length,
        program: spec.program,
        Running: () => !finished,
        Write: () => true,
        WriteBytes(bytes: Uint8Array, close?: boolean): boolean {
          if (!child.stdin || child.stdin.destroyed || finished) return false;
          try {
            child.stdin.write(bytes);
            if (close === true) child.stdin.end();
            return true;
          } catch {
            return false;
          }
        },
        Kill(): void {
          if (finished) return;
          killed = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        },
        WaitAsync: () => new Promise(() => {}),
        Output: output,
        OutputBytes: outputBytes,
        Exited: exited,
      };
      handles.push(handle);
      return handle;
    },
    async RunAsync(spec: { program: string; args?: string[]; timeout?: number }) {
      try {
        const result = await execFileAsync(spec.program, spec.args ?? [], {
          timeout: (spec.timeout ?? 15) * 1000,
        });
        return { ok: true, code: 0, stdout: result.stdout, stderr: result.stderr, timedOut: false };
      } catch (err) {
        const failure = err as { code?: number; stdout?: string; stderr?: string; message?: string; killed?: boolean };
        return {
          ok: false,
          code: typeof failure.code === "number" ? failure.code : undefined,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? "",
          error: failure.message,
          timedOut: failure.killed === true,
        };
      }
    },
  };
}

function adbPath(): string {
  const candidates = [
    process.env.ADB_PATH,
    process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, "platform-tools", "adb") : null,
    path.join(os.homedir(), "Library/Android/sdk/platform-tools/adb"),
    "/opt/homebrew/bin/adb",
  ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next.
    }
  }
  throw new Error("adb not found for live stream test");
}

function ffmpegPath(): string {
  const candidates = [process.env.FFMPEG_PATH, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next.
    }
  }
  throw new Error("ffmpeg not found for live stream test");
}

const originalTask = (globalThis as any).task;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!live)("live MJPEG stream (screenrecord + ffmpeg)", () => {
  let serial = "";

  beforeAll(async () => {
    (globalThis as any).task = {
      defer: (fn: () => void) => fn(),
      spawn: (fn: () => unknown) => {
        const handle = { cancelled: false, cancel() { this.cancelled = true; } };
        void Promise.resolve().then(() => fn());
        return handle;
      },
      wait: (seconds: number) => new Promise<number>((resolve) => setTimeout(() => resolve(seconds), Math.max(1, seconds * 1000))),
      delay: (seconds: number, fn: () => void) => {
        const timer = setTimeout(fn, Math.max(0, seconds * 1000));
        return { cancel: () => clearTimeout(timer) };
      },
      cancel: (handle: any) => {
        if (handle && typeof handle.cancel === "function") handle.cancel();
      },
    };
    const { stdout } = await execFileAsync(adbPath(), ["devices", "-l"]);
    const line = stdout
      .split(/\r?\n/)
      .find((entry) => /^emulator-\d+\s+device\b/.test(entry.trim()));
    if (!line) throw new Error("no running emulator found for live stream test");
    serial = line.trim().split(/\s+/)[0];
  });

  afterAll(() => {
    if (originalTask === undefined) delete (globalThis as any).task;
    else (globalThis as any).task = originalTask;
  });

  it("streams real screen changes through ffmpeg as MJPEG frames", async () => {
    const width = Number(process.env.ANDROID_EMULATOR_LIVE_STREAM_WIDTH ?? "540");
    const height = width === 720 ? 1616 : 1212;
    const { createAndroidStream, jpegSize } = loadStreamModule();
    const Process = createNodeProcessService();
    const framesAt: number[] = [];
    const frameSizes: Array<{ width: number; height: number }> = [];
    const released: string[] = [];
    let nextImage = 0;
    const Images = {
      CreateSurface(width: number, height: number) {
        nextImage += 1;
        return `live-img-${nextImage}`;
      },
      async UpdateEncodedAsync(_image: string, bytes: Uint8Array) {
        const size = jpegSize(bytes);
        if (!size) return false;
        framesAt.push(Date.now());
        frameSizes.push(size);
        return true;
      },
      Release(image: string) {
        released.push(image);
      },
    };
    const stream = createAndroidStream({
      Process,
      Images,
      ffmpegPath: ffmpegPath(),
      streamMode: "mjpeg",
      streamWidth: width,
      streamFps: 60,
      streamJpegQuality: 5,
      pollMs: 500,
      timeoutMs: 10_000,
      onChange: () => {},
    });

    try {
      stream.setTarget({ sessionID: "live", serial, adbPath: adbPath() });
      // Initial static frame should arrive thanks to the AUD silence flush.
      await delay(1200);
      const initial = stream.snapshot();
      expect(initial.backend).toBe("screenrecord");
      expect(initial.error, "initial MJPEG stream error").toBe("");
      expect(initial.image).not.toBeNull();
      expect(initial.width).toBe(width);

      const beforeMotion = framesAt.length;
      // Real gestures to make SurfaceFlinger produce frames.
      await execFileAsync(adbPath(), ["-s", serial, "shell", "input", "swipe", "540", "1800", "540", "600", "400"]);
      await delay(500);
      await execFileAsync(adbPath(), ["-s", serial, "shell", "input", "swipe", "540", "600", "540", "1800", "400"]);
      await delay(1200);

      const snap = stream.snapshot();
      const motionFrames = framesAt.length - beforeMotion;
      console.log(
        `live stream: backend=${snap.backend} ${snap.width}x${snap.height} fps=${snap.fps} totalFrames=${snap.frames} motionFrames=${motionFrames}`,
      );
      expect(snap.error).toBe("");
      expect(snap.backend).toBe("screenrecord");
      expect(snap.image).not.toBeNull();
      expect(snap.width).toBe(width);
      expect(snap.height).toBe(height);
      expect(frameSizes.length).toBeGreaterThanOrEqual(3);
      expect(motionFrames).toBeGreaterThanOrEqual(4);
      expect(released).toEqual([]);

      stream.setTarget(null);
      await delay(400);
      expect(stream.snapshot().active).toBe(false);
      expect(stream.snapshot().image).toBeNull();
      expect(released.length).toBeGreaterThanOrEqual(1);
      // Both spawned processes from the pipeline were killed.
      expect(Process.handles.length).toBe(2);
      expect(Process.handles.every((handle) => handle.Running() === false)).toBe(true);
    } finally {
      stream.dispose();
      for (const handle of Process.handles) {
        try {
          handle.Kill();
        } catch {
          // Ignore.
        }
      }
      // Return the emulator to a neutral screen.
      await execFileAsync(adbPath(), ["-s", serial, "shell", "input", "keyevent", "3"]).catch(() => undefined);
    }
  }, 60_000);
});
