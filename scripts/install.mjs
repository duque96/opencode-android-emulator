#!/usr/bin/env node
// Dependency-free installer for opencode-android-emulator.
// Registers this clone in the global OpenCode config, preserving JSONC comments
// outside the plugins array and unrelated settings, and checks the toolchain.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyPluginConfig, defaultConfigPath, pluginOptionsForRepo } from "./lib/plugin-config.mjs";

const HELP = `opencode-android-emulator installer

Usage:
  npm run setup
  npm run setup -- [flags]

Flags:
  --config <path>       OpenCode config file (default: $XDG_CONFIG_HOME/opencode/opencode.jsonc
                        or ~/.config/opencode/opencode.jsonc; existing .json is reused)
  --avd <name>          Set options.defaultAvd (e.g. Pixel_8)
  --option key=value    Set any plugin option; repeatable. Values are parsed as JSON when possible.
                        Examples: --option streamWidth=720 --option gpu=host --option streamFps=30
  --dry-run             Show what would change without writing files or installing dependencies
  --uninstall, --remove Remove this repository from the plugins list
  --no-deps             Skip installing the @opencode/plugin runtime dependency with npm
  -h, --help            Show this help

Examples:
  npm run setup
  npm run setup -- --avd Pixel_8 --option streamWidth=720
  npm run setup -- --dry-run
  npm run setup -- --uninstall
`;

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function applyOption(options, spec) {
  const index = spec.indexOf("=");
  if (index <= 0) throw new Error(`Invalid --option ${JSON.stringify(spec)}; expected key=value`);
  const key = spec.slice(0, index).trim();
  const raw = spec.slice(index + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`Invalid option key ${JSON.stringify(key)}`);
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    value = raw;
  }
  options[key] = value;
}

function parseArgs(argv) {
  const args = {
    action: "install",
    config: undefined,
    options: {},
    dryRun: false,
    noDeps: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--uninstall" || arg === "--remove") {
      args.action = "uninstall";
    } else if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg === "--no-deps") {
      args.noDeps = true;
    } else if (arg === "--avd") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--avd requires an AVD name");
      args.options.defaultAvd = value;
      i += 1;
    } else if (arg.startsWith("--avd=")) {
      const value = arg.slice("--avd=".length);
      if (value === "") throw new Error("--avd requires an AVD name");
      args.options.defaultAvd = value;
    } else if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--config requires a file path");
      args.config = value;
      i += 1;
    } else if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value === "") throw new Error("--config requires a file path");
      args.config = value;
    } else if (arg === "--option") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--option requires key=value");
      applyOption(args.options, value);
      i += 1;
    } else if (arg.startsWith("--option=")) {
      applyOption(args.options, arg.slice("--option=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (args.action === "uninstall" && Object.keys(args.options).length > 0) {
    throw new Error("--uninstall cannot be combined with --avd or --option");
  }
  return args;
}

function expandHome(value, homedir) {
  if (value === "~") return homedir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homedir, value.slice(2));
  return value;
}

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(command, { env, platform }) {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (pathValue === "") return null;
  const names =
    platform === "win32"
      ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command]
      : [command];
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === "") continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function findTool({ configured, envOverride, command, candidates, env, homedir, platform }) {
  for (const explicit of [configured, envOverride]) {
    if (explicit === undefined || explicit === "") continue;
    const expanded = expandHome(explicit, homedir);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(expanded);
    if (isExecutableFile(resolved)) return resolved;
  }
  return findOnPath(command, { env, platform }) ?? candidates.find(isExecutableFile) ?? null;
}

function detectTools({ env, homedir, platform, options = {} }) {
  const exe = platform === "win32" ? ".exe" : "";
  const roots = [];
  const addRoot = (value) => {
    if (typeof value !== "string" || value.trim() === "") return;
    const expanded = expandHome(value.trim(), homedir);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(expanded);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  addRoot(options.sdkPath);
  addRoot(env.ANDROID_HOME);
  addRoot(env.ANDROID_SDK_ROOT);
  if (platform === "win32") {
    addRoot(path.join(env.LOCALAPPDATA ?? path.join(homedir, "AppData", "Local"), "Android", "Sdk"));
  } else if (platform === "darwin") {
    addRoot(path.join(homedir, "Library/Android/sdk"));
  } else {
    addRoot(path.join(homedir, "Android/Sdk"));
    addRoot(path.join(homedir, "Android/sdk"));
    addRoot(path.join(homedir, "snap/android-studio/current/android-sdk"));
  }
  const adbCandidates = roots.map((root) => path.join(root, "platform-tools", `adb${exe}`));
  const emulatorCandidates = roots.map((root) => path.join(root, "emulator", `emulator${exe}`));
  const avdmanagerCandidates = roots.flatMap((root) => {
    const suffix = platform === "win32" ? "avdmanager.bat" : "avdmanager";
    return [
      path.join(root, "cmdline-tools", "latest", "bin", suffix),
      path.join(root, "tools", "bin", suffix),
    ];
  });
  const ffmpegCandidates =
    platform === "win32"
      ? [
          path.join(env.ProgramFiles ?? "C:\\Program Files", "ffmpeg", "bin", "ffmpeg.exe"),
          path.join(env.LOCALAPPDATA ?? path.join(homedir, "AppData", "Local"), "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        ]
      : ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
  return {
    adb: findTool({
      configured: options.adbPath,
      envOverride: env.ADB_PATH,
      command: "adb",
      candidates: adbCandidates,
      env,
      homedir,
      platform,
    }),
    emulator: findTool({
      configured: options.emulatorPath,
      envOverride: env.EMULATOR_PATH,
      command: "emulator",
      candidates: emulatorCandidates,
      env,
      homedir,
      platform,
    }),
    avdmanager: findTool({
      configured: options.avdmanagerPath,
      envOverride: env.AVDMANAGER_PATH,
      command: "avdmanager",
      candidates: avdmanagerCandidates,
      env,
      homedir,
      platform,
    }),
    ffmpeg: findTool({
      configured: options.ffmpegPath,
      envOverride: env.FFMPEG_PATH,
      command: "ffmpeg",
      candidates: ffmpegCandidates,
      env,
      homedir,
      platform,
    }),
  };
}

function listAvds(emulator) {
  if (emulator === null) return [];
  const result = spawnSync(emulator, ["-list-avds"], { encoding: "utf8", timeout: 5_000 });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z0-9_.-]+$/.test(line));
}

function ensureRuntimeDeps({ repoRoot, dryRun, noDeps, env, platform }) {
  if (dryRun) {
    process.stdout.write("Dependencies: skipped in dry-run mode.\n");
    return;
  }
  const marker = path.join(repoRoot, "node_modules", "@opencode", "plugin");
  if (fs.existsSync(marker)) {
    process.stdout.write("Dependencies: @opencode/plugin is installed.\n");
    return;
  }
  if (noDeps) {
    process.stdout.write(
      "Warning: @opencode/plugin is not installed (--no-deps). Run `npm install --omit=dev` in the repo if the plugin does not load.\n",
    );
    return;
  }
  process.stdout.write("Dependencies: installing @opencode/plugin (npm install --omit=dev)...\n");
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(
    npm,
    ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: repoRoot, stdio: "inherit", env, shell: platform === "win32" },
  );
  if (result.error || result.status !== 0) {
    process.stdout.write(
      "Warning: could not install @opencode/plugin automatically. Run `npm install --omit=dev` in the repo if the plugin does not load.\n",
    );
  }
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function resolveWriteTarget(configPath) {
  try {
    if (fs.lstatSync(configPath).isSymbolicLink()) {
      try {
        return fs.realpathSync(configPath);
      } catch {
        return path.resolve(path.dirname(configPath), fs.readlinkSync(configPath));
      }
    }
  } catch {
    // Missing file or broken path: write to configPath itself.
  }
  return configPath;
}

function writeConfigAtomically(targetPath, text) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let mode;
  try {
    mode = fs.statSync(targetPath).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const temp = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}`,
  );
  try {
    fs.writeFileSync(temp, text, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) fs.chmodSync(temp, mode);
    fs.renameSync(temp, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Temp file may not have been created.
    }
    throw err;
  }
}

function readConfig(configPath) {
  try {
    return { exists: true, text: fs.readFileSync(configPath, "utf8") };
  } catch (err) {
    if (err !== null && typeof err === "object" && err.code === "ENOENT") {
      return { exists: false, text: "" };
    }
    throw err;
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(`${err instanceof Error ? err.message : String(err)}\n\nRun with --help for usage.`);
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const env = process.env;
  const homedir = os.homedir();
  const platform = process.platform;
  let repoRoot;
  try {
    repoRoot = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  } catch {
    repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  }
  const configPath =
    args.config !== undefined
      ? path.resolve(expandHome(args.config, homedir))
      : defaultConfigPath(env, homedir);
  const configDir = path.dirname(configPath);
  const label = args.action === "uninstall" ? "Uninstall" : "Install";
  process.stdout.write(`${label} opencode-android-emulator\n`);
  process.stdout.write(`  repo:   ${repoRoot}\n`);
  process.stdout.write(`  config: ${configPath}\n`);

  let current;
  try {
    current = readConfig(configPath);
  } catch (err) {
    fail(`Could not read ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (args.action === "uninstall" && !current.exists) {
    process.stdout.write(`\nNot installed: ${configPath} does not exist.\n`);
    return;
  }
  const baseText =
    !args.dryRun && current.exists
      ? current.text
      : current.text.trim() === ""
        ? '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
        : current.text;
  let plan;
  try {
    plan = applyPluginConfig(baseText, {
      action: args.action,
      repoRoot,
      configDir,
      options: args.options,
    });
  } catch (err) {
    fail(
      `Could not update ${configPath}: ${err instanceof Error ? err.message : String(err)}\n` +
        "Nothing was written. Check that the file is valid JSONC and that \"plugins\" is an array.",
    );
  }

  if (!plan.changed) {
    if (args.action === "uninstall") {
      process.stdout.write("\nThis repository is not configured in the plugins list; nothing to remove.\n");
    } else {
      process.stdout.write("\nAlready configured; no changes were needed.\n");
    }
  } else {
    const prettyPlugins = JSON.stringify(plan.plugins, null, 2)
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    process.stdout.write(
      `\n${args.action === "uninstall" ? "Removing" : "Registering"} plugin entry:\n${prettyPlugins}\n`,
    );
    if (args.dryRun) {
      process.stdout.write("\nDry run: no files were changed.\n");
    } else {
      try {
        let backupPath;
        if (current.exists) {
          const stamp = timestamp();
          backupPath = `${configPath}.bak-${stamp}`;
          let suffix = 1;
          while (fs.existsSync(backupPath)) {
            backupPath = `${configPath}.bak-${stamp}-${suffix}`;
            suffix += 1;
          }
          fs.copyFileSync(configPath, backupPath);
        }
        const targetPath = resolveWriteTarget(configPath);
        writeConfigAtomically(targetPath, plan.text);
        process.stdout.write(
          targetPath === configPath
            ? `\nUpdated ${configPath}\n`
            : `\nUpdated ${configPath} -> ${targetPath}\n`,
        );
        if (backupPath !== undefined) process.stdout.write(`Backup: ${backupPath}\n`);
      } catch (err) {
        fail(`Could not write ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (args.action === "install") {
    process.stdout.write("\n");
    ensureRuntimeDeps({ repoRoot, dryRun: args.dryRun, noDeps: args.noDeps, env, platform });
  }

  if (args.dryRun) return;

  const configuredOptions =
    args.action === "install" ? pluginOptionsForRepo(plan.plugins, { repoRoot, configDir }) : {};
  const tools = detectTools({ env, homedir, platform, options: configuredOptions });
  const avds = listAvds(tools.emulator);
  process.stdout.write("\nEnvironment check:\n");
  process.stdout.write(`  node:      ${process.version}\n`);
  process.stdout.write(`  adb:       ${tools.adb ?? "not found"}\n`);
  process.stdout.write(`  emulator:  ${tools.emulator ?? "not found"}\n`);
  process.stdout.write(`  avdmanager: ${tools.avdmanager ?? "not found"}\n`);
  process.stdout.write(
    `  ffmpeg:    ${tools.ffmpeg ?? "not found (smooth MJPEG stream unavailable; panel falls back to screencap)"}\n`,
  );
  if (avds.length > 0) {
    process.stdout.write(`  AVDs:      ${avds.join(", ")}\n`);
  } else {
    process.stdout.write("  AVDs:      none detected\n");
  }
  if (args.action === "install") {
    const chatty = [];
    if (tools.adb === null) chatty.push("install Android platform-tools or set options.sdkPath/adbPath");
    if (tools.emulator === null) chatty.push("install the Android Emulator package if you want the plugin to boot AVDs");
    if (tools.ffmpeg === null) chatty.push("install ffmpeg for the smooth 30 fps stream");
    if (chatty.length > 0) {
      process.stdout.write("\nTips:\n");
      for (const line of chatty) process.stdout.write(`  - ${line}\n`);
    }
    if (avds.length === 1 && args.options.defaultAvd === undefined) {
      process.stdout.write(`\nTip: only one AVD was detected (${avds[0]}). The plugin can boot it automatically; pass --avd ${avds[0]} to pin it as default.\n`);
    }
  }
  if (args.action === "install") {
    process.stdout.write(
      "\nNext steps:\n" +
        "  1. OpenCode reloads config changes automatically (use /reload if needed).\n" +
        "  2. On first load, approve the plugin capabilities (process and server-rpc) in OpenCode Desktop.\n" +
        "  3. Open a session and run /android (or Mod+Alt+A), or ask the agent to call android_panel.\n",
    );
  }
}

main();
