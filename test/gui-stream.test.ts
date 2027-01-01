import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadStreamModule(): any {
  const code = fs.readFileSync(path.join(root, "gui/stream.js"), "utf8");
  const module = { exports: {} };
  new Function("module", "exports", "require", code)(module, module.exports, () => {
    throw new Error("stream.js has no runtime requires");
  });
  return module.exports;
}

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

const originalTask = (globalThis as any).task;
function installFastTask(): void {
  (globalThis as any).task = {
    defer: (fn: () => void) => fn(),
    spawn: (fn: () => unknown) => {
      const handle = { cancel() {} };
      void Promise.resolve().then(() => fn());
      return handle;
    },
    wait: () => new Promise<number>((resolve) => setTimeout(() => resolve(0.002), 2)),
    delay: (_seconds: number, fn: () => void) => {
      const timer = setTimeout(fn, 5);
      return {
        cancel() {
          clearTimeout(timer);
        },
      };
    },
    cancel: (handle: any) => {
      if (handle && typeof handle.cancel === "function") handle.cancel();
    },
  };
}

afterEach(() => {
  if (originalTask === undefined) delete (globalThis as any).task;
  else (globalThis as any).task = originalTask;
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeImages(options: { throwOnCreate?: boolean } = {}) {
  let next = 0;
  const surfaces: Array<{ width: number; height: number }> = [];
  const updates: Array<{ image: string; bytes: Uint8Array }> = [];
  const releases: string[] = [];
  const Images = {
    CreateSurface(width: number, height: number): string | null {
      if (options.throwOnCreate) throw new Error("GPU surface allocation failed");
      surfaces.push({ width, height });
      next += 1;
      return `img-${next}`;
    },
    async UpdateEncodedAsync(image: string, bytes: Uint8Array): Promise<boolean> {
      updates.push({ image, bytes });
      return true;
    },
    Release(image: string): void {
      releases.push(image);
    },
  };
  return { Images, surfaces, updates, releases };
}

describe("GUI stream controller (screencap)", () => {
  it("paints frames, changes surface on size change, releases old images and stops on clear", async () => {
    installFastTask();
    const { createScreencapStream } = loadStreamModule();
    const { Images, surfaces, updates, releases } = makeImages();
    const frames: Record<string, Uint8Array> = {
      one: png(1080, 2400),
      two: png(720, 1600),
    };
    const Process = {
      async RunAsync(spec: any): Promise<any> {
        expect(spec.program).toBe("/fake/adb");
        expect(spec.encoding).toBe("bytes");
        expect(spec.args).toEqual(["-s", spec.args![1], "exec-out", "screencap", "-p"]);
        const serial = spec.args![1];
        return { ok: true, stdoutBytes: serial === "emulator-5554" ? frames.one : frames.two };
      },
    };
    let changes = 0;
    const stream = createScreencapStream({
      Process: Process as any,
      Images: Images as any,
      pollMs: 20,
      timeoutMs: 1000,
      onChange: () => {
        changes += 1;
      },
    });

    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(35);
      let snap = stream.snapshot();
      expect(snap.active).toBe(true);
      expect(snap.error).toBe("");
      expect(snap.image).toBe("img-1");
      expect(snap.width).toBe(1080);
      expect(snap.height).toBe(2400);
      expect(snap.frames).toBeGreaterThanOrEqual(1);
      expect(surfaces).toEqual([{ width: 1080, height: 2400 }]);
      expect(updates[0].bytes.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      expect(changes).toBeGreaterThanOrEqual(1);

      // Switching target: new surface for the new device, old one released
      // only after the previous run loop had a chance to stop.
      stream.setTarget({ sessionID: "s1", serial: "emulator-5556", adbPath: "/fake/adb" });
      await wait(40);
      snap = stream.snapshot();
      expect(snap.image).toBe("img-2");
      expect(snap.width).toBe(720);
      expect(snap.height).toBe(1600);
      expect(surfaces).toEqual([
        { width: 1080, height: 2400 },
        { width: 720, height: 1600 },
      ]);
      expect(releases).toContain("img-1");

      // Same target again is a no-op.
      const updateCount = updates.length;
      stream.setTarget({ sessionID: "s1", serial: "emulator-5556", adbPath: "/fake/adb" });
      await wait(15);
      expect(surfaces).toHaveLength(2);
      expect(updates.length).toBeGreaterThanOrEqual(updateCount);

      stream.setTarget(null);
      await wait(30);
      snap = stream.snapshot();
      expect(snap.active).toBe(false);
      expect(snap.image).toBeNull();
      expect(releases).toContain("img-2");

      // Stop and restart.
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(30);
      expect(stream.snapshot().image).toBe("img-3");
      stream.dispose();
      await wait(20);
      snap = stream.snapshot();
      expect(snap.active).toBe(false);
      expect(snap.image).toBeNull();
      expect(releases).toContain("img-3");
    } finally {
      stream.dispose();
    }
  });

  it("reports capture errors and recovers on the next successful frame", async () => {
    installFastTask();
    const { createScreencapStream } = loadStreamModule();
    const { Images, updates } = makeImages();
    let calls = 0;
    const Process = {
      async RunAsync(): Promise<any> {
        calls += 1;
        if (calls === 1) {
          return { ok: false, error: "device offline", stderr: "device offline", stdoutBytes: undefined };
        }
        return { ok: true, stdoutBytes: png(1080, 2400) };
      },
    };
    const stream = createScreencapStream({
      Process: Process as any,
      Images: Images as any,
      pollMs: 20,
      timeoutMs: 1000,
      onChange: () => {},
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(40);
      const snap = stream.snapshot();
      expect(snap.error).toBe("");
      expect(snap.image).toBe("img-1");
      expect(updates.length).toBeGreaterThanOrEqual(1);
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      stream.dispose();
    }
  });

  it("survives an Images.CreateSurface exception and reports it", async () => {
    installFastTask();
    const { createScreencapStream } = loadStreamModule();
    const { Images } = makeImages({ throwOnCreate: true });
    const Process = {
      async RunAsync(): Promise<any> {
        return { ok: true, stdoutBytes: png(1080, 2400) };
      },
    };
    const stream = createScreencapStream({
      Process: Process as any,
      Images: Images as any,
      pollMs: 20,
      timeoutMs: 1000,
      onChange: () => {},
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(30);
      const snap = stream.snapshot();
      expect(snap.error).toContain("GPU surface allocation failed");
      expect(snap.image).toBeNull();
    } finally {
      stream.dispose();
    }
  });
});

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

function makeHandle() {
  const outputBytes = makeSignal();
  const output = makeSignal();
  const exited = makeSignal();
  const writes: Array<{ bytes: Uint8Array; close: boolean }> = [];
  let killed = false;
  let stdinClosed = false;
  const handle = {
    Id: 0,
    Running: () => !killed,
    Write: () => true,
    WriteBytes(bytes: Uint8Array, close?: boolean): boolean {
      if (stdinClosed) return false;
      writes.push({ bytes: new Uint8Array(bytes), close: close === true });
      if (close === true) stdinClosed = true;
      return true;
    },
    Kill(): void {
      if (killed) return;
      killed = true;
      exited.fire({ code: null, timedOut: false, killed: true });
    },
    WaitAsync: async () => ({ code: 0, timedOut: false, killed }),
    Output: output,
    OutputBytes: outputBytes,
    Exited: exited,
    writes,
    emitStdout(bytes: Uint8Array): void {
      outputBytes.fire("stdout", bytes);
    },
    emitStderr(bytes: Uint8Array): void {
      outputBytes.fire("stderr", bytes);
    },
    exit(code: number, error?: string): void {
      if (killed) return;
      killed = true;
      exited.fire({ code, error, timedOut: false, killed: false });
    },
    get killed(): boolean {
      return killed;
    },
  };
  return handle;
}

function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03,
    0x01, 0x22, 0x00,
    0x02, 0x11, 0x01,
    0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

describe("GUI stream controller (screenrecord -> ffmpeg MJPEG)", () => {
  it("pipes H.264 to ffmpeg, paints MJPEG frames, injects AUD on silence and releases on target change", async () => {
    installFastTask();
    const { createScreenrecordStream, jpegSize } = loadStreamModule();
    expect(jpegSize(jpeg(540, 1212))).toEqual({ width: 540, height: 1212 });
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0x00]))).toBeNull();

    const { Images, surfaces, updates, releases } = makeImages();
    /** @type {any[]} */
    const handles: any[] = [];
    /** @type {any[]} */
    const specs: any[] = [];
    const Process = {
      Spawn(spec: any) {
        specs.push(spec);
        const handle = makeHandle();
        handles.push(handle);
        return handle;
      },
      async RunAsync(): Promise<any> {
        return { ok: false, error: "not used" };
      },
    };
    const fatal: string[] = [];
    const stream = createScreenrecordStream({
      Process,
      Images,
      ffmpegPath: "/fake/ffmpeg",
      streamWidth: 541,
      streamFps: 30,
      streamJpegQuality: 5,
      onChange: () => {},
      onFatal: (reason: string) => fatal.push(reason),
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(15);
      expect(specs).toHaveLength(2);
      expect(specs[0].program).toBe("/fake/ffmpeg");
      expect(specs[0].keepStdin).toBe(true);
      expect(specs[0].args.join(" ")).not.toContain("fps=");
      expect(specs[0].args.join(" ")).toContain("scale=540:-2");
      expect(specs[0].args).toContain("image2pipe");
      expect(specs[1].program).toBe("/fake/adb");
      expect(specs[1].args).toContain("screenrecord");
      expect(specs[1].args).toContain("--time-limit");
      expect(specs[1].args).toContain("0");

      const ff = handles[0];
      const adb = handles[1];
      const h264Chunk = new Uint8Array([0, 0, 0, 1, 0x67, 1, 2, 3]);
      adb.emitStdout(h264Chunk);
      expect(ff.writes[0].bytes).toEqual(h264Chunk);

      // Silence injects an access-unit delimiter so ffmpeg flushes the last picture.
      // The fake task fires delays early; the watchdog still waits the real
      // 120 ms silence window before injecting the AUD.
      await wait(150);
      const aud = ff.writes.find(
        (entry: any) =>
          entry.bytes.length === 6 &&
          entry.bytes[0] === 0 &&
          entry.bytes[1] === 0 &&
          entry.bytes[2] === 0 &&
          entry.bytes[3] === 1 &&
          entry.bytes[4] === 0x09 &&
          entry.bytes[5] === 0xf0,
      );
      expect(aud).toBeDefined();

      const first = jpeg(540, 1212);
      const second = jpeg(540, 1212);
      // Emit the first JPEG split across arbitrary chunks to test the parser.
      ff.emitStdout(first.slice(0, 10));
      ff.emitStdout(first.slice(10, 17));
      ff.emitStdout(first.slice(17));
      await wait(45);
      // The second frame is emitted after the 30 fps throttle interval.
      ff.emitStdout(second);
      await wait(25);
      let snap = stream.snapshot();
      expect(snap.backend).toBe("screenrecord");
      expect(snap.error).toBe("");
      expect(snap.image).toBe("img-1");
      expect(snap.width).toBe(540);
      expect(snap.height).toBe(1212);
      expect(snap.frames).toBeGreaterThanOrEqual(2);
      expect(surfaces).toEqual([{ width: 540, height: 1212 }]);
      expect(updates.length).toBeGreaterThanOrEqual(2);
      expect([updates[0].bytes[0], updates[0].bytes[1]]).toEqual([0xff, 0xd8]);

      // Target change kills the old pipeline and releases its surface.
      stream.setTarget({ sessionID: "s1", serial: "emulator-5556", adbPath: "/fake/adb" });
      await wait(25);
      expect(adb.killed).toBe(true);
      expect(ff.killed).toBe(true);
      expect(releases).toContain("img-1");
      expect(handles.length).toBeGreaterThanOrEqual(4);
      const newFf = handles[2];
      const newAdb = handles[3];
      newAdb.emitStdout(new Uint8Array([0, 0, 0, 1, 0x67]));
      newFf.emitStdout(jpeg(540, 1212));
      await wait(25);
      snap = stream.snapshot();
      expect(snap.image).toBe("img-2");
      expect(fatal).toEqual([]);

      stream.dispose();
      await wait(15);
      expect(newAdb.killed).toBe(true);
      expect(newFf.killed).toBe(true);
      expect(stream.snapshot().active).toBe(false);
    } finally {
      stream.dispose();
    }
  });

  it("keeps the AUD watchdog quiet while chunks flow and injects one after silence", async () => {
    installFastTask();
    const { createScreenrecordStream } = loadStreamModule();
    const { Images } = makeImages();
    /** @type {any[]} */
    const handles: any[] = [];
    const Process = {
      Spawn(): any {
        const handle = makeHandle();
        handles.push(handle);
        return handle;
      },
      async RunAsync(): Promise<any> {
        return { ok: false };
      },
    };
    const stream = createScreenrecordStream({
      Process,
      Images,
      ffmpegPath: "/fake/ffmpeg",
      streamWidth: 540,
      streamFps: 60,
      streamJpegQuality: 5,
      onChange: () => {},
    });
    const isAud = (entry: any) =>
      entry.bytes.length === 6 &&
      entry.bytes[0] === 0 &&
      entry.bytes[1] === 0 &&
      entry.bytes[2] === 0 &&
      entry.bytes[3] === 1 &&
      entry.bytes[4] === 0x09 &&
      entry.bytes[5] === 0xf0;
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(15);
      const ff = handles[0];
      const adb = handles[1];
      const chunk = new Uint8Array([0, 0, 0, 1, 0x67, 1, 2, 3]);
      for (let index = 0; index < 7; index += 1) {
        adb.emitStdout(chunk);
        await wait(30);
      }
      expect(ff.writes.some(isAud)).toBe(false);
      await wait(150);
      const auds = ff.writes.filter(isAud);
      expect(auds).toHaveLength(1);
      // After the flush the next real chunk clears the expectStart gate and
      // re-arms the watchdog.
      adb.emitStdout(new Uint8Array([0, 0, 0, 1, 0x68, 9]));
      await wait(150);
      expect(ff.writes.filter(isAud)).toHaveLength(2);
    } finally {
      stream.dispose();
    }
  });

  it("falls back to screencap in auto mode when the pipeline cannot produce frames", async () => {
    installFastTask();
    const { createAndroidStream } = loadStreamModule();
    const { Images, surfaces, updates } = makeImages();
    let spawnCalls = 0;
    const Process = {
      Spawn(): any {
        spawnCalls += 1;
        const handle = makeHandle();
        queueMicrotask(() => handle.exit(1, "screenrecord: unsupported"));
        return handle;
      },
      async RunAsync(): Promise<any> {
        return { ok: true, stdoutBytes: png(1080, 2424) };
      },
    };
    const stream = createAndroidStream({
      Process,
      Images,
      ffmpegPath: "/fake/ffmpeg",
      streamMode: "auto",
      streamWidth: 540,
      streamFps: 15,
      streamJpegQuality: 5,
      pollMs: 20,
      timeoutMs: 1000,
      onChange: () => {},
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(90);
      const snap = stream.snapshot();
      expect(spawnCalls).toBe(4); // 2 MJPEG attempts x (ffmpeg + adb)
      expect(snap.backend).toBe("screencap");
      expect(snap.error).toBe("");
      expect(snap.image).not.toBeNull();
      expect(snap.width).toBe(1080);
      expect(snap.height).toBe(2424);
      expect(surfaces.some((surface: any) => surface.width === 1080 && surface.height === 2424)).toBe(true);
      expect(updates.length).toBeGreaterThanOrEqual(1);
    } finally {
      stream.dispose();
    }
  });

  it("parses MJPEG frames split at every byte boundary and across chunks", () => {
    const { createMjpegParser, jpegSize } = loadStreamModule();
    const first = jpeg(540, 1212);
    const second = jpeg(720, 1616);
    const stream = concatBytes(concatBytes(first, second), jpeg(480, 1080));
    for (let split = 1; split < first.length; split += 1) {
      const frames: Uint8Array[] = [];
      const parser = createMjpegParser((frame: Uint8Array) => frames.push(frame));
      // Split inside the first JPEG at every possible byte, plus an SOI/EOI
      // boundary where FF and D9 land in different chunks.
      parser.push(stream.subarray(0, split));
      parser.push(stream.subarray(split, first.length + 1));
      parser.push(stream.subarray(first.length + 1));
      expect(frames.length).toBe(3);
      expect(jpegSize(frames[0])).toEqual({ width: 540, height: 1212 });
      expect(jpegSize(frames[1])).toEqual({ width: 720, height: 1616 });
      expect(jpegSize(frames[2])).toEqual({ width: 480, height: 1080 });
    }
  });

  it("captures screenrecord at the output width and scales from the display aspect ratio", async () => {
    installFastTask();
    const { createScreenrecordStream, parseDisplaySize, captureSizeFor } = loadStreamModule();
    expect(parseDisplaySize("cur=1080x2424\n")).toEqual({ width: 1080, height: 2424 });
    expect(parseDisplaySize("cur=2424x1080\n")).toEqual({ width: 2424, height: 1080 });
    expect(parseDisplaySize("Physical size: 1080x2424\n")).toEqual({ width: 1080, height: 2424 });
    expect(parseDisplaySize("Physical size: 1080x2424\nOverride size: 720x1616\n")).toEqual({
      width: 720,
      height: 1616,
    });
    expect(parseDisplaySize("nonsense")).toBeNull();
    expect(captureSizeFor({ width: 1080, height: 2424 }, 540)).toEqual({ width: 544, height: 1216 });
    expect(captureSizeFor({ width: 2424, height: 1080 }, 540)).toEqual({ width: 544, height: 240 });
    expect(captureSizeFor({ width: 1080, height: 2424 }, 720)).toEqual({ width: 720, height: 1616 });
    expect(captureSizeFor({ width: 1080, height: 2424 }, 1080)).toEqual({ width: 1072, height: 2400 });
    expect(captureSizeFor({ width: 480, height: 800 }, 720)).toEqual({ width: 480, height: 800 });

    const { Images } = makeImages();
    /** @type {any[]} */
    const spawns: any[] = [];
    const Process = {
      Spawn(spec: any) {
        const handle = makeHandle();
        spawns.push(spec);
        return handle;
      },
      async RunAsync(spec: any): Promise<any> {
        expect(spec.program).toBe("/fake/adb");
        expect(spec.args).toEqual(["-s", "emulator-5554", "shell", "dumpsys", "window", "displays"]);
        return { ok: true, stdout: "  init=1080x2424 cur=1080x2424\n" };
      },
    };
    const stream = createScreenrecordStream({
      Process,
      Images,
      ffmpegPath: "/fake/ffmpeg",
      streamWidth: 540,
      streamFps: 60,
      streamJpegQuality: 5,
      onChange: () => {},
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(15);
      const adbSpec = spawns.find((spec) => spec.program === "/fake/adb");
      expect(adbSpec.args).toContain("--size");
      expect(adbSpec.args[adbSpec.args.indexOf("--size") + 1]).toBe("544x1216");
      const ffSpec = spawns.find((spec) => spec.program === "/fake/ffmpeg");
      expect(ffSpec.args.join(" ")).toContain("scale=540:1212:flags=fast_bilinear");
    } finally {
      stream.dispose();
    }
  });

  it("classifies the bytes after an injected AUD to detect a split NAL unit", () => {
    const { annexBStartVerdict } = loadStreamModule();
    expect(annexBStartVerdict(new Uint8Array([0x65, 0x88]))).toBe("no");
    expect(annexBStartVerdict(new Uint8Array([0x00, 0x00, 0x01, 0x65]))).toBe("yes");
    expect(annexBStartVerdict(new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67]))).toBe("yes");
    expect(annexBStartVerdict(new Uint8Array([0x00, 0x00]))).toBe("check");
    expect(annexBStartVerdict(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]))).toBe("no");
  });

  it("shows an explicit error instead of screencap when mjpeg mode has no ffmpeg", () => {
    installFastTask();
    const { createAndroidStream } = loadStreamModule();
    const { Images, surfaces } = makeImages();
    let changes = 0;
    const Process = {
      async RunAsync(): Promise<any> {
        return { ok: true, stdoutBytes: png(1080, 2424) };
      },
    };
    const stream = createAndroidStream({
      Process,
      Images,
      ffmpegPath: "",
      streamMode: "mjpeg",
      pollMs: 20,
      timeoutMs: 1000,
      onChange: () => {
        changes += 1;
      },
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      const snap = stream.snapshot();
      expect(snap.backend).toBe("unavailable");
      expect(snap.error).toContain('streamMode "mjpeg"');
      expect(snap.image).toBeNull();
      expect(surfaces).toEqual([]);
      expect(changes).toBeGreaterThanOrEqual(1);
      stream.setTarget(null);
      expect(stream.snapshot().active).toBe(false);
      expect(stream.snapshot().error).toBe("");
    } finally {
      stream.dispose();
    }
  });

  it("coalesces bursty frames so only the newest pending frame is decoded", async () => {
    installFastTask();
    const { createScreenrecordStream, jpegSize } = loadStreamModule();
    const { Images, updates } = makeImages();
    const processed: Array<{ width: number; height: number }> = [];
    let releaseFirst: (() => void) | null = null;
    Images.UpdateEncodedAsync = async (_image: string, bytes: Uint8Array) => {
      const size = jpegSize(bytes);
      processed.push(size);
      if (processed.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      updates.push({ image: _image, bytes });
      return true;
    };
    const handles: any[] = [];
    const Process = {
      Spawn(): any {
        const handle = makeHandle();
        handles.push(handle);
        return handle;
      },
      async RunAsync(): Promise<any> {
        return { ok: false, error: "unused" };
      },
    };
    const stream = createScreenrecordStream({
      Process,
      Images,
      ffmpegPath: "/fake/ffmpeg",
      streamWidth: 540,
      streamFps: 30,
      streamJpegQuality: 5,
      onChange: () => {},
    });
    try {
      stream.setTarget({ sessionID: "s1", serial: "emulator-5554", adbPath: "/fake/adb" });
      await wait(15);
      const ff = handles[0];
      const adb = handles[1];
      adb.emitStdout(new Uint8Array([0, 0, 0, 1, 0x67]));
      const burst = concatBytes(
        concatBytes(concatBytes(jpeg(540, 1200), jpeg(540, 1210)), jpeg(540, 1220)),
        concatBytes(jpeg(540, 1230), jpeg(540, 1240)),
      );
      ff.emitStdout(burst);
      await wait(10);
      expect(processed.length).toBe(1);
      expect(processed[0]).toEqual({ width: 540, height: 1200 });
      expect(releaseFirst).not.toBeNull();
      releaseFirst!();
      await wait(80);
      expect(processed.length).toBe(2);
      expect(processed[1]).toEqual({ width: 540, height: 1240 });
      expect(stream.snapshot().height).toBe(1240);
    } finally {
      stream.dispose();
    }
  });
});
