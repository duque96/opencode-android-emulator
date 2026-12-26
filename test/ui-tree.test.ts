import { describe, expect, it } from "vitest";
import {
  buildSnapshot,
  decodeXmlEntities,
  formatSnapshot,
  keyeventForName,
  matchNodes,
  parseBounds,
  parsePngSize,
  parseSurfaceRotation,
  parseUiXml,
  parseWmSize,
  selectNode,
  stripForegroundPackage,
  type SnapshotNode,
  type UiNode,
} from "../src/ui-tree";
import { AndroidError } from "../src/errors";

const XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Channels" resource-id="com.example.app:id/nav_channels" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,200][300,280]" />
    <node index="1" text="" resource-id="" class="android.widget.EditText" package="com.example.app" content-desc="" hint="Search matches..." checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[400,100][900,180]" />
    <node index="2" text="Settings&#10;Tab 5 of 5" resource-id="" class="android.view.View" package="com.example.app" content-desc="Settings&#10;Tab 5 of 5" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="true" bounds="[900,2200][1080,2400]" />
    <node index="3" text="secret" resource-id="" class="android.widget.EditText" package="com.example.app" content-desc="PIN" hint="PIN" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" long-clickable="false" password="true" bounds="[100,400][500,480]" />
    <node index="4" text="" resource-id="" class="android.view.View" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" bounds="[10,10][10,10]" />
    <node index="5" text="" resource-id="" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="false" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" bounds="[100,600][300,680]" />
    <node index="6" text="" resource-id="second_settings" class="android.widget.Button" package="com.example.app" content-desc="Settings" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" bounds="[600,600][800,680]" />
  </node>
</hierarchy>`;

function fixtureNodes(): UiNode[] {
  return parseUiXml(XML);
}

function snapshotNodes(): SnapshotNode[] {
  return buildSnapshot(fixtureNodes()).nodes;
}

describe("ui-tree parsing", () => {
  it("decodes XML entities and numeric newlines", () => {
    expect(decodeXmlEntities("A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos;")).toBe(
      "A & B <x> \"q\" 's'",
    );
    expect(decodeXmlEntities("Settings&#10;Tab 5 of 5")).toBe("Settings\nTab 5 of 5");
    expect(decodeXmlEntities("caf&#xE9;")).toBe("café");
  });

  it("parses bounds and drops zero-size or invalid nodes", () => {
    expect(parseBounds("[1,2][3,4]")).toEqual({ left: 1, top: 2, right: 3, bottom: 4 });
    expect(parseBounds("bad")).toBeNull();
    const nodes = fixtureNodes();
    expect(nodes).toHaveLength(7);
    expect(nodes.some((node) => node.bounds.left === 10 && node.bounds.right === 10)).toBe(false);
    expect(nodes.find((node) => node.text === "Channels")).toMatchObject({
      resourceId: "com.example.app:id/nav_channels",
      clickable: true,
      centerX: 200,
      centerY: 240,
    });
    expect(nodes.find((node) => node.className === "android.widget.EditText")?.hint).toBe(
      "Search matches...",
    );
    expect(nodes.find((node) => node.password)?.text).toBe("secret");
  });

  it("builds a numbered Set-of-Marks snapshot and masks passwords", () => {
    const snapshot = buildSnapshot(fixtureNodes());
    expect(snapshot.totalNodes).toBe(7);
    expect(snapshot.hiddenCount).toBe(1);
    expect(snapshot.nodes.map((node) => node.ref)).toEqual([1, 2, 3, 4, 5, 6]);
    const pin = snapshot.nodes.find((node) => node.password);
    expect(pin).toBeDefined();
    expect(pin?.text).toBe("••••");
    expect(pin?.contentDesc).toBe("••••");
    expect(pin?.hint).toBe("••••");
    expect(JSON.stringify(snapshot.nodes)).not.toContain("secret");
    const settings = snapshot.nodes.find((node) => node.resourceId === "second_settings");
    expect(settings?.contentDesc).toBe("Settings");
    const selected = snapshot.nodes.find((node) => node.selected);
    expect(selected?.contentDesc).toContain("Settings");
    const disabled = snapshot.nodes.find((node) => node.enabled === false);
    expect(disabled).toBeDefined();
    expect(disabled?.label).toBe("Button");
  });

  it("formats a readable snapshot including display and foreground", () => {
    const snapshot = buildSnapshot(fixtureNodes());
    const text = formatSnapshot(snapshot, {
      width: 1080,
      height: 2400,
      rotation: 0,
      foreground: "com.example.app/.MainActivity",
    });
    expect(text).toContain("Display 1080x2400 · rotation 0 · focus com.example.app/.MainActivity");
    expect(text).toContain("Nodes (6 shown of 7):");
    expect(text).toContain('[1] text="Channels" id=com.example.app:id/nav_channels clickable');
    expect(text).toContain('[2] EditText hint="Search matches..."');
    expect(text).toContain('[3] desc="Settings Tab 5 of 5"');
    expect(text).not.toContain('[3] text="Settings');
    expect(text).toContain('[4] EditText desc="••••" password');
    expect(text).toContain("selected");
    expect(text).toContain("disabled");
    expect(text).not.toContain("secret");
  });

  it("hides non-interactive layout containers unless full is true", () => {
    const compact = buildSnapshot(fixtureNodes());
    expect(compact.includeContainers).toBe(false);
    expect(compact.nodes.some((node) => node.className === "android.widget.FrameLayout")).toBe(false);
    const full = buildSnapshot(fixtureNodes(), { includeContainers: true });
    expect(full.includeContainers).toBe(true);
    expect(full.nodes).toHaveLength(7);
    expect(full.nodes[0]?.className).toBe("android.widget.FrameLayout");
    expect(full.hiddenCount).toBe(0);
  });

  it("formats an empty snapshot with a hint", () => {
    const text = formatSnapshot(buildSnapshot([]), { width: 1080, height: 2400 });
    expect(text).toContain("no accessible nodes");
    expect(text).toContain("android_screenshot");
  });
});

describe("selectors", () => {
  it("matches resource-id exactly first, then by substring", () => {
    const nodes = snapshotNodes();
    const exact = matchNodes(nodes, { id: "second_settings" });
    expect(exact).toHaveLength(1);
    expect(exact[0].contentDesc).toBe("Settings");
    const substring = matchNodes(nodes, { id: "nav_channels" });
    expect(substring).toHaveLength(1);
    expect(substring[0].text).toBe("Channels");
  });

  it("matches content-desc case-insensitively for text and desc", () => {
    const nodes = snapshotNodes();
    const exact = matchNodes(nodes, { desc: "Settings" });
    expect(exact).toHaveLength(1);
    expect(exact[0].resourceId).toBe("second_settings");
    expect(matchNodes(nodes, { desc: "sett" })).toHaveLength(2);
    expect(matchNodes(nodes, { text: "search" })).toHaveLength(1);
    expect(matchNodes(nodes, { text: "channels" })[0].resourceId).toBe(
      "com.example.app:id/nav_channels",
    );
  });

  it("reports AMBIGUOUS when several nodes match without index", () => {
    const nodes = snapshotNodes();
    // "sett" has no exact match and hits both the selected view and the
    // second settings button.
    expect(() => selectNode(nodes, { desc: "sett" })).toThrowError(AndroidError);
    try {
      selectNode(nodes, { desc: "sett" });
    } catch (err) {
      expect(err).toBeInstanceOf(AndroidError);
      expect((err as AndroidError).code).toBe("AMBIGUOUS");
    }
    const second = selectNode(nodes, { desc: "sett", index: 2 });
    expect(second.node.resourceId).toBe("second_settings");
    expect(second.candidates).toBe(2);
  });

  it("resolves refs and rejects disabled or missing nodes", () => {
    const nodes = snapshotNodes();
    const first = selectNode(nodes, { ref: 1 });
    expect(first.node.contentDesc || first.node.text).toBe("Channels");
    expect(() => selectNode(nodes, { ref: 99 })).toThrowError(/NOT_FOUND|No node matching/);
    const disabled = nodes.find((node) => !node.enabled);
    expect(disabled).toBeDefined();
    expect(() => selectNode(nodes, { ref: disabled!.ref })).toThrowError(/disabled/);
  });

  it("prefers enabled clickable nodes when a selector matches several", () => {
    const base = snapshotNodes()[0]!;
    const header: SnapshotNode = {
      ...base,
      ref: 90,
      label: "Settings",
      text: "",
      contentDesc: "Settings",
      resourceId: "",
      clickable: false,
      enabled: true,
    };
    const disabled: SnapshotNode = {
      ...header,
      ref: 91,
      clickable: true,
      enabled: false,
    };
    const button: SnapshotNode = {
      ...header,
      ref: 92,
      clickable: true,
      enabled: true,
      resourceId: "com.example.app:id/settings",
    };
    const picked = selectNode([header, disabled, button], { text: "Settings" });
    expect(picked.node.ref).toBe(92);
    expect(picked.candidates).toBe(1);
    // With no enabled clickable match, fall back to enabled over disabled.
    const fallback = selectNode([disabled, header], { desc: "Settings" });
    expect(fallback.node.ref).toBe(90);
    // An explicit index bypasses the preference and indexes the raw matches.
    expect(selectNode([header, disabled, button], { text: "Settings", index: 1 }).node.ref).toBe(90);
    expect(selectNode([header, disabled, button], { text: "Settings", index: 3 }).node.ref).toBe(92);
  });

  it("keeps scrollable containers without labels in the compact snapshot", () => {
    const scrollXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.example.app:id/list" class="android.widget.ScrollView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="true" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]" />
</hierarchy>`;
    const compact = buildSnapshot(parseUiXml(scrollXml));
    expect(compact.nodes).toHaveLength(1);
    expect(compact.nodes[0]).toMatchObject({
      resourceId: "com.example.app:id/list",
      scrollable: true,
    });
  });

  it("requires a selector", () => {
    expect(() => selectNode(snapshotNodes(), {})).toThrowError(/Provide ref, id, desc, text/);
    expect(() => selectNode(snapshotNodes(), { index: 0, ref: 1 })).toThrowError(/index/);
  });
});

describe("device info parsing", () => {
  it("maps key names and numeric keycodes", () => {
    expect(keyeventForName("back")).toBe(4);
    expect(keyeventForName("Home")).toBe(3);
    expect(keyeventForName("recents")).toBe(187);
    expect(keyeventForName("enter")).toBe(66);
    expect(keyeventForName("arrow_up")).toBe(19);
    expect(keyeventForName("KEYCODE_HOME")).toBe(3);
    expect(keyeventForName("42")).toBe(42);
    expect(keyeventForName("nope")).toBeNull();
    expect(keyeventForName("9999")).toBeNull();
  });

  it("parses wm size, rotation, png size and foreground", () => {
    expect(parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600")).toEqual({
      physical: { width: 1080, height: 2400 },
      override: { width: 720, height: 1600 },
    });
    expect(parseSurfaceRotation("...\n  SurfaceOrientation: 1\n")).toBe(1);
    expect(parseSurfaceRotation("nothing")).toBe(0);
    expect(
      stripForegroundPackage("  mCurrentFocus=Window{123 u0 com.example.app/com.example.app.MainActivity}"),
    ).toBe("com.example.app/com.example.app.MainActivity");
    expect(stripForegroundPackage("nothing")).toBeUndefined();

    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    view.setUint32(16, 1080, false);
    view.setUint32(20, 2400, false);
    expect(parsePngSize(png)).toEqual({ width: 1080, height: 2400 });
    expect(parsePngSize(new Uint8Array(10))).toBeNull();
    expect(parsePngSize(new Uint8Array(24))).toBeNull();
  });
});
