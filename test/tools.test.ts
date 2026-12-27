import { describe, expect, it } from "vitest";
import { registerAndroidTools } from "../src/tools";

function harness(overrides: Record<string, unknown> = {}) {
  const registered = new Map<string, any>();
  const permissions: any[] = [];
  const events: Array<{ action: string; sessionID: string }> = [];
  const lease = {
    id: "emulator-5554",
    serial: "emulator-5554",
    kind: "emulator",
    display: {
      width: 1080,
      height: 2400,
      physicalWidth: 1080,
      physicalHeight: 2400,
      rotation: 0,
    },
    attachedAt: 1,
  };
  const tools = {
    adb: true,
    emulator: true,
    avdmanager: true,
    ffmpeg: true,
    adbPath: "/fake/adb",
    emulatorPath: "/fake/emulator",
    ffmpegPath: "/fake/ffmpeg",
  };
  const state = (sessionID: string) => ({ sessionID, device: lease, tools });
  const service: any = {
    getState: state,
    toolsStatus: () => tools,
    listDevices: async (sessionID: string) => ({
      sessionID,
      activeDeviceId: lease.serial,
      devices: [],
      avds: [],
      tools,
      errors: [],
    }),
    attachNeedsBoot: async () => false,
    attach: async (sessionID: string) => state(sessionID),
    detach: (sessionID: string) => ({ sessionID, device: null, tools }),
    screenshot: async () => ({
      serial: lease.serial,
      png: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      width: 1080,
      height: 2400,
    }),
    takeSnapshot: async () => ({
      serial: lease.serial,
      text: "Nodes (0 shown of 0):",
      display: lease.display,
      foreground: "com.example.app/.MainActivity",
      width: 1080,
      height: 2400,
      nodeCount: 0,
      totalNodes: 0,
    }),
    tap: async () => ({
      kind: "tap",
      serial: lease.serial,
      x: 1,
      y: 2,
      via: "coords",
      ref: 1,
      label: "node",
    }),
    longPress: async () => ({
      kind: "longPress",
      serial: lease.serial,
      x: 1,
      y: 2,
      via: "coords",
      durationMs: 700,
    }),
    doubleTap: async () => ({ kind: "doubleTap", serial: lease.serial, x: 1, y: 2, via: "coords" }),
    waitFor: async () => ({
      kind: "wait",
      serial: lease.serial,
      elapsedMs: 5,
      polls: 1,
      condition: { text: "Ready" },
      matched: { ref: 1, x: 1, y: 2, text: "Ready" },
    }),
    swipe: async () => ({
      kind: "swipe",
      serial: lease.serial,
      x1: 1,
      y1: 2,
      x2: 3,
      y2: 4,
      durationMs: 320,
      direction: "up",
    }),
    typeText: async (_sessionID: string, text: string) => ({
      kind: "text",
      serial: lease.serial,
      text,
    }),
    pressKey: async (_sessionID: string, key: string) => ({
      kind: "key",
      serial: lease.serial,
      key,
      keyCode: 4,
    }),
    launchApp: async () => ({
      kind: "launch",
      serial: lease.serial,
      output: "Starting: Intent",
    }),
    installApk: async () => ({
      kind: "install",
      serial: lease.serial,
      path: "/workspace/app-debug.apk",
      relativePath: "app-debug.apk",
      output: "Success",
    }),
    logcat: async () => ({
      kind: "logcat",
      serial: lease.serial,
      lines: [
        "I/ActivityManager: start",
        "FATAL EXCEPTION: main",
        "java.lang.RuntimeException: boom",
        "\tat com.example.app.MainActivity.onCreate(MainActivity.kt:10)",
      ],
      total: 4,
    }),
    avdAction: async (_sessionID: string, input: any) => ({
      kind: "avd",
      action: input.action,
      ...(input.action === "list" ? { avds: [] } : {}),
      ...(input.avdName !== undefined ? { avdName: input.avdName } : {}),
      ...(input.serial !== undefined ? { serial: input.serial } : {}),
      ...(input.action === "start" ? { alreadyRunning: false, serial: "emulator-5554" } : {}),
    }),
    ...overrides,
  };
  const ctx: any = {
    tool: {
      transform: (build: (editor: any) => void) => {
        build({
          namespace: () => {},
          add: (definition: any) => {
            registered.set(definition.name, definition);
          },
        });
        return { dispose: () => {} };
      },
    },
    permission: {
      assert: async (request: any) => {
        permissions.push(request);
      },
    },
  };
  return { registered, permissions, events, service, ctx };
}

async function setup(overrides: Record<string, unknown> = {}) {
  const h = harness(overrides);
  await registerAndroidTools(h.ctx, h.service, async (action, sessionID) => {
    h.events.push({ action, sessionID });
  });
  return h;
}

const context: any = {
  sessionID: "s1",
  agent: "build",
  signal: new AbortController().signal,
  messageID: "msg-1",
  id: "call-1",
};

describe("tool permission wiring", () => {
  it("runs read-only tools without asserting permissions and emits panel events", async () => {
    const h = await setup();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["devices", {}],
      ["snapshot", {}],
      ["screenshot", {}],
      ["wait", { text: "Ready" }],
      ["detach", {}],
      ["logcat", {}],
      ["avd", { action: "list" }],
      ["panel", { action: "toggle" }],
    ];
    for (const [name, input] of cases) {
      const result = await h.registered.get(name).execute(input, context);
      expect(result.content.length, name).toBeGreaterThan(0);
    }
    expect(h.permissions).toEqual([]);
    expect(h.events).toEqual([{ action: "toggle", sessionID: "s1" }]);
  });

  it("asserts the expected permission for every mutating tool", async () => {
    const cases: Array<{
      tool: string;
      input: Record<string, unknown>;
      permission: string;
      resource: string;
    }> = [
      { tool: "tap", input: { x: 1, y: 2 }, permission: "android_control", resource: "emulator-5554" },
      { tool: "long_press", input: { x: 1, y: 2 }, permission: "android_control", resource: "emulator-5554" },
      { tool: "double_tap", input: { x: 1, y: 2 }, permission: "android_control", resource: "emulator-5554" },
      { tool: "swipe", input: { direction: "up" }, permission: "android_control", resource: "emulator-5554" },
      { tool: "type", input: { text: "hello" }, permission: "android_control", resource: "emulator-5554" },
      { tool: "key", input: { key: "back" }, permission: "android_control", resource: "emulator-5554" },
      {
        tool: "launch",
        input: { package: "com.example.app" },
        permission: "android_control",
        resource: "emulator-5554",
      },
      { tool: "install", input: { path: "app.apk" }, permission: "android_install", resource: "emulator-5554" },
      {
        tool: "logcat",
        input: { clear: true },
        permission: "android_control",
        resource: "emulator-5554",
      },
      {
        tool: "avd",
        input: { action: "start", avdName: "Pixel_8" },
        permission: "android_lifecycle",
        resource: "Pixel_8",
      },
      {
        tool: "avd",
        input: { action: "stop", serial: "emulator-5554" },
        permission: "android_lifecycle",
        resource: "emulator-5554",
      },
    ];
    for (const entry of cases) {
      const h = await setup();
      await h.registered.get(entry.tool).execute(entry.input, context);
      expect(h.permissions, entry.tool).toHaveLength(1);
      expect(h.permissions[0]).toMatchObject({
        sessionID: "s1",
        agent: "build",
        action: entry.permission,
        resources: [entry.resource],
        save: [entry.resource],
        metadata: { tool: `android_${entry.tool}` },
        source: { type: "tool", messageID: "msg-1", id: "call-1" },
      });
    }
  });

  it("asks for android_lifecycle on attach only when the AVD would boot", async () => {
    const direct = await setup({ attachNeedsBoot: async () => false });
    await direct.registered.get("attach").execute({ serial: "emulator-5554" }, context);
    expect(direct.permissions).toEqual([]);

    const boot = await setup({ attachNeedsBoot: async () => true });
    await boot.registered.get("attach").execute({ avdName: "Pixel_8" }, context);
    expect(boot.permissions).toHaveLength(1);
    expect(boot.permissions[0]).toMatchObject({
      action: "android_lifecycle",
      resources: ["Pixel_8"],
      metadata: { tool: "android_attach", avdName: "Pixel_8" },
    });
  });

  it("extracts the latest fatal crash block from logcat output", async () => {
    const h = await setup();
    const result = await h.registered.get("logcat").execute({}, context);
    const text = result.content[0].text as string;
    expect(text).toContain("Latest fatal crash:");
    expect(text).toContain("java.lang.RuntimeException: boom");
    expect(text).toContain("Logcat (4 of 4 lines):");
    expect(result.metadata.crash).toContain("FATAL EXCEPTION: main");
    expect(h.permissions).toEqual([]);
  });

  it("passes clear:true to the service after asserting android_control", async () => {
    const calls: unknown[] = [];
    const h = await setup({
      logcat: async (_sessionID: string, input: unknown) => {
        calls.push(input);
        return { kind: "logcat", serial: "emulator-5554", lines: [], total: 0 };
      },
    });
    await h.registered.get("logcat").execute({ clear: true, lines: 10 }, context);
    expect(h.permissions).toHaveLength(1);
    expect(h.permissions[0]).toMatchObject({ action: "android_control", resources: ["emulator-5554"] });
    expect(calls).toEqual([{ clear: true, lines: 10 }]);
  });
});
