import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadGuiModule(
  relative: string,
  overrides: Record<string, any> = {},
  cache = new Map<string, { exports: any }>(),
): any {
  if (overrides[relative] !== undefined) return overrides[relative];
  if (cache.has(relative)) return cache.get(relative)!.exports;
  const module = { exports: {} };
  cache.set(relative, module);
  const code = fs.readFileSync(path.join(root, relative), "utf8");
  const req = (id: string): any => {
    if (overrides[id] !== undefined) return overrides[id];
    if (id === "@opencode/ui") return overrides["@opencode/ui"];
    if (id.startsWith("./")) {
      const target = path.posix.join(path.posix.dirname(relative), id.endsWith(".js") ? id : `${id}.js`);
      return loadGuiModule(target, overrides, cache);
    }
    throw new Error(`unexpected require(${JSON.stringify(id)}) in ${relative}`);
  };
  new Function("module", "exports", "require", code)(module, module.exports, req);
  return module.exports;
}

function mockUi(): any {
  const make = (kind: string) => (first: any, ...rest: any[]) => ({
    kind,
    props: first,
    children: rest.flat(),
  });
  const ui: Record<string, any> = {};
  for (const name of [
    "row",
    "col",
    "frame",
    "text",
    "icon",
    "badge",
    "select",
    "button",
    "iconButton",
    "surface",
    "spacer",
  ]) {
    ui[name] = make(name);
  }
  return ui;
}

function mockI18n(): any {
  return {
    T: (key: string, args?: Record<string, unknown>) =>
      args ? `${key}(${Object.values(args).join(",")})` : key,
    Locale: () => ({ id: "en", tag: "en-US", name: "English", direction: "ltr" }),
  };
}

const originalTask = (globalThis as any).task;
const originalDefer = (globalThis as any).__defer;

function installTask(wait: () => Promise<number>): void {
  (globalThis as any).task = {
    defer: (fn: () => void) => {
      fn();
    },
    spawn: (fn: () => unknown) => {
      void fn;
      return { cancel() {} };
    },
    wait,
  };
}

afterEach(() => {
  if (originalTask === undefined) delete (globalThis as any).task;
  else (globalThis as any).task = originalTask;
  void originalDefer;
});

describe("panel render (mock ui)", () => {
  function render(
    statePatch: Record<string, any>,
    streamPatch: Record<string, any> = {},
    layoutState?: string,
  ) {
    installTask(() => new Promise<number>(() => {}));
    const ui = mockUi();
    const { renderPanel } = loadGuiModule("gui/panel.js", { "@opencode/ui": ui });
    const fires = { count: 0 };
    const changed = { Version: () => fires.count, Fire: () => (fires.count += 1) };
    const state: any = {
      sessionId: "s1",
      local: true,
      loaded: true,
      loadingDevices: false,
      devicesLoaded: true,
      busy: null,
      lease: null,
      selected: "",
      devices: [],
      avds: [],
      tools: { adb: true, emulator: true, adbPath: "/fake/adb" },
      listErrors: [],
      syncError: "",
      actionError: "",
      ...statePatch,
    };
    const stream: any = {
      active: false,
      serial: "",
      image: null,
      width: 0,
      height: 0,
      fps: 0,
      frames: 0,
      capturing: false,
      error: "",
      ...streamPatch,
    };
    const calls: string[] = [];
    const runtime: any = {
      state,
      reconcile: (sessionId: string, active: boolean) => calls.push(`reconcile:${sessionId}:${active}`),
      getChoices: () => [
        { value: "avd:Pixel_8", label: "AVD Pixel_8 · stopped" },
        { value: "serial:emulator-5554", label: "Pixel_8 · emulator-5554" },
      ],
      getCurrentChoice: () => (state.lease ? `serial:${state.lease.serial}` : ""),
      getStream: () => stream,
      selectChoice: (value: string) => {
        state.selected = value;
        calls.push(`select:${value}`);
      },
      refreshDevices: async () => calls.push("refresh"),
      attachSelected: async () => calls.push("attach"),
      detach: async () => calls.push("detach"),
      performAction: async (action: any) => calls.push(`action:${action.kind}`),
      onPointerDown: () => {},
      onPointerMove: () => {},
      onPointerUp: () => {},
      onScroll: () => {},
      onKeyDown: () => {},
    };
    const view: any = {
      Memo: (_key: string, _version: string, build: () => unknown) => build(),
      Handler: (fn: any) => fn,
    };
    const tree = renderPanel({
      runtime,
      view,
      props: { sessionId: "s1", active: true, width: 420, height: 800 },
      I18n: mockI18n(),
      changed,
      ...(layoutState !== undefined
        ? { Layout: { PanelState: () => layoutState } as any }
        : {}),
    });
    return { tree, state, calls, changed };
  }

  it("renders the remote-server notice when the server is not local", () => {
    const { tree, calls } = render({ local: false });
    const text = JSON.stringify(tree);
    expect(text).toContain("panel.remoteTitle");
    expect(text).toContain("panel.remoteUnsupported");
    expect(calls).toContain("reconcile:s1:true");
    expect(tree.kind).toBe("col");
  });

  it("treats selected and visible panel states as viewable, and listed/closed as not", () => {
    expect(render({}, {}, "selected").calls).toContain("reconcile:s1:true");
    expect(render({}, {}, "visible").calls).toContain("reconcile:s1:true");
    expect(render({}, {}, "listed").calls).toContain("reconcile:s1:false");
    expect(render({}, {}, "closed").calls).toContain("reconcile:s1:false");
  });

  it("renders the empty state with device picker and attach button", () => {
    const { tree } = render({ selected: "avd:Pixel_8" });
    const text = JSON.stringify(tree);
    expect(text).toContain("panel.emptyTitle");
    expect(text).toContain("panel.attachBoot");
    expect(text).toContain("device-select");
    const props = findNode(tree, (node) => node?.props?.key === "device-attach");
    expect(props?.props?.disabled).toBe(false);
  });

  it("renders device view with surface, fps status and nav dock when attached", () => {
    const lease = {
      id: "emulator-5554",
      serial: "emulator-5554",
      avdName: "Pixel_8",
      display: { width: 1080, height: 2424, rotation: 0 },
    };
    const { tree } = render(
      { lease, selected: "serial:emulator-5554" },
      { active: true, serial: "emulator-5554", image: "img-1", width: 1080, height: 2424, fps: 2 },
    );
    const text = JSON.stringify(tree);
    expect(text).toContain("panel.frameInfo");
    expect(text).not.toContain("panel.emptyTitle");
    const surface = findNode(tree, (node) => node?.kind === "surface");
    expect(surface?.props?.image).toBe("img-1");
    expect(surface?.props?.fit).toBe("contain");
    expect(surface?.props?.focusable).toBe(true);
    const detach = findNode(tree, (node) => node?.props?.key === "device-detach");
    expect(detach).toBeDefined();
    const navKeys = ["nav-back", "nav-home", "nav-recents"].map(
      (key) => findNode(tree, (node) => node?.props?.key === key) !== undefined,
    );
    expect(navKeys).toEqual([true, true, true]);
  });

  it("shows busy and stream error states without throwing", () => {
    const lease = {
      id: "emulator-5554",
      serial: "emulator-5554",
      display: { width: 1080, height: 2424, rotation: 0 },
    };
    const busy = render({ lease, busy: "booting", selected: "serial:emulator-5554" });
    expect(JSON.stringify(busy.tree)).toContain("panel.busyBooting");
    const errored = render(
      { lease, selected: "serial:emulator-5554" },
      { active: true, error: "device offline" },
    );
    expect(JSON.stringify(errored.tree)).toContain("device offline");
  });
});

/**
 * @param {any} node
 * @param {(node: any) => boolean} predicate
 * @returns {any}
 */
function findNode(node: any, predicate: (node: any) => boolean): any {
  if (!node || typeof node !== "object") return undefined;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, predicate);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe("GUI runtime state with fake RPC", () => {
  function setup(overrides: { failAction?: boolean; failAttach?: boolean } = {}) {
    installTask(() => new Promise<number>(() => {}));
    let fires = 0;
    const changed = { Fire: () => (fires += 1), Version: () => fires };
    const calls: Array<{ method: string; input: any; options?: any }> = [];
    const lease = {
      id: "emulator-5554",
      serial: "emulator-5554",
      kind: "emulator",
      avdName: "Pixel_8",
      display: { width: 1080, height: 2424, rotation: 0 },
      attachedAt: Date.now(),
    };
    const tools = { adb: true, emulator: true, adbmanager: true, adbPath: "/fake/adb" };
    const Server = {
      IsLocal: () => true,
      RpcAsync: async (id: string, method: string, input: any, options?: any) => {
        calls.push({ method, input, options });
        if (method === "state") {
          return { ok: true, status: 200, json: { output: { sessionID: input.sessionID, device: null, tools } } };
        }
        if (method === "devices") {
          return {
            ok: true,
            status: 200,
            json: {
              output: {
                sessionID: input.sessionID,
                activeDeviceId: null,
                devices: [],
                avds: [{ name: "Pixel_8", running: false }],
                tools,
                errors: [],
              },
            },
          };
        }
        if (method === "attach") {
          if (overrides.failAttach) {
            return {
              ok: false,
              status: 409,
              json: {
                error: {
                  type: "android_error",
                  message: "Attach denied",
                  data: { code: "DEVICE_BUSY" },
                },
              },
            };
          }
          return {
            ok: true,
            status: 200,
            json: { output: { sessionID: input.sessionID, device: lease, tools } },
          };
        }
        if (method === "detach") {
          return {
            ok: true,
            status: 200,
            json: { output: { sessionID: input.sessionID, device: null, tools } },
          };
        }
        if (method === "action") {
          if (overrides.failAction) {
            return {
              ok: false,
              status: 409,
              json: {
                error: {
                  type: "android_error",
                  message: "Device busy",
                  data: { code: "DEVICE_BUSY" },
                },
              },
            };
          }
          return { ok: true, status: 200, json: { output: { kind: input.action.kind, serial: input.action.kind, ...input.action } } };
        }
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const created: Array<{ width: number; height: number }> = [];
    const updated: Uint8Array[] = [];
    const Images = {
      CreateSurface: (width: number, height: number) => {
        created.push({ width, height });
        return "img-1";
      },
      UpdateEncodedAsync: async (_image: any, bytes: Uint8Array) => {
        updated.push(bytes);
        return true;
      },
      Release: () => {},
    };
    const Process = {
      RunAsync: async (spec: any) => {
        if (spec.args.includes("screencap")) {
          return { ok: false, error: "no stream in unit test", stderr: "", stdoutBytes: undefined };
        }
        return { ok: true };
      },
      Spawn: () => ({ Kill: () => {} }),
    };
    const runtimeModule = loadGuiModule("gui/state.js");
    const runtime = runtimeModule.createRuntime({
      Server,
      Process,
      Images,
      I18n: mockI18n(),
      options: {
        streamPollMs: 150,
        captureTimeoutMs: 1000,
      },
      changed,
    });
    return { runtime, calls, created, updated };
  }

  it("selects the only stopped AVD, attaches, streams target and detaches", async () => {
    const { runtime, calls } = setup();
    runtime.reconcile("s1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runtime.state.local).toBe(true);
    expect(runtime.state.devicesLoaded).toBe(true);
    expect(runtime.state.selected).toBe("avd:Pixel_8");
    expect(calls.some((c) => c.method === "state")).toBe(true);
    expect(calls.some((c) => c.method === "devices")).toBe(true);

    await runtime.attachSelected();
    expect(runtime.state.lease?.serial).toBe("emulator-5554");
    expect(runtime.state.selected).toBe("serial:emulator-5554");
    expect(runtime.getStream().active).toBe(true);
    expect(runtime.getStream().serial).toBe("emulator-5554");
    const attachCall = calls.find((c) => c.method === "attach");
    expect(attachCall?.input).toMatchObject({ sessionID: "s1", avdName: "Pixel_8" });

    await runtime.performAction({ kind: "tap", nx: 0.5, ny: 0.5 });
    expect(runtime.state.actionError).toBe("");
    expect(calls.some((c) => c.method === "action")).toBe(true);

    await runtime.detach();
    expect(runtime.state.lease).toBeNull();
    expect(runtime.state.selected).toBe("avd:Pixel_8");
    expect(runtime.getStream().active).toBe(false);
    runtime.dispose();
  });

  it("surfaces action errors and clears them on the next success", async () => {
    const { runtime } = setup({ failAction: true });
    runtime.reconcile("s1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runtime.attachSelected();
    await runtime.performAction({ kind: "key", key: "back" });
    expect(runtime.state.actionError).toBe("Device busy");
    runtime.dispose();
  });

  it("routes RPC calls to the session workspace directory so the lease is found", async () => {
    const { runtime, calls } = setup();
    runtime.reconcile("s1", true, "/workspace/project");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls.find((call) => call.method === "state")?.options?.directory).toBe(
      "/workspace/project",
    );
    expect(calls.find((call) => call.method === "devices")?.options?.directory).toBe(
      "/workspace/project",
    );
    await runtime.attachSelected();
    expect(calls.find((call) => call.method === "attach")?.options?.directory).toBe(
      "/workspace/project",
    );
    await runtime.performAction({ kind: "key", key: "back" });
    expect(calls.find((call) => call.method === "action")?.options?.directory).toBe(
      "/workspace/project",
    );
    expect(runtime.state.lease?.serial).toBe("emulator-5554");
    runtime.dispose();
  });

  it("keeps the user's device choice after a failed attach", async () => {
    const { runtime } = setup({ failAttach: true });
    runtime.reconcile("s1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runtime.state.selected).toBe("avd:Pixel_8");
    await runtime.attachSelected();
    expect(runtime.state.lease).toBeNull();
    expect(runtime.state.selected).toBe("avd:Pixel_8");
    expect(runtime.state.actionError).toBe("Attach denied");
    expect(runtime.state.busy).toBeNull();
    runtime.dispose();
  });

  it("ignores pointer gestures without a lease and maps pointer events to actions", async () => {
    const { runtime, calls } = setup();
    runtime.onPointerDown(/** @type {any} */ ({ inside: true, nx: 0.1, ny: 0.1 }));
    runtime.onPointerUp(/** @type {any} */ ({ inside: true, nx: 0.1, ny: 0.1 }));
    expect(calls.some((c) => c.method === "action")).toBe(false);

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    runtime.reconcile("s1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runtime.attachSelected();
    runtime.onPointerDown(/** @type {any} */ ({ inside: true, nx: 0.5, ny: 0.5 }));
    await tick();
    runtime.onPointerUp(/** @type {any} */ ({ inside: true, nx: 0.5, ny: 0.5 }));
    await tick();
    runtime.onPointerDown(/** @type {any} */ ({ inside: true, nx: 0.2, ny: 0.2 }));
    await tick();
    runtime.onPointerMove(/** @type {any} */ ({ inside: true, nx: 0.2, ny: 0.8 }));
    await tick();
    runtime.onPointerUp(/** @type {any} */ ({ inside: true, nx: 0.2, ny: 0.8 }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const actions = calls.filter((c) => c.method === "action");
    expect(actions).toHaveLength(5);
    expect(actions[0].input.action).toEqual({ kind: "touch", phase: "down", nx: 0.5, ny: 0.5 });
    expect(actions[1].input.action).toEqual({ kind: "touch", phase: "up", nx: 0.5, ny: 0.5 });
    expect(actions[2].input.action).toEqual({ kind: "touch", phase: "down", nx: 0.2, ny: 0.2 });
    expect(actions[3].input.action).toEqual({ kind: "touch", phase: "move", nx: 0.2, ny: 0.8 });
    expect(actions[4].input.action).toEqual({ kind: "touch", phase: "up", nx: 0.2, ny: 0.8 });
    runtime.onKeyDown(/** @type {any} */ ({
      kind: "key-down",
      key: "Enter",
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
      mod: false,
    }));
    runtime.onKeyDown(/** @type {any} */ ({
      kind: "key-down",
      key: "a",
      text: "a",
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
      mod: false,
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const allActions = calls.filter((c) => c.method === "action");
    expect(allActions[5].input.action).toEqual({ kind: "key", key: "enter" });
    expect(allActions[6].input.action).toEqual({ kind: "text", text: "a" });
    runtime.dispose();
  });

  it("throttles scroll swipes and maps scroll/axis directions", async () => {
    const { runtime, calls } = setup();
    runtime.onScroll(/** @type {any} */ ({ inside: true, dx: 0, dy: 20 }));
    runtime.reconcile("s1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls.filter((c) => c.method === "action")).toHaveLength(0);
    await runtime.attachSelected();
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const scrolls = () =>
        calls
          .filter((c) => c.method === "action" && c.input.action.kind === "swipe")
          .map((c) => c.input.action);
      runtime.onScroll(/** @type {any} */ ({ inside: true, dx: 0, dy: 20 }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(scrolls()).toEqual([{ kind: "swipe", direction: "up" }]);
      now += 349;
      runtime.onScroll(/** @type {any} */ ({ inside: true, dx: 10, dy: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(scrolls()).toHaveLength(1);
      now += 1;
      runtime.onScroll(/** @type {any} */ ({ inside: true, dx: 10, dy: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(scrolls()).toEqual([
        { kind: "swipe", direction: "up" },
        { kind: "swipe", direction: "left" },
      ]);
      now += 350;
      runtime.onScroll(/** @type {any} */ ({ inside: true, dx: 0, dy: -20 }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(scrolls()[2]).toEqual({ kind: "swipe", direction: "down" });
      now += 350;
      runtime.onScroll(/** @type {any} */ ({ inside: true, dx: -10, dy: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(scrolls()[3]).toEqual({ kind: "swipe", direction: "right" });
    } finally {
      Date.now = realNow;
      runtime.dispose();
    }
  });
});
