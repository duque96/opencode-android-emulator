// GUI-side options shared with the server part through opencode.json(c).

"use strict";

const DEFAULT_POLL_MS = 500;
const DEFAULT_CAPTURE_TIMEOUT_MS = 10_000;
const DEFAULT_STREAM_WIDTH = 540;
const DEFAULT_STREAM_FPS = 60;
const DEFAULT_STREAM_JPEG_QUALITY = 5;

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInt(value, min, max, fallback) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

/**
 * @param {unknown} raw
 * @returns {{
 *   streamPollMs: number,
 *   captureTimeoutMs: number,
 *   streamMode: "auto" | "mjpeg" | "screencap",
 *   streamWidth: number,
 *   streamFps: number,
 *   streamJpegQuality: number,
 * }}
 */
function resolveGuiOptions(raw) {
  const rec = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? /** @type {Record<string, any>} */ (raw)
    : {};
  const poll = clampInt(rec.streamPollMs, 150, 10_000, DEFAULT_POLL_MS);
  const timeout = clampInt(rec.captureTimeoutMs, 1_000, 600_000, DEFAULT_CAPTURE_TIMEOUT_MS);
  const mode = rec.streamMode === "mjpeg" || rec.streamMode === "screencap" || rec.streamMode === "auto"
    ? rec.streamMode
    : "auto";
  const widthValue = clampInt(rec.streamWidth, 240, 1080, DEFAULT_STREAM_WIDTH);
  const width = widthValue % 2 === 0 ? widthValue : widthValue - 1;
  const fps = clampInt(rec.streamFps, 1, 60, DEFAULT_STREAM_FPS);
  const jpegQuality = clampInt(rec.streamJpegQuality, 2, 20, DEFAULT_STREAM_JPEG_QUALITY);
  return {
    streamPollMs: poll,
    captureTimeoutMs: timeout,
    streamMode: mode,
    streamWidth: width,
    streamFps: fps,
    streamJpegQuality: jpegQuality,
  };
}

module.exports = { resolveGuiOptions };
