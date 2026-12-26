import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { AndroidRpc } from "./rpc";
import { AndroidError, asAndroidError } from "./errors";
import { resolveOptions } from "./options";
import { DeviceService } from "./service";
import { registerAndroidTools } from "./tools";
import type { AttachRequest } from "./types";

const SKILL_ID = "android-emulator";
const SKILL_DESCRIPTION =
  "Develop, run and verify Android apps on an emulator or device with the Android Emulator panel and android_* tools. Use when building or testing an Android/Flutter app, inspecting the UI tree, tapping or typing, installing an APK, diagnosing crashes with logcat, or booting an AVD.";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requireSessionID(rec: Record<string, unknown>): string {
  const value = rec["sessionID"];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("sessionID is required");
  }
  return value;
}

function optString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optBool(rec: Record<string, unknown>, key: string): boolean | undefined {
  const value = rec[key];
  return typeof value === "boolean" ? value : undefined;
}

async function handleRpc<T>(
  fn: () => Promise<T> | T,
  context: {
    error: (
      type: "android_error",
      message: string,
      data: { code: string; message: string; details?: Record<string, unknown> },
    ) => unknown;
  },
): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    const android = asAndroidError(err);
    return context.error("android_error", android.message, android.toJSON());
  }
}

function sessionIDFromEvent(event: { data?: unknown }): string | undefined {
  const data = asRecord(event.data);
  const info = asRecord(data["info"]);
  for (const candidate of [data["sessionID"], info["sessionID"], info["id"], data["id"]]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default Plugin.define({
  id: "opencode-android-emulator",
  async setup(ctx) {
    const options = resolveOptions(ctx.options);
    const workspaceDir =
      typeof ctx.location?.directory === "string" && ctx.location.directory.length > 0
        ? ctx.location.directory
        : process.cwd();
    const service = new DeviceService({ options, workspaceDir });
    const disposers: Array<() => Promise<void> | void> = [];

    const disposeAll = async (): Promise<void> => {
      while (disposers.length > 0) {
        const dispose = disposers.pop()!;
        try {
          await dispose();
        } catch {
          // Cleanup continues even if one registration fails to dispose.
        }
      }
      service.dispose();
    };

    let emitPanelEvent: ((action: "open" | "close" | "toggle", sessionID: string) => Promise<void>) | null =
      null;

    try {
      const toolsRegistration = await registerAndroidTools(ctx, service, async (action, sessionID) => {
        if (emitPanelEvent === null) {
          throw new AndroidError("CANCELLED", "Android panel event emitter is not ready");
        }
        await emitPanelEvent(action, sessionID);
      });
      disposers.push(() => toolsRegistration.dispose());

      const rpcRegistration = await ctx.rpc.register(AndroidRpc, {
        state: async (input, context) => {
          return handleRpc(() => {
            const sessionID = requireSessionID(asRecord(input));
            return service.getState(sessionID);
          }, context);
        },
        devices: async (input, context) => {
          return handleRpc(async () => {
            const rec = asRecord(input);
            const sessionID = typeof rec["sessionID"] === "string" && rec["sessionID"].length > 0 ? rec["sessionID"] : undefined;
            return service.listDevices(sessionID, { signal: context.signal });
          }, context);
        },
        attach: async (input, context) => {
          return handleRpc(async () => {
            const rec = asRecord(input);
            const sessionID = requireSessionID(rec);
            const serial = optString(rec, "serial");
            const avdName = optString(rec, "avdName");
            const boot = optBool(rec, "boot");
            const request: AttachRequest = {
              ...(serial !== undefined ? { serial } : {}),
              ...(avdName !== undefined ? { avdName } : {}),
              ...(boot !== undefined ? { boot } : {}),
            };
            return service.attach(sessionID, request, { signal: context.signal, allowBoot: true });
          }, context);
        },
        detach: async (input, context) => {
          return handleRpc(() => {
            const sessionID = requireSessionID(asRecord(input));
            return service.detach(sessionID);
          }, context);
        },
        action: async (input, context) => {
          return handleRpc(async () => {
            const rec = asRecord(input);
            const sessionID = requireSessionID(rec);
            const action = rec["action"];
            if (action === null || typeof action !== "object" || Array.isArray(action)) {
              throw asAndroidError(new Error("action must be an object"), "INVALID_ARGUMENT");
            }
            const kind = asRecord(action)["kind"];
            if (kind !== "tap" && kind !== "swipe" && kind !== "key" && kind !== "text" && kind !== "touch") {
              throw asAndroidError(new Error(`Unknown action kind: ${JSON.stringify(kind)}`), "INVALID_ARGUMENT");
            }
            return service.performAction(sessionID, action as Parameters<DeviceService["performAction"]>[1], {
              signal: context.signal,
            });
          }, context);
        },
      });
      disposers.push(() => rpcRegistration.dispose());
      emitPanelEvent = async (action, sessionID) => {
        await rpcRegistration.events.emit("panel", { action, sessionID });
      };

      const skillPath = fileURLToPath(new URL("../skills/android-emulator/SKILL.md", import.meta.url));
      let skillContent: string | null = null;
      try {
        skillContent = await readFile(skillPath, "utf8");
      } catch {
        skillContent = null;
      }
      if (skillContent !== null) {
        const content = skillContent;
        const skillRegistration = await ctx.skill.transform((editor) => {
          editor.add(
            Skill.Info.make({
              id: Skill.ID.make(SKILL_ID),
              name: Skill.Name.make(SKILL_ID),
              description: SKILL_DESCRIPTION,
              autoinvoke: true,
              path: Skill.Info.fields.path.make(skillPath),
              content,
            }),
          );
        });
        disposers.push(() => skillRegistration.dispose());
      }

      const abort = new AbortController();
      const loop = (async () => {
        while (!abort.signal.aborted) {
          try {
            const stream = ctx.event.subscribe({
              types: ["session.deleted", "session.archived"],
              signal: abort.signal,
            }) as AsyncIterable<{ type: string; data?: unknown }>;
            for await (const event of stream) {
              if (abort.signal.aborted) break;
              const sessionID = sessionIDFromEvent(event);
              if (sessionID !== undefined) service.releaseSession(sessionID);
            }
          } catch {
            // Stream errors are retried below until the plugin is disposed.
          }
          if (abort.signal.aborted) break;
          await abortableDelay(2_000, abort.signal);
        }
      })();
      disposers.push(async () => {
        abort.abort();
        await Promise.race([
          loop.catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250);
            timer.unref?.();
          }),
        ]);
      });

      let cleaned = false;
      return async () => {
        if (cleaned) return;
        cleaned = true;
        await disposeAll();
      };
    } catch (err) {
      await disposeAll();
      throw err;
    }
  },
});
