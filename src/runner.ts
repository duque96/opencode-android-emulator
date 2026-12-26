import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  stdin?: string | Uint8Array;
}

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  stdoutText: string;
  stderrText: string;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Runs a program with an explicit argument vector (never through a shell) and
 * returns its output as Buffers. Never rejects: failures are described by the
 * result so callers can format stable errors.
 */
export function run(program: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  if (options.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      code: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutText: "",
      stderrText: "",
      timedOut: false,
      aborted: true,
      error: "aborted",
    });
  }

  return new Promise<RunResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let limitExceeded = false;
    let spawnError: string | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({
        ok: false,
        code: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        stdoutText: "",
        stderrText: "",
        timedOut: false,
        aborted: false,
        error: message,
      });
      return;
    }

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);
      const error = spawnError ?? (limitExceeded ? "output limit exceeded" : aborted ? "aborted" : undefined);
      resolve({
        ok: code === 0 && !timedOut && !aborted && !limitExceeded && spawnError === undefined,
        code,
        stdout,
        stderr,
        stdoutText: stdout.toString("utf8"),
        stderrText: stderr.toString("utf8"),
        timedOut,
        aborted,
        ...(error !== undefined ? { error } : {}),
      });
    };

    const kill = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already be gone.
      }
    };

    const onAbort = (): void => {
      aborted = true;
      kill();
    };

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs);
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const onChunk = (target: "stdout" | "stderr", chunk: Buffer): void => {
      const bytes = target === "stdout" ? stdoutBytes : stderrBytes;
      if (bytes + chunk.length > maxBytes) {
        limitExceeded = true;
        kill();
        return;
      }
      if (target === "stdout") {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => onChunk("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => onChunk("stderr", chunk));

    child.on("error", (err) => {
      spawnError = err.message;
    });

    child.on("close", (code) => {
      finish(code);
    });

    if (options.stdin !== undefined) {
      try {
        child.stdin?.end(options.stdin);
      } catch {
        // Ignore: the process may have exited before stdin was written.
      }
    } else {
      child.stdin?.end();
    }
  });
}
