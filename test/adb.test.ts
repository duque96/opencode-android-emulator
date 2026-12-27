import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AdbClient,
  encodeInputText,
  parseAdbDevices,
  posixQuote,
  validateAsciiText,
} from "../src/adb";
import { AndroidError } from "../src/errors";

describe("adb parsing and quoting", () => {
  it("parses adb devices -l output and ignores daemon chatter", () => {
    const output = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1",
      "R58M123456A            unauthorized usb:1-3 transport_id:2",
      "192.0.2.50:5555      offline transport_id:3",
      "",
    ].join("\n");
    const devices = parseAdbDevices(output);
    expect(devices).toHaveLength(3);
    expect(devices[0]).toMatchObject({
      serial: "emulator-5554",
      state: "device",
      attributes: {
        product: "sdk_gphone64_arm64",
        model: "sdk_gphone64_arm64",
        device: "emu64a",
        transport_id: "1",
      },
    });
    expect(devices[1]).toMatchObject({ serial: "R58M123456A", state: "unauthorized" });
    expect(devices[2]).toMatchObject({ serial: "192.0.2.50:5555", state: "offline" });
  });

  it("quotes POSIX shell tokens safely", () => {
    expect(posixQuote("abc")).toBe("'abc'");
    expect(posixQuote("")).toBe("''");
    expect(posixQuote("a b")).toBe("'a b'");
    expect(posixQuote("it's")).toBe("'it'\\''s'");
    expect(posixQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
  });

  it("sends exec-out tokens as a single POSIX-quoted device command", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-adb-"));
    try {
      const script = path.join(dir, "fake-adb.sh");
      fs.writeFileSync(script, '#!/bin/sh\nfor last; do :; done\nprintf "%s" "$last"\n', {
        mode: 0o755,
      });
      fs.chmodSync(script, 0o755);
      const client = new AdbClient(script, 5_000);
      const tokens = ["sh", "-c", "cat '/sdcard/a b.xml'; rm -f '/sdcard/a b.xml'"];
      const out = await client.execOut("emulator-5554", tokens);
      expect(out.toString("utf8")).toBe(tokens.map(posixQuote).join(" "));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns trailing logcat lines and applies case-insensitive filtering", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-android-emulator-logcat-"));
    try {
      const script = path.join(dir, "fake-adb.sh");
      fs.writeFileSync(script, "#!/bin/sh\nprintf 'alpha\\nbeta\\nGamma\\n'\n", { mode: 0o755 });
      fs.chmodSync(script, 0o755);
      const client = new AdbClient(script, 5_000);
      await expect(client.logcat("emulator-5554", 2, undefined)).resolves.toEqual({
        lines: ["beta", "Gamma"],
        total: 3,
        serial: "emulator-5554",
      });
      await expect(client.logcat("emulator-5554", 100, "GAM")).resolves.toEqual({
        lines: ["Gamma"],
        total: 1,
        serial: "emulator-5554",
      });
      await expect(client.logcat("emulator-5554", 0, undefined)).resolves.toEqual({
        lines: ["Gamma"],
        total: 3,
        serial: "emulator-5554",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encodes spaces for input text and rejects non-ASCII", () => {
    expect(encodeInputText("hello world")).toBe("hello%sworld");
    expect(() => validateAsciiText("hello world")).not.toThrow();
    expect(() => validateAsciiText("line 1\nline 2")).not.toThrow();
    expect(() => validateAsciiText("")).toThrowError(AndroidError);
    try {
      validateAsciiText("caf\u00e9");
    } catch (err) {
      expect((err as AndroidError).code).toBe("UNSUPPORTED");
      expect((err as AndroidError).details).toEqual({ unsupported: "\u00e9" });
    }
    try {
      validateAsciiText("a\tb");
    } catch (err) {
      expect((err as AndroidError).code).toBe("UNSUPPORTED");
    }
  });
});
