import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceService } from "../src/service";
import { resolveOptions } from "../src/options";
import { AndroidError } from "../src/errors";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-svc-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function newService(): DeviceService {
  const workspace = tempDir();
  return new DeviceService({
    options: resolveOptions({ sdkPath: path.join(tempDir(), "no-sdk") }),
    workspaceDir: workspace,
    tools: { sdkPath: null, adb: null, emulator: null, avdmanager: null, ffmpeg: null },
  });
}

describe("DeviceService lifecycle without host tools", () => {
  it("reports missing tools and an unattached session", async () => {
    const service = newService();
    const state = service.getState("session-1");
    expect(state.device).toBeNull();
    expect(state.tools.adb).toBe(false);
    expect(state.tools.emulator).toBe(false);
    const listed = await service.listDevices("session-1");
    expect(listed.devices).toEqual([]);
    expect(listed.avds).toEqual([]);
    expect(listed.errors).toContain("adb not found");
    expect(listed.errors).not.toHaveLength(0);
    service.dispose();
  });

  it("requires an attached device for actions and snapshots", async () => {
    const service = newService();
    await expect(service.screenshot("session-x")).rejects.toMatchObject({
      code: "DEVICE_NOT_ATTACHED",
    });
    await expect(
      service.performAction("session-x", { kind: "tap", nx: 0.5, ny: 0.5 }),
    ).rejects.toMatchObject({ code: "DEVICE_NOT_ATTACHED" });
    await expect(service.tap("session-x", { nx: 0.5, ny: 0.5 })).rejects.toBeInstanceOf(
      AndroidError,
    );
    expect(service.detach("session-x")).toMatchObject({ sessionID: "session-x", device: null });
    service.dispose();
  });

  it("refuses attach cleanly when adb is missing", async () => {
    const service = newService();
    await expect(service.attach("session-y", { serial: "emulator-5554" })).rejects.toMatchObject({
      code: "TOOLS_MISSING",
    });
    service.dispose();
  });
});
