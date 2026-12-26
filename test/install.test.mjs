import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseJsonc, setTopLevelProperty } from "../scripts/lib/jsonc.mjs";

const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const script = path.join(root, "scripts", "install.mjs");
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-install-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("JSONC editor helpers", () => {
  it("parses comments, trailing commas, BOM and URLs in strings", () => {
    const text = `\uFEFF{\n  // line comment\n  "url": "https://example.com/a//b",\n  "list": [1, 2,], /* block\ncomment */\n}\n`;
    expect(parseJsonc(text)).toEqual({ url: "https://example.com/a//b", list: [1, 2] });
  });

  it("replaces a property value while preserving surrounding comments", () => {
    const text = `{\n  // top\n  "model": "x/y", // inline\n  "plugins": [\n    "old"\n  ],\n  /* tail */\n}\n`;
    const next = setTopLevelProperty(text, "plugins", ["new", { package: "/p" }]);
    expect(next).toContain("// top");
    expect(next).toContain("// inline");
    expect(next).toContain("/* tail */");
    expect(parseJsonc(next)).toMatchObject({
      model: "x/y",
      plugins: ["new", { package: "/p" }],
    });
  });

  it("inserts a missing property before the closing brace with or without a trailing comma", () => {
    const plain = `{\n  "model": "x/y"\n}\n`;
    const plainNext = setTopLevelProperty(plain, "plugins", ["/p"]);
    expect(parseJsonc(plainNext)).toEqual({ model: "x/y", plugins: ["/p"] });
    expect(plainNext).toContain('  "plugins": [\n    "/p"\n  ]\n}');
    const trailing = `{\n  "model": "x/y",\n}\n`;
    expect(parseJsonc(setTopLevelProperty(trailing, "plugins", ["/p"]))).toEqual({
      model: "x/y",
      plugins: ["/p"],
    });
    expect(parseJsonc(setTopLevelProperty("{}\n", "plugins", ["/p"]))).toEqual({ plugins: ["/p"] });
  });
});

describe("installer CLI", () => {
  it("registers the repo in a commented config, preserves settings and creates a backup", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.jsonc");
    const original = `{
  // keep this comment
  "$schema": "https://opencode.ai/config.json",
  "model": "provider/model", // model comment
  "plugins": [
    "some-existing-plugin"
  ],
  /* trailing comment */
}
`;
    fs.writeFileSync(config, original);
    const result = run([
      "--config",
      config,
      "--no-deps",
      "--avd",
      "Pixel_8",
      "--option",
      "streamWidth=720",
      "--option",
      "streamFps=30",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`config: ${config}`);
    expect(result.stdout).toContain("Updated");
    expect(result.stdout).toContain("Next steps");
    expect(result.stderr).toBe("");
    const written = fs.readFileSync(config, "utf8");
    expect(written).toContain("// keep this comment");
    expect(written).toContain("// model comment");
    expect(written).toContain("/* trailing comment */");
    const parsed = parseJsonc(written);
    expect(parsed.$schema).toBe("https://opencode.ai/config.json");
    expect(parsed.model).toBe("provider/model");
    expect(parsed.plugins).toHaveLength(2);
    expect(parsed.plugins[0]).toBe("some-existing-plugin");
    expect(parsed.plugins[1]).toEqual({
      package: root,
      options: { defaultAvd: "Pixel_8", streamWidth: 720, streamFps: 30 },
    });
    const backups = fs.readdirSync(dir).filter((name) => name.startsWith("opencode.jsonc.bak-"));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups[0]), "utf8")).toBe(original);
  });

  it("is idempotent and merges new options without dropping existing ones", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.json");
    fs.writeFileSync(config, `${JSON.stringify({ plugins: [root] }, null, 2)}\n`);
    const first = run(["--config", config, "--no-deps", "--avd", "Pixel_8"]);
    expect(first.status, first.stderr).toBe(0);
    expect(parseJsonc(fs.readFileSync(config, "utf8")).plugins).toEqual([
      { package: root, options: { defaultAvd: "Pixel_8" } },
    ]);
    const backupsAfterFirst = fs.readdirSync(dir).filter((name) => name.includes(".bak-")).length;
    const second = run(["--config", config, "--no-deps", "--avd", "Pixel_8"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Already configured");
    expect(fs.readdirSync(dir).filter((name) => name.includes(".bak-")).length).toBe(backupsAfterFirst);
    const third = run(["--config", config, "--no-deps", "--option", "streamWidth=720"]);
    expect(third.status, third.stderr).toBe(0);
    expect(parseJsonc(fs.readFileSync(config, "utf8")).plugins).toEqual([
      { package: root, options: { defaultAvd: "Pixel_8", streamWidth: 720 } },
    ]);
  });

  it("creates a new config under XDG_CONFIG_HOME when none exists", () => {
    const home = tempDir();
    const xdg = path.join(home, "xdg");
    const result = run(["--no-deps"], {
      env: { HOME: home, XDG_CONFIG_HOME: xdg },
    });
    expect(result.status, result.stderr).toBe(0);
    const config = path.join(xdg, "opencode", "opencode.jsonc");
    expect(fs.existsSync(config)).toBe(true);
    const parsed = parseJsonc(fs.readFileSync(config, "utf8"));
    expect(parsed.$schema).toBe("https://opencode.ai/config.json");
    expect(parsed.plugins).toEqual([root]);
  });

  it("supports dry-run without writing files", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.jsonc");
    const original = `{\n  "plugins": ["other"]\n}\n`;
    fs.writeFileSync(config, original);
    const result = run(["--config", config, "--dry-run", "--option", "streamWidth=720"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Dry run: no files were changed");
    expect(result.stdout).not.toContain("Environment check");
    expect(fs.readFileSync(config, "utf8")).toBe(original);
    expect(fs.readdirSync(dir)).toEqual(["opencode.jsonc"]);
  });

  it("uninstalls only this repo entry and keeps comments and other plugins", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.jsonc");
    fs.writeFileSync(
      config,
      `{\n  // comment\n  "plugins": [\n    "other",\n    { "package": ${JSON.stringify(root)}, "options": { "gpu": "host" } }\n  ]\n}\n`,
    );
    const result = run(["--config", config, "--uninstall", "--no-deps"]);
    expect(result.status, result.stderr).toBe(0);
    const parsed = parseJsonc(fs.readFileSync(config, "utf8"));
    expect(parsed.plugins).toEqual(["other"]);
    expect(fs.readFileSync(config, "utf8")).toContain("// comment");
    const second = run(["--config", config, "--uninstall", "--no-deps"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("not configured");
  });

  it("keeps restrictive permissions and updates symlink targets instead of replacing the link", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.jsonc");
    fs.writeFileSync(config, `{\n  "plugins": []\n}\n`, { mode: 0o600 });
    fs.chmodSync(config, 0o600);
    const direct = run(["--config", config, "--no-deps", "--option", "gpu=host"]);
    expect(direct.status, direct.stderr).toBe(0);
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);

    const target = path.join(dir, "dotfiles-opencode.jsonc");
    fs.writeFileSync(target, `{\n  "plugins": []\n}\n`, { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    const link = path.join(dir, "opencode-link.jsonc");
    fs.symlinkSync(target, link);
    const linked = run(["--config", link, "--no-deps", "--option", "streamWidth=720"]);
    expect(linked.status, linked.stderr).toBe(0);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(parseJsonc(fs.readFileSync(target, "utf8")).plugins).toEqual([
      { package: root, options: { streamWidth: 720 } },
    ]);
    expect(linked.stdout).toContain(`Updated ${link} -> ${fs.realpathSync(target)}`);
  });

  it("matches relative and file:// plugin entries and rejects a non-array plugins field", () => {
    const inner = fs.mkdtempSync(path.join(root, "test", ".install-relative-"));
    tempDirs.push(inner);
    const relativeConfig = path.join(inner, "opencode.jsonc");
    fs.writeFileSync(relativeConfig, `{\n  "plugins": ["../.."]\n}\n`);
    const relative = run(["--config", relativeConfig, "--no-deps", "--option", "gpu=host"]);
    expect(relative.status, relative.stderr).toBe(0);
    expect(parseJsonc(fs.readFileSync(relativeConfig, "utf8")).plugins).toEqual([
      { package: root, options: { gpu: "host" } },
    ]);

    const dir = tempDir();
    const fileConfig = path.join(dir, "opencode.jsonc");
    fs.writeFileSync(fileConfig, `${JSON.stringify({ plugins: [pathToFileURL(root).href] }, null, 2)}\n`);
    const viaFileUrl = run(["--config", fileConfig, "--no-deps", "--option", "streamWidth=720"]);
    expect(viaFileUrl.status, viaFileUrl.stderr).toBe(0);
    expect(parseJsonc(fs.readFileSync(fileConfig, "utf8")).plugins).toEqual([
      { package: root, options: { streamWidth: 720 } },
    ]);

    const brokenConfig = path.join(dir, "broken.jsonc");
    fs.writeFileSync(brokenConfig, `{\n  "plugins": {}\n}\n`);
    const bad = run(["--config", brokenConfig, "--no-deps"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("must be an array");
    expect(fs.readFileSync(brokenConfig, "utf8")).toBe(`{\n  "plugins": {}\n}\n`);
  });

  it("uses the configured sdkPath/adbPath options in the environment check", () => {
    const dir = tempDir();
    const sdk = path.join(dir, "sdk");
    const adb = path.join(sdk, "platform-tools", "adb");
    fs.mkdirSync(path.dirname(adb), { recursive: true });
    fs.writeFileSync(adb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(adb, 0o755);
    const config = path.join(dir, "opencode.jsonc");
    fs.writeFileSync(config, `{\n  "plugins": []\n}\n`);
    const result = run(["--config", config, "--no-deps", "--option", `sdkPath=${sdk}`, "--option", `adbPath=${adb}`]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`adb:       ${adb}`);
    expect(result.stdout).not.toContain("adb:       not found");
  });

  it("refuses to overwrite invalid configs and explains invalid arguments", () => {
    const dir = tempDir();
    const config = path.join(dir, "opencode.jsonc");
    const broken = `{ "plugins": [ }`;
    fs.writeFileSync(config, broken);
    const bad = run(["--config", config, "--no-deps"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("Could not update");
    expect(fs.readFileSync(config, "utf8")).toBe(broken);
    expect(run(["--unknown"]).status).toBe(1);
    expect(run(["--config", config, "--uninstall", "--avd", "Pixel_8"]).status).toBe(1);
    expect(run(["--option", "nope"]).status).toBe(1);
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--option key=value");
    expect(help.stdout).toContain("--uninstall");
  });
});
