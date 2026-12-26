import type { DisplayInfo, LogcatResult } from "./adb";

export type DeviceKind = "emulator" | "physical";

export interface ToolsStatus {
  adb: boolean;
  emulator: boolean;
  avdmanager: boolean;
  ffmpeg: boolean;
  adbPath?: string;
  emulatorPath?: string;
  ffmpegPath?: string;
  sdkPath?: string;
}

export interface LeaseInfo {
  id: string;
  serial: string;
  kind: DeviceKind;
  avdName?: string;
  model?: string;
  androidVersion?: string;
  display: DisplayInfo;
  attachedAt: number;
}

export interface SessionState {
  sessionID: string;
  device: LeaseInfo | null;
  tools: ToolsStatus;
}

export interface DeviceInfo {
  id: string;
  serial: string;
  kind: DeviceKind;
  state: string;
  avdName?: string;
  model?: string;
  product?: string;
  attached: boolean;
  busy: boolean;
}

export interface AvdInfo {
  name: string;
  running: boolean;
  serial?: string;
}

export interface DeviceListResult {
  sessionID: string;
  activeDeviceId: string | null;
  devices: DeviceInfo[];
  avds: AvdInfo[];
  tools: ToolsStatus;
  errors: string[];
}

export interface AttachRequest {
  serial?: string;
  avdName?: string;
  boot?: boolean;
}

export type ActionInput =
  | { kind: "tap"; nx: number; ny: number }
  | { kind: "tap"; x: number; y: number }
  | { kind: "swipe"; nx1: number; ny1: number; nx2: number; ny2: number; durationMs?: number }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { kind: "swipe"; direction: "up" | "down" | "left" | "right"; durationMs?: number }
  | { kind: "key"; key: string }
  | { kind: "text"; text: string }
  | { kind: "touch"; phase: "down" | "move" | "up" | "cancel"; nx: number; ny: number }
  | { kind: "touch"; phase: "down" | "move" | "up" | "cancel"; x: number; y: number };

export interface ActionResult {
  kind: string;
  serial: string;
  [key: string]: unknown;
}

export interface TapInput {
  x?: number;
  y?: number;
  nx?: number;
  ny?: number;
  ref?: number;
  id?: string;
  desc?: string;
  text?: string;
  index?: number;
  /** Hold time for long press (ms). Ignored by tap/double tap. */
  durationMs?: number;
}

export interface WaitInput {
  text?: string;
  id?: string;
  desc?: string;
  foreground?: string;
  timeoutMs?: number;
}

export interface WaitMatch {
  ref: number;
  x: number;
  y: number;
  text?: string;
  desc?: string;
  resourceId?: string;
  clickable?: boolean;
}

export interface WaitResult extends ActionResult {
  kind: "wait";
  elapsedMs: number;
  polls: number;
  condition: Record<string, string>;
  foreground?: string;
  matched?: WaitMatch;
}

export interface SwipeInput {
  direction?: "up" | "down" | "left" | "right";
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  nx1?: number;
  ny1?: number;
  nx2?: number;
  ny2?: number;
  durationMs?: number;
}

export interface LaunchInput {
  package?: string;
  activity?: string;
  url?: string;
  stop?: boolean;
}

export interface LogcatInput {
  lines?: number;
  filter?: string;
  clear?: boolean;
}

export interface AvdActionInput {
  action: "list" | "start" | "stop";
  avdName?: string;
  serial?: string;
}

export interface SnapshotResult {
  serial: string;
  text: string;
  display: DisplayInfo;
  foreground?: string;
  width: number;
  height: number;
  nodeCount: number;
  totalNodes: number;
  png?: Buffer;
}

export interface ScreenshotResult {
  serial: string;
  png: Buffer;
  width: number;
  height: number;
}

export interface LogcatActionResult extends LogcatResult {
  kind: "logcat";
  filter?: string;
  cleared?: boolean;
}

export interface InstallResult {
  kind: "install";
  serial: string;
  path: string;
  relativePath: string;
  output: string;
}

export interface AvdActionResult {
  kind: "avd";
  action: "list" | "start" | "stop";
  [key: string]: unknown;
}
