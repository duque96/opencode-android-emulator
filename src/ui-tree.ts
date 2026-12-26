import { AndroidError } from "./errors";

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface UiNode {
  index: number;
  text: string;
  hint: string;
  resourceId: string;
  className: string;
  packageName: string;
  contentDesc: string;
  clickable: boolean;
  longClickable: boolean;
  checkable: boolean;
  checked: boolean;
  enabled: boolean;
  focusable: boolean;
  focused: boolean;
  scrollable: boolean;
  selected: boolean;
  password: boolean;
  bounds: Bounds;
  centerX: number;
  centerY: number;
}

export interface SnapshotNode {
  ref: number;
  label: string;
  contentDesc: string;
  text: string;
  hint: string;
  resourceId: string;
  className: string;
  packageName: string;
  clickable: boolean;
  checkable: boolean;
  checked: boolean;
  selected: boolean;
  enabled: boolean;
  focusable: boolean;
  focused: boolean;
  scrollable: boolean;
  password: boolean;
  bounds: Bounds;
  centerX: number;
  centerY: number;
}

export interface SnapshotOptions {
  /** Include non-interactive layout containers too (verbose mode). Default false. */
  includeContainers?: boolean;
}

export interface Snapshot {
  nodes: SnapshotNode[];
  totalNodes: number;
  hiddenCount: number;
  includeContainers: boolean;
}

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        return match;
    }
  });
}

export function parseBounds(raw: string): Bounds | null {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw.trim());
  if (!match) return null;
  const left = Number(match[1]);
  const top = Number(match[2]);
  const right = Number(match[3]);
  const bottom = Number(match[4]);
  if (![left, top, right, bottom].every((n) => Number.isFinite(n))) return null;
  return { left, top, right, bottom };
}

function parseNodeAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_:][-A-Za-z0-9_:.]*)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

function truthy(value: string | undefined): boolean {
  return value === "true";
}

/**
 * Parses the XML produced by `uiautomator dump`. The dump only contains
 * `<node>` elements; a tolerant tag/attribute scan avoids a hefty XML
 * dependency and keeps the parser fast on the main agent path.
 */
export function parseUiXml(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  const tagRe = /<node\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = tagRe.exec(xml)) !== null) {
    const attrs = parseNodeAttributes(match[1]);
    const bounds = parseBounds(attrs["bounds"] ?? "");
    if (bounds === null) continue;
    if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) continue;
    nodes.push({
      index: index++,
      text: attrs["text"] ?? "",
      hint: attrs["hint"] ?? "",
      resourceId: attrs["resource-id"] ?? "",
      className: attrs["class"] ?? "",
      packageName: attrs["package"] ?? "",
      contentDesc: attrs["content-desc"] ?? "",
      clickable: truthy(attrs["clickable"]),
      longClickable: truthy(attrs["long-clickable"]),
      checkable: truthy(attrs["checkable"]),
      checked: truthy(attrs["checked"]),
      enabled: attrs["enabled"] === undefined ? true : truthy(attrs["enabled"]),
      focusable: truthy(attrs["focusable"]),
      focused: truthy(attrs["focused"]),
      scrollable: truthy(attrs["scrollable"]),
      selected: truthy(attrs["selected"]),
      password: truthy(attrs["password"]),
      bounds,
      centerX: Math.round((bounds.left + bounds.right) / 2),
      centerY: Math.round((bounds.top + bounds.bottom) / 2),
    });
  }
  return nodes;
}

function simpleClass(className: string): string {
  const last = className.split(".").pop() ?? className;
  return last.length > 0 ? last : className;
}

function cleanLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function isEditable(node: UiNode): boolean {
  return /EditText|AutoCompleteTextView|SearchAutoComplete/.test(node.className);
}

function isLayoutContainer(node: UiNode): boolean {
  const simple = simpleClass(node.className);
  if (simple === "View" || simple === "ViewGroup") return true;
  return /(?:Layout|ScrollView|RecyclerView|ListView|ViewPager|ViewFlipper|ViewSwitcher)$/.test(simple);
}

function isInteresting(node: UiNode, includeContainers: boolean): boolean {
  if (includeContainers) return true;
  if (node.contentDesc.length > 0) return true;
  if (node.text.length > 0) return true;
  if (node.hint.length > 0) return true;
  if (node.clickable || node.longClickable || node.checkable || node.scrollable) return true;
  if (isEditable(node) || node.password) return true;
  if (node.resourceId.length > 0 && !isLayoutContainer(node)) return true;
  if (node.focusable && !isLayoutContainer(node)) return true;
  return false;
}

const PASSWORD_MASK = "••••";

/**
 * Builds a numbered Set-of-Marks list from the raw accessibility nodes.
 * Password fields are masked. Node order follows the dump (screen order).
 * Non-interactive layout containers are hidden by default so Settings-like
 * screens stay compact; pass `includeContainers: true` for the verbose tree.
 */
export function buildSnapshot(
  rawNodes: readonly UiNode[],
  options: SnapshotOptions = {},
): Snapshot {
  const includeContainers = options.includeContainers === true;
  const nodes: SnapshotNode[] = [];
  let ref = 0;
  for (const node of rawNodes) {
    if (!isInteresting(node, includeContainers)) continue;
    ref += 1;
    const contentDesc = node.password ? (node.contentDesc.length > 0 ? PASSWORD_MASK : "") : cleanLabel(node.contentDesc);
    const text = node.password ? (node.text.length > 0 ? PASSWORD_MASK : "") : cleanLabel(node.text);
    const hint = node.password ? (node.hint.length > 0 ? PASSWORD_MASK : "") : cleanLabel(node.hint);
    const label =
      contentDesc ||
      text ||
      hint ||
      node.resourceId ||
      (isEditable(node) ? "EditText" : simpleClass(node.className)) ||
      `node ${ref}`;
    nodes.push({
      ref,
      label: truncate(label, 160),
      contentDesc: truncate(contentDesc, 200),
      text: truncate(text, 200),
      hint: truncate(hint, 200),
      resourceId: truncate(node.resourceId, 200),
      className: node.className,
      packageName: node.packageName,
      clickable: node.clickable || node.longClickable,
      checkable: node.checkable,
      checked: node.checked,
      selected: node.selected,
      enabled: node.enabled,
      focusable: node.focusable,
      focused: node.focused,
      scrollable: node.scrollable,
      password: node.password,
      bounds: node.bounds,
      centerX: node.centerX,
      centerY: node.centerY,
    });
  }
  return {
    nodes,
    totalNodes: rawNodes.length,
    hiddenCount: rawNodes.length - nodes.length,
    includeContainers,
  };
}

export interface SnapshotFormatInfo {
  width?: number;
  height?: number;
  rotation?: number;
  foreground?: string;
}

export function formatSnapshot(snapshot: Snapshot, info: SnapshotFormatInfo = {}): string {
  const lines: string[] = [];
  const header: string[] = [];
  if (info.width !== undefined && info.height !== undefined) {
    header.push(`Display ${info.width}x${info.height}`);
  }
  if (info.rotation !== undefined) header.push(`rotation ${info.rotation}`);
  if (info.foreground) header.push(`focus ${info.foreground}`);
  if (header.length > 0) lines.push(header.join(" · "));
  lines.push(`Nodes (${snapshot.nodes.length} shown of ${snapshot.totalNodes}):`);
  if (snapshot.nodes.length === 0) {
    lines.push(
      "(no accessible nodes — the app may use a WebView, a game engine, or custom painting; use android_screenshot and tap by normalized coordinates nx/ny)",
    );
    return lines.join("\n");
  }
  for (const node of snapshot.nodes) {
    const parts: string[] = [`[${node.ref}]`];
    const kind = simpleClass(node.className);
    const editable = /EditText|AutoCompleteTextView|SearchAutoComplete/.test(node.className);
    if (editable) parts.push("EditText");
    if (node.contentDesc) parts.push(`desc=${JSON.stringify(node.contentDesc)}`);
    if (node.text && node.text !== node.contentDesc) {
      parts.push(`text=${JSON.stringify(node.text)}`);
    }
    if (node.hint && node.hint !== node.text && node.hint !== node.contentDesc) {
      parts.push(`hint=${JSON.stringify(node.hint)}`);
    }
    if (!node.contentDesc && !node.text && !node.hint && kind) {
      parts.push(`<${kind}>`);
    } else if (
      !editable &&
      kind &&
      !/TextView|Button|ImageButton|CheckBox|Switch|RadioButton|EditText|View/.test(kind) &&
      !node.resourceId
    ) {
      parts.push(`<${kind}>`);
    }
    if (node.resourceId) parts.push(`id=${node.resourceId}`);
    if (node.password) parts.push("password");
    if (node.clickable) parts.push("clickable");
    if (node.checkable) parts.push(node.checked ? "checked" : "unchecked");
    if (node.selected) parts.push("selected");
    if (node.focused) parts.push("focused");
    if (node.scrollable) parts.push("scrollable");
    if (!node.enabled) parts.push("disabled");
    parts.push(
      `@(${node.centerX},${node.centerY}) bounds=[${node.bounds.left},${node.bounds.top}][${node.bounds.right},${node.bounds.bottom}]`,
    );
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

export interface TapSelector {
  ref?: number;
  id?: string;
  desc?: string;
  text?: string;
  index?: number;
}

function selectorLabel(node: SnapshotNode): string {
  const bits = [`ref=${node.ref}`];
  if (node.resourceId) bits.push(`id=${node.resourceId}`);
  const label = node.contentDesc || node.text || node.hint || node.label;
  if (label) bits.push(JSON.stringify(label));
  return bits.join(" ");
}

/**
 * Selects matching nodes. `id` prefers exact matches and falls back to
 * substring; `desc` prefers exact then case-insensitive substring; `text`
 * searches text, hint and contentDesc case-insensitively (Flutter publishes
 * labels in contentDesc, so it must be included).
 */
export function matchNodes(nodes: readonly SnapshotNode[], selector: TapSelector): SnapshotNode[] {
  if (selector.ref !== undefined) {
    const found = nodes.find((node) => node.ref === selector.ref);
    return found ? [found] : [];
  }
  if (selector.id !== undefined) {
    const exact = nodes.filter((node) => node.resourceId === selector.id);
    if (exact.length > 0) return exact;
    return nodes.filter((node) => node.resourceId.includes(selector.id!));
  }
  if (selector.desc !== undefined) {
    const needle = selector.desc;
    const exact = nodes.filter((node) => node.contentDesc === needle);
    if (exact.length > 0) return exact;
    const lower = needle.toLowerCase();
    return nodes.filter((node) => node.contentDesc.toLowerCase().includes(lower));
  }
  if (selector.text !== undefined) {
    const lower = selector.text.toLowerCase();
    return nodes.filter(
      (node) =>
        node.text.toLowerCase().includes(lower) ||
        node.hint.toLowerCase().includes(lower) ||
        node.contentDesc.toLowerCase().includes(lower),
    );
  }
  return [];
}

export interface ResolvedTapNode {
  node: SnapshotNode;
  candidates: number;
}

export function selectNode(
  nodes: readonly SnapshotNode[],
  selector: TapSelector,
): ResolvedTapNode {
  if (
    selector.ref === undefined &&
    selector.id === undefined &&
    selector.desc === undefined &&
    selector.text === undefined
  ) {
    throw new AndroidError("INVALID_ARGUMENT", "Provide ref, id, desc, text, or coordinates");
  }
  if (selector.index !== undefined && (!Number.isInteger(selector.index) || selector.index < 1)) {
    throw new AndroidError("INVALID_ARGUMENT", "index must be a positive integer (1-based)");
  }
  const rawMatches = matchNodes(nodes, selector);
  if (rawMatches.length === 0) {
    const what =
      selector.ref !== undefined
        ? `ref ${selector.ref}`
        : selector.id !== undefined
          ? `resource-id ${JSON.stringify(selector.id)}`
          : selector.desc !== undefined
            ? `content-desc ${JSON.stringify(selector.desc)}`
            : `text ${JSON.stringify(selector.text)}`;
    const hint =
      selector.ref !== undefined
        ? "The snapshot may be stale; take a new android_snapshot."
        : "Take a new android_snapshot to inspect what is on screen.";
    throw new AndroidError("NOT_FOUND", `No node matching ${what}. ${hint}`);
  }
  // Text/desc selectors often match both a container/header and the actual
  // control; prefer enabled clickable nodes before reporting ambiguity. An
  // explicit index opts out: it indexes into the raw matches so existing
  // index-based flows stay predictable.
  let matches = rawMatches;
  if (selector.ref === undefined && selector.index === undefined) {
    const clickableMatches = rawMatches.filter((node) => node.clickable && node.enabled);
    if (clickableMatches.length > 0) {
      matches = clickableMatches;
    } else {
      const enabledMatches = rawMatches.filter((node) => node.enabled);
      if (enabledMatches.length > 0) matches = enabledMatches;
    }
  }
  if (matches.length > 1 && selector.index === undefined && selector.ref === undefined) {
    const list = matches
      .slice(0, 12)
      .map((node) => selectorLabel(node))
      .join("; ");
    throw new AndroidError(
      "AMBIGUOUS",
      `Selector matched ${matches.length} nodes: ${list}. Pass index (1-based) or use a ref from android_snapshot.`,
      { matches: matches.length },
    );
  }
  const index = selector.index ?? 1;
  if (index > matches.length) {
    throw new AndroidError(
      "INVALID_ARGUMENT",
      `index ${index} is out of range: selector matched ${matches.length} node(s)`,
    );
  }
  const node = matches[index - 1];
  if (!node.enabled) {
    throw new AndroidError(
      "INVALID_ARGUMENT",
      `Node ${selectorLabel(node)} is disabled and cannot be tapped`,
      { ref: node.ref },
    );
  }
  return { node, candidates: matches.length };
}

export function formatMatchedNode(node: SnapshotNode): string {
  return selectorLabel(node);
}

export function keyeventForName(name: string): number | null {
  const normalized = name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const map: Record<string, number> = {
    back: 4,
    home: 3,
    recents: 187,
    app_switch: 187,
    overview: 187,
    menu: 82,
    enter: 66,
    return: 66,
    tab: 61,
    space: 62,
    escape: 111,
    esc: 111,
    backspace: 67,
    delete: 67,
    del: 67,
    forward_delete: 112,
    arrow_up: 19,
    up: 19,
    arrow_down: 20,
    down: 20,
    arrow_left: 21,
    left: 21,
    arrow_right: 22,
    right: 22,
    volume_up: 24,
    volume_down: 25,
    volume_mute: 164,
    power: 26,
    wakeup: 224,
    sleep: 223,
    search: 84,
    camera: 27,
    page_up: 92,
    page_down: 93,
    move_home: 122,
    move_end: 123,
    cut: 277,
    copy: 278,
    paste: 279,
    keycode_back: 4,
    keycode_home: 3,
    keycode_enter: 66,
    keycode_power: 26,
  };
  if (/^\d+$/.test(name.trim())) {
    const code = Number.parseInt(name.trim(), 10);
    return Number.isFinite(code) && code >= 0 && code <= 1000 ? code : null;
  }
  return map[normalized] ?? null;
}

export function stripForegroundPackage(raw: string): string | undefined {
  const focusLine = raw
    .split(/\r?\n/)
    .find((line) => line.includes("mCurrentFocus") || line.includes("mFocusedApp"));
  if (!focusLine) return undefined;
  const match = /([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)/.exec(focusLine);
  if (!match) return undefined;
  return `${match[1]}/${match[2]}`;
}

export function parseWmSize(output: string): {
  physical?: { width: number; height: number };
  override?: { width: number; height: number };
} {
  const result: {
    physical?: { width: number; height: number };
    override?: { width: number; height: number };
  } = {};
  const physical = /Physical size:\s*(\d+)x(\d+)/.exec(output);
  if (physical) {
    result.physical = { width: Number(physical[1]), height: Number(physical[2]) };
  }
  const override = /Override size:\s*(\d+)x(\d+)/.exec(output);
  if (override) {
    result.override = { width: Number(override[1]), height: Number(override[2]) };
  }
  return result;
}

export function parseSurfaceRotation(dumpsysInput: string): number {
  const match = /SurfaceOrientation:\s*(\d)/.exec(dumpsysInput);
  if (!match) return 0;
  const rotation = Number(match[1]);
  return rotation >= 0 && rotation <= 3 ? rotation : 0;
}

export function parsePngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000) return null;
  return { width, height };
}

export function isPng(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return false;
  }
  return true;
}

