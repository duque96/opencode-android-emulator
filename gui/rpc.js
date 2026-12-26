// Minimal typed wrapper over Server.RpcAsync("android-emulator", method, input).

"use strict";

const RPC_ID = "android-emulator";

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} source
 * @param {number} depth
 * @returns {string}
 */
function findMessage(source, depth) {
  if (depth > 4 || !isRecord(source)) return "";
  if (typeof source.message === "string" && source.message.trim() !== "") return source.message;
  if (typeof source.error === "string" && source.error.trim() !== "") return source.error;
  for (const key of ["error", "data", "details", "android_error"]) {
    const found = findMessage(source[key], depth + 1);
    if (found !== "") return found;
  }
  return "";
}

/**
 * @param {unknown} source
 * @param {number} depth
 * @returns {string}
 */
function findCode(source, depth) {
  if (depth > 4 || !isRecord(source)) return "";
  if (typeof source.code === "string" && source.code.length > 0) return source.code;
  if (
    typeof source.type === "string" &&
    source.type !== "android_error" &&
    source.type !== "rpc.invalid_input" &&
    source.type !== "rpc.unavailable" &&
    source.type !== "rpc.internal"
  ) {
    return source.type;
  }
  for (const key of ["error", "data", "details", "android_error"]) {
    const found = findCode(source[key], depth + 1);
    if (found !== "") return found;
  }
  return "";
}

/**
 * @param {unknown} source
 * @param {number} depth
 * @returns {{ message: string, code: string } | null}
 */
function readError(source, depth) {
  if (depth > 4 || !isRecord(source)) return null;
  const message = findMessage(source, 0);
  const code = findCode(source, 0);
  if (message !== "" || code !== "") {
    return { message: message || "Android RPC failed", code: code || "RPC_ERROR" };
  }
  return null;
}

/**
 * @param {{ status?: number, error?: string, text?: string }} response
 * @param {unknown} json
 * @returns {Error}
 */
function responseError(response, json) {
  const parsed = readError(json, 0);
  if (parsed && parsed.message !== "Android RPC failed") {
    const err = new Error(parsed.message);
    /** @type {any} */ (err).code = parsed.code;
    return err;
  }
  const flat = readError(response, 0);
  if (flat && flat.message !== "Android RPC failed") return new Error(flat.message);
  if (typeof response.text === "string" && response.text.trim() !== "") {
    const snippet = response.text.trim().replace(/\s+/g, " ").slice(0, 240);
    return new Error(`RPC failed (HTTP ${response.status ?? "?"}): ${snippet}`);
  }
  if (typeof response.error === "string" && response.error.trim() !== "") {
    return new Error(response.error);
  }
  return new Error("Android RPC failed");
}

/**
 * @param {ServerService} Server
 */
function createRpc(Server) {
  /**
   * @param {string} method
   * @param {Record<string, any>} input
   * @param {ServerRequestOptions} [options]
   * @returns {Promise<any>}
   */
  async function call(method, input, options) {
    /** @type {any} */
    const response = await Server.RpcAsync(RPC_ID, method, input, options);
    if (!isRecord(response)) throw new Error("Android RPC returned no response");
    let json = response.json;
    if (json === undefined && typeof response.text === "string" && response.text.trim() !== "") {
      try {
        json = JSON.parse(response.text);
      } catch {
        json = undefined;
      }
    }
    if (response.ok !== true) {
      throw responseError(response, json);
    }
    if (isRecord(json)) {
      if (Object.prototype.hasOwnProperty.call(json, "output")) return json.output;
      if (isRecord(json.data) && Object.prototype.hasOwnProperty.call(json.data, "output")) {
        return json.data.output;
      }
      if (json.ok === false || (json.android_error !== undefined && json.android_error !== null)) {
        throw responseError(response, json);
      }
      return json;
    }
    return json;
  }
  return { call };
}

module.exports = { createRpc };
