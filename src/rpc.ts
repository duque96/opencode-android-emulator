import { Rpc } from "@opencode/plugin/rpc";

const ANY_OBJECT = {
  type: "object",
  additionalProperties: true,
} as const;

const SESSION_INPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const;

const ERROR_MAP = {
  android_error: {
    type: "object",
    properties: {
      code: { type: "string" },
      message: { type: "string" },
      details: { type: "object", additionalProperties: true },
    },
    required: ["code", "message"],
    additionalProperties: true,
  },
} as const;

const ATTACH_INPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    serial: { type: "string" },
    avdName: { type: "string" },
    boot: { type: "boolean" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const;

const ACTION_INPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    action: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["tap", "swipe", "key", "text", "touch"] },
        nx: { type: "number" },
        ny: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        nx1: { type: "number" },
        ny1: { type: "number" },
        nx2: { type: "number" },
        ny2: { type: "number" },
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        durationMs: { type: "number" },
        key: { type: "string" },
        text: { type: "string" },
        phase: { type: "string", enum: ["down", "move", "up", "cancel"] },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  required: ["sessionID", "action"],
  additionalProperties: false,
} as const;

export const AndroidRpc = Rpc.define({
  id: "android-emulator",
  methods: {
    state: {
      input: SESSION_INPUT,
      output: ANY_OBJECT,
      errors: ERROR_MAP,
    },
    devices: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          refresh: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: ERROR_MAP,
    },
    attach: {
      input: ATTACH_INPUT,
      output: ANY_OBJECT,
      errors: ERROR_MAP,
    },
    detach: {
      input: SESSION_INPUT,
      output: ANY_OBJECT,
      errors: ERROR_MAP,
    },
    action: {
      input: ACTION_INPUT,
      output: ANY_OBJECT,
      errors: ERROR_MAP,
    },
  },
  events: {
    panel: {
      schema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["open", "close", "toggle"] },
          sessionID: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
});

export default AndroidRpc;
