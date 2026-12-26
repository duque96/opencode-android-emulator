import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { resolveWorkspaceApk } from "../src/workspace";
import { AndroidError } from "../src/errors";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-ws-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("workspace APK confinement", () => {
  it("accepts relative and absolute paths inside the workspace", () => {
    const workspace = tempDir();
    const apk = path.join(workspace, "app/build/app/outputs/flutter-apk/app-debug.apk");
    fs.mkdirSync(path.dirname(apk), { recursive: true });
    fs.writeFileSync(apk, "apk");
    const relative = resolveWorkspaceApk(workspace, "app/build/app/outputs/flutter-apk/app-debug.apk");
    expect(relative.path).toBe(fs.realpathSync.native(apk));
    expect(relative.relativePath).toBe("app/build/app/outputs/flutter-apk/app-debug.apk");
    const absolute = resolveWorkspaceApk(workspace, apk);
    expect(absolute.path).toBe(relative.path);
  });

  it("rejects traversal, non-apk and symlinks escaping the workspace", () => {
    const workspace = tempDir();
    const outside = tempDir();
    const outsideApk = path.join(outside, "evil.apk");
    fs.writeFileSync(outsideApk, "apk");
    const insideApk = path.join(workspace, "app-debug.apk");
    fs.writeFileSync(insideApk, "apk");
    const link = path.join(workspace, "link.apk");
    fs.symlinkSync(outsideApk, link);
    const notApk = path.join(workspace, "notes.txt");
    fs.writeFileSync(notApk, "text");

    expect(() => resolveWorkspaceApk(workspace, "../evil.apk")).toThrowError(AndroidError);
    expect(() => resolveWorkspaceApk(workspace, outsideApk)).toThrowError(AndroidError);
    expect(() => resolveWorkspaceApk(workspace, "link.apk")).toThrowError(/outside the workspace/);
    expect(() => resolveWorkspaceApk(workspace, "notes.txt")).toThrowError(/\.apk/);
    expect(() => resolveWorkspaceApk(workspace, "missing.apk")).toThrowError(/not found/i);
    try {
      resolveWorkspaceApk(workspace, "link.apk");
    } catch (err) {
      expect((err as AndroidError).code).toBe("WORKSPACE");
    }
  });
});
