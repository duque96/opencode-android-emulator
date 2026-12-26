import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTools } from "../src/discovery";
import { resolveOptions } from "../src/options";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(file: string, contents = "#!/bin/sh\nexit 0\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveOptions", () => {
  it("applies defaults for empty/unknown input", () => {
    expect(resolveOptions(undefined)).toEqual({
      headless: true,
      gpu: "host",
      bootTimeoutMs: 180_000,
      noSnapshotLoad: true,
      noBootAnim: true,
      noAudio: true,
      streamPollMs: 500,
      streamMode: "auto",
      streamWidth: 540,
      streamFps: 30,
      streamJpegQuality: 5,
      captureTimeoutMs: 10_000,
      adbTimeoutMs: 15_000,
    });
  });

  it("clamps numbers and keeps explicit values", () => {
    const options = resolveOptions({
      sdkPath: " /tmp/sdk ",
      defaultAvd: "Pixel_8",
      headless: false,
      gpu: "auto",
      bootTimeoutMs: 999_999_999,
      streamPollMs: 1,
      captureTimeoutMs: -5,
      adbTimeoutMs: "nope",
      unknown: true,
    });
    expect(options.sdkPath).toBe("/tmp/sdk");
    expect(options.defaultAvd).toBe("Pixel_8");
    expect(options.headless).toBe(false);
    expect(options.gpu).toBe("auto");
    expect(options.bootTimeoutMs).toBe(600_000);
    expect(options.streamPollMs).toBe(150);
    expect(options.streamMode).toBe("auto");
    expect(options.streamWidth).toBe(540);
    expect(options.streamFps).toBe(30);
    expect(options.streamJpegQuality).toBe(5);
    expect(options.captureTimeoutMs).toBe(1_000);
    expect(options.adbTimeoutMs).toBe(15_000);
    expect(options.noAudio).toBe(false);
  });

  it("resolves and clamps the MJPEG stream options", () => {
    const options = resolveOptions({
      ffmpegPath: " /opt/homebrew/bin/ffmpeg ",
      streamMode: "mjpeg",
      streamWidth: 541,
      streamFps: 99,
      streamJpegQuality: 1,
    });
    expect(options.ffmpegPath).toBe("/opt/homebrew/bin/ffmpeg");
    expect(options.streamMode).toBe("mjpeg");
    expect(options.streamWidth).toBe(540);
    expect(options.streamFps).toBe(30);
    expect(options.streamJpegQuality).toBe(2);
    expect(resolveOptions({ streamMode: "weird" }).streamMode).toBe("auto");
    expect(resolveOptions({ streamMode: "screencap" }).streamMode).toBe("screencap");
  });
});

describe("resolveTools", () => {
  it("finds adb, emulator and avdmanager in a custom SDK root", () => {
    const root = tempDir();
    const adb = path.join(root, "platform-tools", "adb");
    const emulator = path.join(root, "emulator", "emulator");
    const avdmanager = path.join(root, "cmdline-tools", "latest", "bin", "avdmanager");
    writeExecutable(adb);
    writeExecutable(emulator);
    writeExecutable(avdmanager);

    const tools = resolveTools({ sdkPath: root }, { PATH: "" }, process.platform, root);
    expect(tools.sdkPath).toBe(root);
    expect(tools.adb).toBe(adb);
    expect(tools.emulator).toBe(emulator);
    expect(tools.avdmanager).toBe(avdmanager);
  });

  it("uses explicit paths and env overrides before PATH", () => {
    const root = tempDir();
    const explicit = path.join(root, "my-adb");
    writeExecutable(explicit);
    const tools = resolveTools(
      { adbPath: explicit, sdkPath: path.join(root, "missing") },
      { PATH: "" },
      process.platform,
      root,
    );
    expect(tools.adb).toBe(explicit);
    expect(tools.emulator).toBeNull();
    expect(tools.sdkPath).toBeNull();
  });

  it("returns nulls when nothing exists", () => {
    const root = tempDir();
    const tools = resolveTools(
      { sdkPath: path.join(root, "nope") },
      { PATH: "" },
      process.platform,
      root,
    );
    expect(tools.adb).toBeNull();
    expect(tools.emulator).toBeNull();
    expect(tools.avdmanager).toBeNull();
    expect(tools.sdkPath).toBeNull();
  });
});
