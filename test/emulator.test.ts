import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  emulatorLogPath,
  parseAvdList,
  startAvdProcess,
  waitForEmulatorGone,
  waitForNewEmulator,
} from "../src/emulator";
import type { AdbClient, AdbDeviceLine } from "../src/adb";
import { AndroidError } from "../src/errors";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("emulator helpers", () => {
  it("parses AVD names and ignores emulator chatter", () => {
    expect(
      parseAvdList("Pixel_8\nAPI_35\nINFO | something\nWARNING | x\nPixel_8\nbad name\n"),
    ).toEqual(["Pixel_8", "API_35"]);
  });

  it("builds a sanitized log path per AVD", () => {
    const log = emulatorLogPath("Pixel_8/test");
    expect(log).toContain("opencode-android-emulator-Pixel_8_test.log");
  });

  it("waits for a new emulator and its boot_completed prop", async () => {
    let polls = 0;
    const adb = {
      async onlineDevices(): Promise<AdbDeviceLine[]> {
        polls += 1;
        return [{ serial: "emulator-5554", state: "device", attributes: {} }];
      },
      async getProp(_serial: string, prop: string): Promise<string> {
        if (prop !== "sys.boot_completed") return "";
        return polls >= 2 ? "1\n" : "0";
      },
    } as unknown as AdbClient;
    const serial = await waitForNewEmulator(adb, new Set(), {
      timeoutMs: 2_000,
      pollMs: 5,
      settleMs: 0,
    });
    expect(serial).toBe("emulator-5554");
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  it("throws BOOT_TIMEOUT with details when no emulator appears", async () => {
    const adb = {
      async onlineDevices(): Promise<AdbDeviceLine[]> {
        return [];
      },
      async getProp(): Promise<string> {
        return "";
      },
    } as unknown as AdbClient;
    try {
      await waitForNewEmulator(adb, new Set(), {
        timeoutMs: 30,
        pollMs: 5,
        avdName: "Pixel_8",
        logPath: "/tmp/emulator.log",
      });
      throw new Error("should have timed out");
    } catch (err) {
      expect(err).toBeInstanceOf(AndroidError);
      expect((err as AndroidError).code).toBe("BOOT_TIMEOUT");
      expect((err as AndroidError).details).toMatchObject({
        avdName: "Pixel_8",
        logPath: "/tmp/emulator.log",
      });
    }
  });

  it("honours an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const adb = {} as AdbClient;
    await expect(
      waitForNewEmulator(adb, new Set(), {
        timeoutMs: 1_000,
        pollMs: 5,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("fails fast with EMULATOR_EXIT when the spawned emulator exits before boot", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-exit-"));
    tempDirs.push(dir);
    const script = path.join(dir, "fake-emulator.sh");
    fs.writeFileSync(script, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    fs.chmodSync(script, 0o755);
    const started = startAvdProcess({
      emulatorPath: script,
      avdName: "Pixel_8",
      headless: true,
    });
    const adb = {
      async onlineDevices(): Promise<AdbDeviceLine[]> {
        return [];
      },
      async getProp(): Promise<string> {
        return "";
      },
    } as unknown as AdbClient;
    const before = Date.now();
    try {
      await waitForNewEmulator(adb, new Set(), {
        timeoutMs: 5_000,
        pollMs: 20,
        started,
        logPath: started.logPath,
      });
      throw new Error("should have failed with EMULATOR_EXIT");
    } catch (err) {
      expect(err).toBeInstanceOf(AndroidError);
      expect((err as AndroidError).code).toBe("EMULATOR_EXIT");
      expect((err as AndroidError).message).toContain("exited before booting");
      expect((err as AndroidError).details).toMatchObject({ logPath: started.logPath });
    }
    expect(Date.now() - before).toBeLessThan(1500);
  });

  it("waits until an emulator drops out of adb, including a lingering offline entry", async () => {
    let count = 0;
    const adb = {
      async devices(): Promise<AdbDeviceLine[]> {
        count += 1;
        if (count === 1) return [{ serial: "emulator-5554", state: "device", attributes: {} }];
        if (count === 2) return [{ serial: "emulator-5554", state: "offline", attributes: {} }];
        return [];
      },
    } as unknown as AdbClient;
    await waitForEmulatorGone(adb, "emulator-5554", { timeoutMs: 1_000, pollMs: 5 });
    expect(count).toBeGreaterThanOrEqual(3);
  });
});
