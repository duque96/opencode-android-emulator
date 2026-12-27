import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AdbClient, AdbDeviceLine, DisplayInfo } from "../src/adb";
import { AndroidError } from "../src/errors";
import { resolveOptions } from "../src/options";
import { DeviceService } from "../src/service";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-fake-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PNG_HEADER = (() => {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(1080, 16);
  bytes.writeUInt32BE(2400, 20);
  return bytes;
})();

function display(width = 1080, height = 2400): DisplayInfo {
  return {
    width,
    height,
    physicalWidth: width,
    physicalHeight: height,
    rotation: 0,
  };
}

class FakeAdb {
  devicesList: AdbDeviceLine[] = [];
  displays: Record<string, DisplayInfo> = {
    "emulator-5554": display(),
    "emulator-5556": display(720, 1600),
  };
  inputCalls: Array<{ method: string; serial: string; args: unknown[] }> = [];
  emulatorKillCalls: string[] = [];
  screenshotGate: Promise<void> | null = null;
  uiXml = "";
  foregroundValue: string | undefined = undefined;

  async devices(): Promise<AdbDeviceLine[]> {
    return this.devicesList.map((entry) => ({ ...entry }));
  }
  async onlineDevices(): Promise<AdbDeviceLine[]> {
    return this.devicesList.filter((entry) => entry.state === "device").map((entry) => ({ ...entry }));
  }
  async displayInfo(serial: string): Promise<DisplayInfo> {
    const info = this.displays[serial];
    if (!info) throw new AndroidError("DEVICE_NOT_FOUND", `unknown ${serial}`);
    return { ...info };
  }
  async getProp(_serial: string, prop: string): Promise<string> {
    if (prop === "ro.product.model") return "Fake Phone";
    if (prop === "ro.build.version.release") return "17";
    return "";
  }
  async avdNameOf(serial: string): Promise<string | undefined> {
    if (serial === "emulator-5554") return "Pixel_8";
    if (serial === "emulator-5556") return "Pixel_8_b";
    return undefined;
  }
  async inputTap(serial: string, x: number, y: number): Promise<void> {
    this.inputCalls.push({ method: "inputTap", serial, args: [x, y] });
  }
  async inputSwipe(serial: string, ...args: unknown[]): Promise<void> {
    this.inputCalls.push({ method: "inputSwipe", serial, args });
  }
  async inputKeyevent(serial: string, keyCode: number): Promise<void> {
    this.inputCalls.push({ method: "inputKeyevent", serial, args: [keyCode] });
  }
  async inputText(serial: string, text: string): Promise<void> {
    this.inputCalls.push({ method: "inputText", serial, args: [text] });
  }
  async inputMotionEvent(serial: string, phase: string, x: number, y: number): Promise<void> {
    this.inputCalls.push({ method: "inputMotionEvent", serial, args: [phase, x, y] });
  }
  async inputLongPress(serial: string, x: number, y: number, durationMs: number): Promise<void> {
    this.inputCalls.push({ method: "inputLongPress", serial, args: [x, y, durationMs] });
  }
  async inputDoubleTap(serial: string, x: number, y: number): Promise<void> {
    this.inputCalls.push({ method: "inputDoubleTap", serial, args: [x, y] });
  }
  async dumpUiXml(): Promise<string> {
    return this.uiXml;
  }
  async foreground(): Promise<string | undefined> {
    return this.foregroundValue;
  }
  async screenshotPng(): Promise<Buffer> {
    if (this.screenshotGate !== null) await this.screenshotGate;
    return PNG_HEADER;
  }
  async emulatorKill(serial: string): Promise<void> {
    this.emulatorKillCalls.push(serial);
  }
}

const online = (serial: string): AdbDeviceLine => ({ serial, state: "device", attributes: {} });

function newService(
  adb: FakeAdb,
  overrides: { emulator?: string; bootTimeoutMs?: number; defaultAvd?: string } = {},
): DeviceService {
  return new DeviceService({
    options: resolveOptions({
      ...(overrides.bootTimeoutMs !== undefined ? { bootTimeoutMs: overrides.bootTimeoutMs } : {}),
      ...(overrides.defaultAvd !== undefined ? { defaultAvd: overrides.defaultAvd } : {}),
    }),
    workspaceDir: tempDir(),
    tools: {
      sdkPath: null,
      adb: "/fake/adb",
      emulator: overrides.emulator ?? null,
      avdmanager: null,
      ffmpeg: null,
    },
    adbClient: adb as unknown as AdbClient,
  });
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("timeout waiting for condition");
}

describe("DeviceService lease and queue invariants", () => {
  it("enforces one lease per device across sessions", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554")];
    const service = newService(adb);
    try {
      const first = await service.attach("s1", { serial: "emulator-5554" });
      expect(first.device?.serial).toBe("emulator-5554");
      await expect(service.attach("s2", { serial: "emulator-5554" })).rejects.toMatchObject({
        code: "DEVICE_BUSY",
      });
      expect(service.getState("s2").device).toBeNull();

      const listedForS2 = await service.listDevices("s2");
      expect(listedForS2.devices.find((d) => d.serial === "emulator-5554")?.busy).toBe(true);
      const listedForS1 = await service.listDevices("s1");
      expect(listedForS1.devices.find((d) => d.serial === "emulator-5554")?.attached).toBe(true);

      service.detach("s1");
      const second = await service.attach("s2", { serial: "emulator-5554" });
      expect(second.device?.serial).toBe("emulator-5554");
    } finally {
      service.dispose();
    }
  });

  it("does not run a queued operation on a device the session switched to", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554"), online("emulator-5556")];
    const service = newService(adb);
    try {
      await service.attach("s1", { serial: "emulator-5554" });

      let releaseScreenshot!: () => void;
      adb.screenshotGate = new Promise<void>((resolve) => {
        releaseScreenshot = resolve;
      });
      const shotPromise = service.screenshot("s1");
      await delay(10);
      // Queued behind the in-flight screenshot, still bound to emulator-5554.
      const tapPromise = service.tap("s1", { x: 10, y: 20 });
      await delay(5);

      // Re-attach the session to the other device while the tap waits.
      const attached = await service.attach("s1", { serial: "emulator-5556" });
      expect(attached.device?.serial).toBe("emulator-5556");

      releaseScreenshot();
      const shot = await shotPromise;
      expect(shot.serial).toBe("emulator-5554");
      await expect(tapPromise).rejects.toMatchObject({ code: "DEVICE_CHANGED" });
      expect(adb.inputCalls).toEqual([]);
    } finally {
      service.dispose();
    }
  });

  it("validates malformed action payloads without touching the device", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554")];
    const service = newService(adb);
    try {
      await service.attach("s1", { serial: "emulator-5554" });
      const bad: unknown[] = [
        { kind: "text" },
        { kind: "key" },
        { kind: "key", key: "not-a-key" },
        { kind: "tap" },
        { kind: "swipe", direction: "diagonal" },
        { kind: "swipe" },
        { kind: "touch", phase: "down" },
        { kind: "touch", phase: "bogus", nx: 0.5, ny: 0.5 },
      ];
      for (const action of bad) {
        await expect(
          service.performAction("s1", action as Parameters<DeviceService["performAction"]>[1]),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      expect(adb.inputCalls).toEqual([]);

      const touched = await service.performAction("s1", {
        kind: "touch",
        phase: "down",
        nx: 0.5,
        ny: 0.25,
      });
      expect(touched).toMatchObject({ kind: "touch", phase: "down", x: 540, y: 600 });
      expect(adb.inputCalls).toEqual([
        { method: "inputMotionEvent", serial: "emulator-5554", args: ["down", 540, 600] },
      ]);
      adb.inputCalls.length = 0;

      const tapped = await service.tap("s1", { x: 10, y: 20 });
      expect(tapped).toMatchObject({ kind: "tap", x: 10, y: 20, via: "coords" });
      expect(adb.inputCalls).toEqual([{ method: "inputTap", serial: "emulator-5554", args: [10, 20] }]);
      adb.inputCalls.length = 0;

      const pressed = await service.longPress("s1", { x: 10, y: 20 });
      expect(pressed).toMatchObject({ kind: "longPress", x: 10, y: 20, durationMs: 700 });
      const pressedShort = await service.longPress("s1", { nx: 0.5, ny: 0.5, durationMs: 50 });
      expect(pressedShort).toMatchObject({ kind: "longPress", x: 540, y: 1200, durationMs: 300 });
      const doubled = await service.doubleTap("s1", { nx: 0.5, ny: 0.5 });
      expect(doubled).toMatchObject({ kind: "doubleTap", x: 540, y: 1200, via: "normalized" });
      expect(adb.inputCalls).toEqual([
        { method: "inputLongPress", serial: "emulator-5554", args: [10, 20, 700] },
        { method: "inputLongPress", serial: "emulator-5554", args: [540, 1200, 300] },
        { method: "inputDoubleTap", serial: "emulator-5554", args: [540, 1200] },
      ]);
      adb.inputCalls.length = 0;
    } finally {
      service.dispose();
    }
  });

  it("waits for nodes/foreground, caches the matched snapshot and times out", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554")];
    adb.uiXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Ready" resource-id="com.example.app:id/ready" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,200][300,400]" />
  </node>
</hierarchy>`;
    const service = newService(adb);
    try {
      await service.attach("s1", { serial: "emulator-5554" });
      await expect(service.waitFor("s1", {})).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(service.waitFor("s1", { text: "Ready", id: "ready" })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      await expect(service.waitFor("s1", { text: "   " })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });

      const found = await service.waitFor("s1", { text: "ready", timeoutMs: 1000 });
      expect(found).toMatchObject({
        kind: "wait",
        serial: "emulator-5554",
        polls: 1,
        condition: { text: "ready" },
        matched: { ref: 1, x: 200, y: 300, text: "Ready", resourceId: "com.example.app:id/ready" },
      });
      // wait caches its snapshot so the returned ref can be tapped directly.
      await service.tap("s1", { ref: found.matched!.ref });
      expect(adb.inputCalls).toEqual([
        { method: "inputTap", serial: "emulator-5554", args: [200, 300] },
      ]);

      adb.foregroundValue = "com.example.app/.MainActivity";
      const fg = await service.waitFor("s1", { foreground: "com.example.app", timeoutMs: 1000 });
      expect(fg).toMatchObject({ foreground: "com.example.app/.MainActivity" });

      adb.uiXml = "";
      await expect(
        service.waitFor("s1", { text: "never", timeoutMs: 150 }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      adb.foregroundValue = "com.android.launcher/.Launcher";
      await expect(
        service.waitFor("s1", { foreground: "com.example.app", timeoutMs: 100 }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
    } finally {
      service.dispose();
    }
  });

  it("requires allowBoot permission before booting and reports missing emulator first", async () => {
    const adb = new FakeAdb();
    const guarded = newService(adb, { defaultAvd: "Pixel_8", emulator: "/fake/emulator" });
    try {
      expect(await guarded.attachNeedsBoot({ avdName: "Pixel_8" })).toBe(true);
      expect(await guarded.attachNeedsBoot({ serial: "emulator-5554" })).toBe(false);
      await expect(guarded.attach("s1", { avdName: "Pixel_8" })).rejects.toMatchObject({
        code: "BOOT_NOT_APPROVED",
      });
      await expect(guarded.attach("s1", {})).rejects.toMatchObject({
        code: "BOOT_NOT_APPROVED",
      });
      expect(guarded.getState("s1").device).toBeNull();
    } finally {
      guarded.dispose();
    }

    const noEmulator = newService(adb, { defaultAvd: "Pixel_8" });
    try {
      expect(await noEmulator.attachNeedsBoot({ avdName: "Pixel_8" })).toBe(false);
      await expect(noEmulator.attach("s1", {})).rejects.toMatchObject({ code: "TOOLS_MISSING" });
      await expect(noEmulator.attach("s1", { avdName: "Pixel_8" })).rejects.toMatchObject({
        code: "TOOLS_MISSING",
      });
    } finally {
      noEmulator.dispose();
    }
  });

  it("cancels an in-flight AVD boot on detach, kills the emulator and leaves no ghost lease", async () => {
    const dir = tempDir();
    const pidFile = path.join(dir, "emulator.pid");
    const emulatorScript = path.join(dir, "fake-emulator.sh");
    fs.writeFileSync(
      emulatorScript,
      `#!/bin/sh\nif [ "$1" = "-list-avds" ]; then echo Pixel_8; exit 0; fi\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(emulatorScript, 0o755);

    const adb = new FakeAdb();
    // attach: resolveAvdSerial (#1), bootAvd.resolveAvdSerial (#2), then the
    // emulator appears in waitForNewEmulator (#3) but never finishes booting.
    let onlineCalls = 0;
    adb.onlineDevices = async () => {
      onlineCalls += 1;
      return onlineCalls >= 3 ? [online("emulator-5554")] : [];
    };
    let bootProps = 0;
    adb.getProp = async (_serial: string, prop: string) => {
      if (prop === "sys.boot_completed") {
        bootProps += 1;
        return "0";
      }
      return "";
    };

    const service = newService(adb, { emulator: emulatorScript, bootTimeoutMs: 60_000 });
    let pid: number | undefined;
    try {
      const attachPromise = service.attach("boot-session", { avdName: "Pixel_8" }, { allowBoot: true });
      // Wait until the emulator was spawned and its serial was observed.
      await waitFor(() => fs.existsSync(pidFile) && bootProps > 0);
      service.detach("boot-session");
      await expect(attachPromise).rejects.toMatchObject({
        code: "CANCELLED",
        details: { serial: "emulator-5554" },
      });
      expect(adb.emulatorKillCalls).toContain("emulator-5554");

      pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      expect(Number.isFinite(pid)).toBe(true);
      const spawnedPid = pid;
      await waitFor(() => {
        try {
          process.kill(spawnedPid, 0);
          return false;
        } catch {
          return true;
        }
      });
      expect(service.getState("boot-session").device).toBeNull();

      // The serial is not held by the cancelled boot: another session can take it.
      adb.onlineDevices = async () => [online("emulator-5554")];
      adb.devicesList = [online("emulator-5554")];
      const other = await service.attach("other-session", { serial: "emulator-5554" });
      expect(other.device?.serial).toBe("emulator-5554");
    } finally {
      if (pid === undefined && fs.existsSync(pidFile)) {
        const raw = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
        if (Number.isFinite(raw)) pid = raw;
      }
      if (pid !== undefined && Number.isFinite(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
      service.dispose();
    }
  });

  it("taps, long-presses and double-taps selectors using a fresh dump and prefers clickable nodes", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554")];
    adb.uiXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="" class="android.widget.TextView" package="com.example.app" content-desc="Channels" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,100]" />
    <node index="1" text="" resource-id="com.example.app:id/nav_channels" class="android.widget.Button" package="com.example.app" content-desc="Channels" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,200][300,400]" />
  </node>
</hierarchy>`;
    const service = newService(adb);
    try {
      await service.attach("s1", { serial: "emulator-5554" });
      const tapped = await service.tap("s1", { desc: "Channels" });
      expect(tapped).toMatchObject({
        kind: "tap",
        x: 200,
        y: 300,
        via: "selector",
        ref: 2,
        resourceId: "com.example.app:id/nav_channels",
      });
      const pressed = await service.longPress("s1", { desc: "Channels" });
      expect(pressed).toMatchObject({ kind: "longPress", x: 200, y: 300, durationMs: 700 });
      const doubled = await service.doubleTap("s1", { id: "nav_channels" });
      expect(doubled).toMatchObject({ kind: "doubleTap", x: 200, y: 300 });
      expect(adb.inputCalls).toEqual([
        { method: "inputTap", serial: "emulator-5554", args: [200, 300] },
        { method: "inputLongPress", serial: "emulator-5554", args: [200, 300, 700] },
        { method: "inputDoubleTap", serial: "emulator-5554", args: [200, 300] },
      ]);
    } finally {
      service.dispose();
    }
  });

  it("resolves swipe directions to fixed vectors and clamps duration", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("emulator-5554")];
    const service = newService(adb);
    try {
      await service.attach("s1", { serial: "emulator-5554" });
      const up = await service.swipe("s1", { direction: "up" });
      expect(up).toMatchObject({ kind: "swipe", x1: 540, y1: 1728, x2: 540, y2: 672, durationMs: 320 });
      const down = await service.swipe("s1", { direction: "down", durationMs: 1 });
      expect(down).toMatchObject({ kind: "swipe", x1: 540, y1: 672, x2: 540, y2: 1728, durationMs: 20 });
      const left = await service.swipe("s1", { direction: "left" });
      expect(left).toMatchObject({ kind: "swipe", x1: 864, y1: 1200, x2: 216, y2: 1200 });
      const right = await service.swipe("s1", { direction: "right", durationMs: 99_999 });
      expect(right).toMatchObject({ kind: "swipe", x1: 216, y1: 1200, x2: 864, y2: 1200, durationMs: 10_000 });
      expect(adb.inputCalls.map((call) => ({ ...call, args: call.args.slice(0, 5) }))).toEqual([
        { method: "inputSwipe", serial: "emulator-5554", args: [540, 1728, 540, 672, 320] },
        { method: "inputSwipe", serial: "emulator-5554", args: [540, 672, 540, 1728, 20] },
        { method: "inputSwipe", serial: "emulator-5554", args: [864, 1200, 216, 1200, 320] },
        { method: "inputSwipe", serial: "emulator-5554", args: [216, 1200, 864, 1200, 10000] },
      ]);
      await expect(
        service.swipe("s1", { direction: "diagonal" as "up" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      service.dispose();
    }
  });

  it("refuses to stop physical devices or resolve stop without a target", async () => {
    const adb = new FakeAdb();
    adb.devicesList = [online("R58M123456A")];
    const service = newService(adb);
    try {
      await expect(
        service.avdAction("s1", { action: "stop", serial: "R58M123456A" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(service.avdAction("s1", { action: "stop" })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      expect(adb.emulatorKillCalls).toEqual([]);
    } finally {
      service.dispose();
    }
  });
});
