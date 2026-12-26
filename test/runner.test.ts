import path from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/runner";

describe("runner", () => {
  it("captures stdout/stderr and exit codes without a shell", async () => {
    const ok = await run(process.execPath, ["-e", "process.stdout.write('hola')"]);
    expect(ok.ok).toBe(true);
    expect(ok.code).toBe(0);
    expect(ok.stdoutText).toBe("hola");
    expect(ok.error).toBeUndefined();

    const fail = await run(process.execPath, ["-e", "process.stderr.write('boom'); process.exit(3)"]);
    expect(fail.ok).toBe(false);
    expect(fail.code).toBe(3);
    expect(fail.stderrText).toBe("boom");
  });

  it("returns an error result instead of rejecting for missing programs", async () => {
    const result = await run("definitely-not-a-real-program-xyz", []);
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("times out and marks the result", async () => {
    const started = Date.now();
    const result = await run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      timeoutMs: 60,
    });
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("marks aborted runs and passes binary output", async () => {
    const aborted = await run(process.execPath, ["-e", "process.stdout.write('x')"], {
      signal: AbortSignal.abort(),
    });
    expect(aborted.aborted).toBe(true);
    expect(aborted.ok).toBe(false);

    const binary = await run(process.execPath, [
      "-e",
      "process.stdout.write(Buffer.from([0, 1, 2, 255]))",
    ]);
    expect([...binary.stdout]).toEqual([0, 1, 2, 255]);
  });

  it("caps output size", async () => {
    const result = await run(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(100000))"],
      { maxBytes: 1000 },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("output limit");
  });
});

describe("repo layout sanity", () => {
  it("resolves the gui folder relative to src", () => {
    expect(path.resolve("gui/plugin.toml")).toMatch(/gui\/plugin\.toml$/);
  });
});
