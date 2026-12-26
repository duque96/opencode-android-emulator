import fs from "node:fs";
import path from "node:path";
import { AndroidError } from "./errors";

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export interface WorkspaceFile {
  /** Canonical absolute path (symlinks resolved). */
  path: string;
  /** Path relative to the workspace root, for display. */
  relativePath: string;
}

/**
 * Resolves an APK path strictly inside the workspace. Relative paths resolve
 * against the workspace root; symlinks are checked after resolution so a link
 * inside the workspace cannot point at a file outside it.
 */
export function resolveWorkspaceApk(workspaceDir: string, inputPath: string): WorkspaceFile {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new AndroidError("INVALID_ARGUMENT", "path must be a non-empty workspace-relative or absolute APK path");
  }
  const workspace = path.resolve(workspaceDir);
  const raw = inputPath.trim();
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
  if (!isPathInside(workspace, candidate)) {
    throw new AndroidError("WORKSPACE", "APK path must be inside the workspace", { path: inputPath });
  }
  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync.native(workspace);
  } catch {
    workspaceReal = workspace;
  }
  let real: string;
  try {
    real = fs.realpathSync.native(candidate);
  } catch {
    throw new AndroidError("NOT_FOUND", `APK not found: ${inputPath}`, { path: inputPath });
  }
  if (!isPathInside(workspaceReal, real)) {
    throw new AndroidError("WORKSPACE", "APK path resolves outside the workspace", { path: inputPath });
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new AndroidError("NOT_FOUND", `APK not found: ${inputPath}`, { path: inputPath });
  }
  if (!stat.isFile()) {
    throw new AndroidError("INVALID_ARGUMENT", `APK path is not a file: ${inputPath}`, { path: inputPath });
  }
  if (!real.toLowerCase().endsWith(".apk")) {
    throw new AndroidError("INVALID_ARGUMENT", `APK path must end in .apk: ${inputPath}`, { path: inputPath });
  }
  return { path: real, relativePath: path.relative(workspaceReal, real) };
}
