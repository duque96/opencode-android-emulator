import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginOptions } from "./options";

export interface ResolvedTools {
  sdkPath: string | null;
  adb: string | null;
  emulator: string | null;
  avdmanager: string | null;
  ffmpeg: string | null;
}

export function expandHome(value: string, homedir: string = os.homedir()): string {
  if (value === "~") return homedir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homedir, value.slice(2));
  return value;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function exeNames(base: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [base];
  const pathext = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const names = new Set<string>([`${base}.exe`, `${base}.cmd`, `${base}.bat`]);
  for (const ext of pathext) names.add(`${base}${ext}`);
  return [...names];
}

function findOnPath(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (rawPath.length === 0) return null;
  const names = exeNames(command, platform);
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir.length === 0) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function sdkRoots(
  options: PluginOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homedir: string,
): string[] {
  const roots: string[] = [];
  const add = (value: string | undefined): void => {
    if (value === undefined || value.trim().length === 0) return;
    const expanded = path.resolve(expandHome(value.trim(), homedir));
    if (!roots.includes(expanded)) roots.push(expanded);
  };

  add(options.sdkPath);
  add(env.ANDROID_HOME);
  add(env.ANDROID_SDK_ROOT);
  if (platform === "darwin") {
    add(path.join(homedir, "Library/Android/sdk"));
  } else if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? path.join(homedir, "AppData", "Local");
    add(path.join(local, "Android", "Sdk"));
  } else {
    add(path.join(homedir, "Android/Sdk"));
    add(path.join(homedir, "Android/sdk"));
    add(path.join(homedir, "snap/android-studio/current/android-sdk"));
  }
  return roots;
}

function firstExistingDir(roots: readonly string[]): string | null {
  for (const root of roots) {
    try {
      if (fs.statSync(root).isDirectory()) return root;
    } catch {
      // Missing or unreadable: try the next root.
    }
  }
  return null;
}

function resolveBinary(
  configured: string | undefined,
  envOverride: string | undefined,
  command: string,
  candidates: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: string,
): string | null {
  for (const explicit of [configured, envOverride]) {
    if (explicit === undefined || explicit.trim().length === 0) continue;
    const raw = expandHome(explicit.trim(), homedir);
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(raw);
    if (isExecutableFile(resolved)) return resolved;
  }
  const onPath = findOnPath(command, platform, env);
  if (onPath !== null) return onPath;
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveTools(
  options: PluginOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): ResolvedTools {
  const roots = sdkRoots(options, env, platform, homedir);
  const existing = roots.filter((root) => {
    try {
      return fs.statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
  const searchRoots = existing.length > 0 ? existing : roots;

  const adbCandidates = searchRoots.map((root) =>
    path.join(root, "platform-tools", platform === "win32" ? "adb.exe" : "adb"),
  );
  const emulatorCandidates = searchRoots.map((root) =>
    path.join(root, "emulator", platform === "win32" ? "emulator.exe" : "emulator"),
  );
  const avdmanagerCandidates = searchRoots.flatMap((root) =>
    platform === "win32"
      ? [path.join(root, "cmdline-tools", "latest", "bin", "avdmanager.bat")]
      : [
          path.join(root, "cmdline-tools", "latest", "bin", "avdmanager"),
          path.join(root, "tools", "bin", "avdmanager"),
        ],
  );

  const ffmpegCandidates =
    platform === "win32"
      ? [
          path.join(env.ProgramFiles ?? "C:\\Program Files", "ffmpeg", "bin", "ffmpeg.exe"),
          path.join(env.LOCALAPPDATA ?? path.join(homedir, "AppData", "Local"), "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        ]
      : ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];

  return {
    sdkPath: firstExistingDir(roots),
    adb: resolveBinary(
      options.adbPath,
      env.ADB_PATH,
      "adb",
      adbCandidates,
      platform,
      env,
      homedir,
    ),
    emulator: resolveBinary(
      options.emulatorPath,
      env.EMULATOR_PATH,
      "emulator",
      emulatorCandidates,
      platform,
      env,
      homedir,
    ),
    avdmanager: resolveBinary(
      options.avdmanagerPath,
      env.AVDMANAGER_PATH,
      "avdmanager",
      avdmanagerCandidates,
      platform,
      env,
      homedir,
    ),
    ffmpeg: resolveBinary(
      options.ffmpegPath,
      env.FFMPEG_PATH,
      "ffmpeg",
      ffmpegCandidates,
      platform,
      env,
      homedir,
    ),
  };
}
