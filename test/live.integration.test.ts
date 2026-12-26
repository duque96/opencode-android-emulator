import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveOptions } from "../src/options";
import { DeviceService } from "../src/service";

/**
 * Live smoke test against a real adb/emulator. Skipped by default.
 *
 *   ANDROID_EMULATOR_LIVE=1 npx vitest run test/live.integration.test.ts
 *
 * Optional mutation pass (presses Home and opens a launch target):
 *
 *   ANDROID_EMULATOR_LIVE=1 ANDROID_EMULATOR_LIVE_MUTATE=1 \
 *   ANDROID_EMULATOR_LIVE_PACKAGE=com.example.app npx vitest run test/live.integration.test.ts
 */
const live = process.env.ANDROID_EMULATOR_LIVE === "1";
const liveBoot = process.env.ANDROID_EMULATOR_LIVE_BOOT === "1";
const liveCancel = process.env.ANDROID_EMULATOR_LIVE_CANCEL === "1";
const liveOnline = live && !liveBoot && !liveCancel;

describe.skipIf(!live && !liveBoot && !liveCancel)("live Android emulator smoke", () => {
  it.runIf(liveOnline)("lists, attaches, snapshots, screenshots, reads logcat and detaches", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-live-"));
    const service = new DeviceService({
      options: resolveOptions({
        ...(process.env.ANDROID_HOME ? { sdkPath: process.env.ANDROID_HOME } : {}),
        ...(process.env.ADB_PATH ? { adbPath: process.env.ADB_PATH } : {}),
      }),
      workspaceDir: workspace,
    });
    try {
      const listed = await service.listDevices("live-session");
      expect(listed.tools.adb, "adb must be found").toBe(true);
      const online = listed.devices.filter((device) => device.state === "device");
      expect(online.length, "an online device/emulator is required").toBeGreaterThan(0);
      const target = online.find((device) => device.kind === "emulator") ?? online[0];

      const state = await service.attach("live-session", { serial: target.serial }, { allowBoot: true });
      expect(state.device?.serial).toBe(target.serial);
      expect(state.device?.display.width).toBeGreaterThan(0);

      const shot = await service.screenshot("live-session");
      expect(shot.png.subarray(0, 4).toString("hex")).toBe("89504e47");
      expect(shot.width).toBeGreaterThan(100);
      expect(shot.height).toBeGreaterThan(100);

      const snap = await service.takeSnapshot("live-session");
      expect(snap.width).toBeGreaterThan(100);
      expect(snap.text).toContain("Nodes (");
      console.log(snap.text.split("\n").slice(0, 12).join("\n"));

      const logs = await service.logcat("live-session", { lines: 20 });
      expect(Array.isArray(logs.lines)).toBe(true);

      if (process.env.ANDROID_EMULATOR_LIVE_MUTATE === "1") {
        const key = await service.pressKey("live-session", "home");
        expect(key.kind).toBe("key");
        const afterHome = await service.takeSnapshot("live-session");
        expect(afterHome.text.length).toBeGreaterThan(0);
        const pkg = process.env.ANDROID_EMULATOR_LIVE_PACKAGE;
        if (pkg) {
          const launched = await service.launchApp("live-session", { package: pkg, stop: true });
          expect(launched.kind).toBe("launch");
          const afterLaunch = await service.takeSnapshot("live-session");
          expect(afterLaunch.text.length).toBeGreaterThan(0);
        }
      }

      const detached = service.detach("live-session");
      expect(detached.device).toBeNull();
    } finally {
      service.dispose();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.runIf(liveBoot)(
    "boots an AVD headless, attaches it, snapshots and stops it",
    async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-boot-"));
      const avdName = process.env.ANDROID_EMULATOR_LIVE_AVD ?? "Pixel_8";
      const service = new DeviceService({
        options: resolveOptions({
          defaultAvd: avdName,
          ...(process.env.ANDROID_HOME ? { sdkPath: process.env.ANDROID_HOME } : {}),
          ...(process.env.ADB_PATH ? { adbPath: process.env.ADB_PATH } : {}),
          bootTimeoutMs: 180_000,
          ...(process.env.ANDROID_EMULATOR_LIVE_GPU
            ? { gpu: process.env.ANDROID_EMULATOR_LIVE_GPU }
            : {}),
        }),
        workspaceDir: workspace,
      });
      let serial: string | undefined;
      try {
        const state = await service.attach("boot-session", { avdName }, { allowBoot: true });
        serial = state.device?.serial;
        expect(serial, "attach with avdName should boot and attach").toBeTruthy();
        expect(state.device?.avdName).toBe(avdName);
        expect(state.device?.display.width).toBeGreaterThan(0);

        const snap = await service.takeSnapshot("boot-session");
        expect(snap.text).toContain("Nodes (");
        const shot = await service.screenshot("boot-session");
        expect(shot.png.subarray(0, 4).toString("hex")).toBe("89504e47");

        service.detach("boot-session");
        const stopped = await service.avdAction("boot-session", { action: "stop", serial });
        expect(stopped).toMatchObject({ kind: "avd", action: "stop", serial, stopped: true });
        const after = await service.listDevices("boot-session");
        expect(after.devices.some((device) => device.serial === serial)).toBe(false);
        serial = undefined;
      } finally {
        if (serial !== undefined) {
          try {
            await service.avdAction("boot-session", { action: "stop", serial });
          } catch {
            // Best effort cleanup.
          }
        }
        service.dispose();
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    },
    210_000,
  );

  it.runIf(liveCancel)(
    "cancels a real AVD boot mid-way and stops the emulator process",
    async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-cancel-"));
      const avdName = process.env.ANDROID_EMULATOR_LIVE_AVD ?? "Pixel_8";
      const service = new DeviceService({
        options: resolveOptions({
          defaultAvd: avdName,
          ...(process.env.ANDROID_HOME ? { sdkPath: process.env.ANDROID_HOME } : {}),
          ...(process.env.ADB_PATH ? { adbPath: process.env.ADB_PATH } : {}),
          bootTimeoutMs: 180_000,
        }),
        workspaceDir: workspace,
      });
      let seenSerial: string | undefined;
      try {
        const attachPromise = service.attach("cancel-session", { avdName }, { allowBoot: true });
        // Wait until the booted emulator shows up in adb (online) but before
        // attaching/snapshotting: the boot is still in progress.
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline && seenSerial === undefined) {
          const listed = await service.listDevices("cancel-session");
          const device = listed.devices.find((d) => d.kind === "emulator" && d.state === "device");
          if (device) {
            seenSerial = device.serial;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect(seenSerial, "emulator serial should appear mid-boot").toBeTruthy();
        service.detach("cancel-session");
        await expect(attachPromise).rejects.toMatchObject({ code: "CANCELLED" });

        // The cancelled boot must not leave the emulator running/leased.
        const goneDeadline = Date.now() + 20_000;
        let remaining = 1;
        while (Date.now() < goneDeadline) {
          const listed = await service.listDevices("cancel-session");
          remaining = listed.devices.length;
          if (remaining === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        expect(remaining).toBe(0);
        expect(service.getState("cancel-session").device).toBeNull();
      } finally {
        if (seenSerial !== undefined) {
          try {
            const listed = await service.listDevices("cancel-session");
            if (listed.devices.some((d) => d.serial === seenSerial)) {
              await service.avdAction("cancel-session", { action: "stop", serial: seenSerial });
            }
          } catch {
            // Best effort cleanup.
          }
        }
        service.dispose();
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
