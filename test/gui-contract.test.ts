import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relative: string): string {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function loadCjs(relative: string): any {
  const code = fs.readFileSync(path.join(root, relative), "utf8");
  const module = { exports: {} };
  const localRequire = (id: string): never => {
    throw new Error(`unexpected require(${JSON.stringify(id)}) in ${relative}`);
  };
  new Function("module", "exports", "require", code)(module, module.exports, localRequire);
  return module.exports;
}

describe("GUI manifest and package layout", () => {
  const toml = read("gui/plugin.toml");
  const field = (name: string): string | undefined => {
    const match = new RegExp(`^${name}\\s*=\\s*(.+)$`, "m").exec(toml);
    return match ? match[1].trim() : undefined;
  };

  it("declares a valid manifest with minimal capabilities", () => {
    expect(field("id")).toBe('"android-emulator"');
    expect(field("contract")).toMatch(/^"1\.\d+"$/);
    expect(field("version")).toMatch(/^"\d+\.\d+\.\d+"$/);
    expect(field("entry")).toBe('"init.js"');
    expect(field("license")).toBe('"MIT"');
    expect(field("capabilities")).toBe('["process", "server-rpc"]');
    expect(fs.existsSync(path.join(root, "gui", "init.js"))).toBe(true);
    const id = field("id")?.replaceAll('"', "");
    expect(id).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  });

  it("wires the panel action event between the server tool and the GUI window", () => {
    const rpc = read("src/rpc.ts");
    const init = read("gui/init.js");
    const tools = read("src/tools.ts");
    expect(rpc).toContain("panel: {");
    expect(init).toContain("rpc.android-emulator.panel");
    expect(init).toContain('Layout.OpenPanel("android"');
    expect(tools).toContain('name: "panel"');
  });

  it("uses the same RPC id on the server, the GUI and the manifest", () => {
    const serverRpc = read("src/rpc.ts");
    const guiRpc = read("gui/rpc.js");
    expect(serverRpc).toContain('id: "android-emulator"');
    expect(guiRpc).toContain('RPC_ID = "android-emulator"');
    expect(field("id")).toBe('"android-emulator"');
  });

  it("references icons and locale catalogs that exist and match", () => {
    const panel = read("gui/panel.js");
    const iconRefs = new Set(
      [...panel.matchAll(/icon:\s*"([a-z0-9-]+)"/g)].map((match) => match[1]),
    );
    for (const icon of ["device", "refresh", "back", "home", "recents"]) iconRefs.add(icon);
    for (const icon of iconRefs) {
      const file = path.join(root, "gui", "icons", `${icon}.svg`);
      expect(fs.existsSync(file), `missing icon ${icon}.svg`).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toContain("<svg");
    }
    const en = JSON.parse(read("gui/locales/en.json")) as Record<string, string>;
    expect(Object.keys(en).length).toBeGreaterThan(0);
    for (const key of Object.keys(en)) {
      expect(en[key].length).toBeGreaterThan(0);
    }
  });

  it("ships only host-loadable files under the 2 MiB cap", () => {
    const allowed = new Set([".toml", ".js", ".jsx", ".ts", ".tsx", ".json", ".html", ".css", ".wgsl", ".svg"]);
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };
    for (const file of walk(path.join(root, "gui"))) {
      expect(allowed.has(path.extname(file)), `unexpected file ${file}`).toBe(true);
      expect(fs.statSync(file).size).toBeLessThan(2 * 1024 * 1024);
    }
  });

  it("exports existing entrypoints and ships its skill", () => {
    const pkg = JSON.parse(read("package.json")) as {
      type: string;
      exports: Record<string, string>;
      files: string[];
    };
    expect(pkg.type).toBe("module");
    for (const target of Object.values(pkg.exports)) {
      expect(fs.existsSync(path.join(root, target)), `missing export target ${target}`).toBe(true);
    }
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    for (const entry of pkg.files) {
      expect(fs.existsSync(path.join(root, entry)), `missing published file ${entry}`).toBe(true);
    }
    const skill = read("skills/android-emulator/SKILL.md");
    expect(skill).toMatch(/^---\nname: android-emulator\n/);
    expect(skill).toContain("android_snapshot");
    expect(skill).toContain("Semantics(identifier:)");
  });
});

describe("GUI helper modules", () => {
  it("resolves GUI options with defaults and clamps", () => {
    const { resolveGuiOptions } = loadCjs("gui/options.js") as {
      resolveGuiOptions: (raw: unknown) => { streamPollMs: number; captureTimeoutMs: number };
    };
    const expected = {
      streamPollMs: 500,
      captureTimeoutMs: 10_000,
      streamMode: "auto",
      streamWidth: 540,
      streamFps: 30,
      streamJpegQuality: 5,
    };
    expect(resolveGuiOptions(undefined)).toEqual(expected);
    expect(resolveGuiOptions({ streamPollMs: 5, captureTimeoutMs: 9_999_999 })).toEqual({
      ...expected,
      streamPollMs: 150,
      captureTimeoutMs: 600_000,
    });
    expect(resolveGuiOptions({ streamPollMs: "x" })).toEqual(expected);
    expect(
      resolveGuiOptions({
        streamMode: "mjpeg",
        streamWidth: 541,
        streamFps: 99,
        streamJpegQuality: 1,
      }),
    ).toEqual({
      ...expected,
      streamMode: "mjpeg",
      streamWidth: 540,
      streamFps: 30,
      streamJpegQuality: 2,
    });
  });

  it("unwraps RPC success bodies and surfaces Android errors", async () => {
    const { createRpc } = loadCjs("gui/rpc.js") as {
      createRpc: (server: unknown) => {
        call: (method: string, input: Record<string, unknown>) => Promise<any>;
      };
    };
    const direct = createRpc({
      RpcAsync: async () => ({ ok: true, status: 200, json: { sessionID: "s1", device: null } }),
    });
    await expect(direct.call("state", { sessionID: "s1" })).resolves.toEqual({
      sessionID: "s1",
      device: null,
    });
    const wrapped = createRpc({
      RpcAsync: async () => ({ ok: true, status: 200, json: { output: { value: 2 } } }),
    });
    await expect(wrapped.call("state", {})).resolves.toEqual({ value: 2 });
    const failing = createRpc({
      RpcAsync: async () => ({
        ok: false,
        status: 409,
        json: {
          error: {
            type: "android_error",
            message: "Device busy",
            data: { code: "DEVICE_BUSY" },
          },
        },
      }),
    });
    await expect(failing.call("attach", {})).rejects.toMatchObject({
      message: "Device busy",
      code: "DEVICE_BUSY",
    });
  });

  it("parses PNG sizes from the stream helper", () => {
    const { pngSize } = loadCjs("gui/stream.js") as {
      pngSize: (bytes: Uint8Array) => { width: number; height: number } | null;
    };
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    view.setUint32(16, 1080, false);
    view.setUint32(20, 2400, false);
    expect(pngSize(png)).toEqual({ width: 1080, height: 2400 });
    expect(pngSize(new Uint8Array(24))).toBeNull();
  });
});
