import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc, setTopLevelProperty } from "./jsonc.mjs";

/** Default global OpenCode config path, honoring XDG_CONFIG_HOME and existing .json/.jsonc. */
export function defaultConfigPath(env = process.env, homedir = os.homedir()) {
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== ""
    ? env.XDG_CONFIG_HOME
    : path.join(homedir, ".config");
  const dir = path.join(configHome, "opencode");
  const jsonc = path.join(dir, "opencode.jsonc");
  const json = path.join(dir, "opencode.json");
  if (fs.existsSync(jsonc)) return jsonc;
  if (fs.existsSync(json)) return json;
  return jsonc;
}

function resolveEntryTarget(target, configDir) {
  let raw = target;
  if (raw.startsWith("file://")) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  const isLocal =
    path.isAbsolute(raw) ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.startsWith(".\\") ||
    raw.startsWith("..\\") ||
    raw.includes("/") ||
    raw.includes("\\");
  if (!isLocal) return null;
  const resolved = path.resolve(configDir, raw);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function entryMatchesRepo(entry, { repoRoot, configDir }) {
  const target =
    typeof entry === "string"
      ? entry
      : entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.package === "string"
        ? entry.package
        : null;
  if (target === null) return false;
  return resolveEntryTarget(target, configDir) === repoRoot;
}

function mergedOptions(existing, additions) {
  const current =
    existing !== null && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  return { ...current, ...additions };
}

/**
 * Returns a new plugins array with this repo configured. Existing options for
 * this repo are preserved and merged with `options`. Returns the original
 * array reference when nothing changes.
 */
export function installPluginEntry(plugins, { repoRoot, configDir, options = {} }) {
  const current = Array.isArray(plugins) ? plugins : [];
  const index = current.findIndex((entry) => entryMatchesRepo(entry, { repoRoot, configDir }));
  if (index === -1) {
    const nextEntry = Object.keys(options).length > 0 ? { package: repoRoot, options: { ...options } } : repoRoot;
    return [...current, nextEntry];
  }
  const existing = current[index];
  const isObject = existing !== null && typeof existing === "object" && !Array.isArray(existing);
  const nextOptions = mergedOptions(isObject ? existing.options : undefined, options);
  if (!isObject) {
    if (Object.keys(nextOptions).length === 0) return current;
    const next = [...current];
    next[index] = { package: repoRoot, options: nextOptions };
    return next;
  }
  const nextEntry = { ...existing, package: repoRoot };
  if (Object.keys(nextOptions).length > 0) nextEntry.options = nextOptions;
  else delete nextEntry.options;
  if (JSON.stringify(nextEntry) === JSON.stringify(existing)) return current;
  const next = [...current];
  next[index] = nextEntry;
  return next;
}

/** Removes entries pointing at this repo. Returns the original array if none matched. */
export function removePluginEntry(plugins, { repoRoot, configDir }) {
  const current = Array.isArray(plugins) ? plugins : [];
  const next = current.filter((entry) => !entryMatchesRepo(entry, { repoRoot, configDir }));
  return next.length === current.length ? current : next;
}

/** Options of the object entry pointing at this repo (empty when absent/non-object). */
export function pluginOptionsForRepo(plugins, { repoRoot, configDir }) {
  if (!Array.isArray(plugins)) return {};
  const entry = plugins.find((item) => entryMatchesRepo(item, { repoRoot, configDir }));
  if (
    entry === undefined ||
    entry === null ||
    typeof entry !== "object" ||
    Array.isArray(entry) ||
    entry.options === null ||
    typeof entry.options !== "object" ||
    Array.isArray(entry.options)
  ) {
    return {};
  }
  return { ...entry.options };
}

/**
 * Applies install/uninstall to an OpenCode config text. Returns the updated
 * text (or the original text when unchanged), the parsed config and the
 * resulting plugins array.
 */
export function applyPluginConfig(text, { action = "install", repoRoot, configDir, options = {} }) {
  const source = text.trim() === "" ? "{}\n" : text;
  const config = parseJsonc(source);
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("OpenCode config root must be a JSON object");
  }
  const current = config.plugins;
  if (current !== undefined && !Array.isArray(current)) {
    throw new Error('"plugins" in the OpenCode config must be an array');
  }
  const context = { repoRoot, configDir };
  const next =
    action === "uninstall"
      ? removePluginEntry(current, context)
      : installPluginEntry(current, { ...context, options });
  if (current !== undefined && JSON.stringify(next) === JSON.stringify(current)) {
    return { text, changed: false, config, plugins: current };
  }
  if (action === "uninstall" && current === undefined) {
    return { text, changed: false, config, plugins: [] };
  }
  const nextText = setTopLevelProperty(source, "plugins", next);
  return { text: nextText, changed: true, config: parseJsonc(nextText), plugins: next };
}
