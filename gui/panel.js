// Native OpenCode side panel for the Android Emulator plugin.

"use strict";

const ui = require("@opencode/ui");

/**
 * @param {any} runtime
 * @param {I18nService} I18n
 * @returns {{ text: string, variant: "neutral" | "accent" | "subtle" | "warning" | "danger" | "success" }}
 */
function statusOf(runtime, I18n) {
  const state = runtime.state;
  const stream = runtime.getStream();
  if (!state.local) return { text: I18n.T("panel.badgeRemote"), variant: "warning" };
  if (state.busy === "booting") return { text: I18n.T("panel.badgeBooting"), variant: "warning" };
  if (state.busy === "connecting") return { text: I18n.T("panel.badgeConnecting"), variant: "warning" };
  if (state.busy === "detaching") return { text: I18n.T("panel.badgeDetaching"), variant: "subtle" };
  if (state.lease !== null) {
    if (stream.error !== "") return { text: I18n.T("panel.badgeOffline"), variant: "danger" };
    if (stream.image !== null) return { text: I18n.T("panel.badgeLive"), variant: "success" };
    return { text: I18n.T("panel.badgeConnecting"), variant: "warning" };
  }
  return { text: I18n.T("panel.badgeNoDevice"), variant: "subtle" };
}

/**
 * @param {any} runtime
 * @param {PanelProps} props
 * @param {I18nService} I18n
 */
function buildHeader(runtime, props, I18n) {
  const status = statusOf(runtime, I18n);
  return ui.row(
    { key: "header", w: "full", align: "center", justify: "between", gap: 8 },
    [
      ui.row({ key: "header-title", align: "center", gap: 6 }, [
        ui.icon("device", { key: "header-icon", size: 16, color: "icon-base" }),
        ui.text(I18n.T("panel.title"), {
          key: "header-text",
          size: 13,
          weight: "semibold",
          color: "text-strong",
        }),
      ]),
      ui.badge({ key: "status-badge", text: status.text, variant: status.variant }),
    ],
  );
}

/**
 * @param {any} runtime
 * @param {I18nService} I18n
 * @param {View} view
 */
function buildDeviceBar(runtime, I18n, view) {
  const state = runtime.state;
  const choices = runtime.getChoices();
  const currentChoice = runtime.getCurrentChoice();
  const busy = state.busy !== null;
  const selected = state.selected.length > 0 ? state.selected : undefined;
  const select = ui.select({
    key: "device-select",
    value: selected,
    options: choices,
    placeholder: I18n.T("panel.selectPlaceholder"),
    disabled: busy || state.loadingDevices,
    grow: 1,
    onChange: view.Handler((event) => {
      runtime.selectChoice(typeof event.value === "string" ? event.value : "");
    }),
  });
  const refresh = ui.iconButton({
    key: "device-refresh",
    icon: "refresh",
    size: "small",
    label: I18n.T("panel.refresh"),
    help: I18n.T("panel.refresh"),
    disabled: busy || state.loadingDevices,
    onPress: view.Handler(() => {
      void runtime.refreshDevices();
    }),
  });
  const children = [select, refresh];
  if (state.busy !== null) {
    const busyText =
      state.busy === "booting"
        ? I18n.T("panel.busyBooting")
        : state.busy === "detaching"
          ? I18n.T("panel.busyDetaching")
          : I18n.T("panel.busyConnecting");
    children.push(
      ui.button({
        key: "device-busy",
        text: busyText,
        size: "small",
        variant: "primary",
        loading: true,
      }),
    );
  } else if (state.lease !== null && state.selected === currentChoice && state.selected !== "") {
    children.push(
      ui.button({
        key: "device-detach",
        text: I18n.T("panel.detach"),
        size: "small",
        variant: "neutral",
        onPress: view.Handler(() => {
          void runtime.detach();
        }),
      }),
    );
  } else {
    const isAvd = state.selected.startsWith("avd:");
    children.push(
      ui.button({
        key: "device-attach",
        text: isAvd ? I18n.T("panel.attachBoot") : I18n.T("panel.attach"),
        size: "small",
        variant: "primary",
        disabled: state.selected.length === 0,
        onPress: view.Handler(() => {
          void runtime.attachSelected();
        }),
      }),
    );
  }
  return ui.row({ key: "device-bar", w: "full", align: "center", gap: 6 }, children);
}

/**
 * @param {any} runtime
 * @param {I18nService} I18n
 */
function buildWarnings(runtime, I18n) {
  const state = runtime.state;
  /** @type {string[]} */
  const lines = [];
  if (state.syncError !== "") lines.push(state.syncError);
  for (const entry of state.listErrors) lines.push(entry);
  if (state.actionError !== "") lines.push(state.actionError);
  if (lines.length === 0) return null;
  return ui.col(
    { key: "warnings", w: "full", gap: 2 },
    lines.slice(0, 3).map((line, index) =>
      ui.text(line, {
        key: `warning-${index}`,
        size: 11,
        color: "status-danger",
      }),
    ),
  );
}

/**
 * @param {any} runtime
 * @param {I18nService} I18n
 * @param {View} view
 */
function buildEmptyState(runtime, I18n, view) {
  const state = runtime.state;
  const online = state.devices.filter(
    (/** @type {any} */ device) => device && device.state === "device" && device.busy !== true,
  ).length;
  const stoppedAvds = state.avds.filter(
    (/** @type {any} */ avd) => avd && avd.running !== true,
  ).length;
  const notes = [];
  if (state.tools.adb !== true) notes.push(I18n.T("panel.adbMissing"));
  if (state.tools.emulator !== true && stoppedAvds > 0) {
    notes.push(I18n.T("panel.emulatorMissing"));
  }
  const children = [
    ui.icon("device", { key: "empty-icon", size: 30, color: "icon-weaker" }),
    ui.text(I18n.T("panel.emptyTitle"), {
      key: "empty-title",
      size: 13,
      weight: "semibold",
      color: "text-strong",
    }),
    ui.text(I18n.T("panel.emptyBody"), {
      key: "empty-body",
      size: 12,
      color: "text-weak",
    }),
    ui.text(I18n.T("panel.summary", { devices: online, avds: stoppedAvds }), {
      key: "empty-summary",
      size: 11,
      color: "text-weaker",
    }),
  ];
  if (notes.length > 0) {
    children.push(
      ui.col(
        { key: "empty-notes", gap: 2, align: "center" },
        notes.map((line, index) =>
          ui.text(line, {
            key: `empty-note-${index}`,
            size: 11,
            color: "status-warning",
          }),
        ),
      ),
    );
  }
  children.push(
    ui.button({
      key: "empty-refresh",
      text: I18n.T("panel.refresh"),
      size: "small",
      variant: "neutral",
      disabled: runtime.state.busy !== null || runtime.state.loadingDevices,
      onPress: view.Handler(() => {
        void runtime.refreshDevices();
      }),
    }),
  );
  return ui.frame(
    {
      key: "empty-state",
      w: "full",
      grow: 1,
      minH: 180,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      radius: 10,
      align: "center",
      justify: "center",
      gap: 8,
      pad: 16,
    },
    children,
  );
}

/**
 * @param {any} runtime
 * @param {I18nService} I18n
 * @param {View} view
 */
function buildDeviceView(runtime, I18n, view) {
  const state = runtime.state;
  const lease = state.lease;
  const stream = runtime.getStream();
  const screen = ui.surface({
    key: "screen",
    image: stream.image !== null ? stream.image : undefined,
    fit: "contain",
    w: "full",
    grow: 1,
    minH: 220,
    focusable: true,
    placeholder: "bg-weak",
    radius: 8,
    label: I18n.T("panel.screenLabel", { serial: lease.serial }),
    onPointerDown: view.Handler((event) => runtime.onPointerDown(event)),
    onPointerMove: view.Handler((event) => runtime.onPointerMove(event)),
    onPointerUp: view.Handler((event) => runtime.onPointerUp(event)),
    onScroll: view.Handler((event) => runtime.onScroll(event)),
    onKeyDown: view.Handler((event) => runtime.onKeyDown(event)),
  });

  /** @type {string} */
  let streamLabel;
  /** @type {Color} */
  let streamColor;
  if (stream.error !== "") {
    streamLabel = stream.error.length > 90 ? `${stream.error.slice(0, 89)}…` : stream.error;
    streamColor = "status-danger";
  } else if (stream.image !== null) {
    streamLabel =
      I18n.T("panel.frameInfo", {
        width: stream.width,
        height: stream.height,
        fps: stream.fps.toFixed(1),
      }) +
      (stream.backend
        ? ` · ${stream.backend === "screenrecord" ? "MJPEG" : stream.backend}`
        : "");
    streamColor = "text-weak";
  } else {
    streamLabel = I18n.T("panel.connecting", { serial: lease.serial });
    streamColor = "text-weak";
  }
  const deviceBits = [
    lease.serial,
    lease.avdName ? I18n.T("device.avd") + " " + lease.avdName : lease.model ?? "",
  ].filter(Boolean);
  const status = ui.row(
    { key: "screen-status", w: "full", align: "center", justify: "between", gap: 8 },
    [
      ui.text(streamLabel, { key: "stream-label", size: 11, color: streamColor }),
      ui.text(deviceBits.join(" · "), {
        key: "device-label",
        size: 11,
        color: "text-weaker",
      }),
    ],
  );

  const disabled = state.busy !== null;
  /** @param {string} key @param {string} iconKey @param {string} labelKey */
  function navButton(key, iconKey, labelKey) {
    return ui.iconButton({
      key: `nav-${key}`,
      icon: iconKey,
      size: "normal",
      label: I18n.T(labelKey),
      help: I18n.T(labelKey),
      disabled,
      onPress: view.Handler(() => {
        void runtime.performAction({ kind: "key", key });
      }),
    });
  }
  const dock = ui.row(
    { key: "dock", w: "full", align: "center", justify: "center", gap: 10 },
    [
      navButton("back", "back", "panel.back"),
      navButton("home", "home", "panel.home"),
      navButton("recents", "recents", "panel.recents"),
    ],
  );

  return ui.col({ key: "device-view", w: "full", grow: 1, gap: 8 }, [
    screen,
    status,
    dock,
  ]);
}

/**
 * @param {any} runtime
 * @param {PanelProps} props
 * @param {I18nService} I18n
 * @param {View} view
 */
function buildPanel(runtime, props, I18n, view) {
  const state = runtime.state;
  const children = [buildHeader(runtime, props, I18n)];
  if (!state.local) {
    children.push(
      ui.frame(
        {
          key: "remote-note",
          w: "full",
          grow: 1,
          minH: 160,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          radius: 10,
          align: "center",
          justify: "center",
          gap: 8,
          pad: 16,
        },
        [
          ui.icon("device", { key: "remote-icon", size: 28, color: "icon-weaker" }),
          ui.text(I18n.T("panel.remoteTitle"), {
            key: "remote-title",
            size: 13,
            weight: "semibold",
            color: "text-strong",
          }),
          ui.text(I18n.T("panel.remoteUnsupported"), {
            key: "remote-body",
            size: 12,
            color: "text-weak",
          }),
        ],
      ),
    );
    return ui.col({ key: "root", w: "full", h: "full", fill: "bg-base", gap: 8, pad: 10 }, children);
  }
  children.push(buildDeviceBar(runtime, I18n, view));
  const warnings = buildWarnings(runtime, I18n);
  if (warnings !== null) children.push(warnings);
  if (state.lease === null) {
    children.push(buildEmptyState(runtime, I18n, view));
  } else {
    children.push(buildDeviceView(runtime, I18n, view));
  }
  return ui.col({ key: "root", w: "full", h: "full", fill: "bg-base", gap: 8, pad: 10 }, children);
}

/**
 * Shows or hides a panel in the current layout. The contract exposes both
 * "selected" (the tab is active) and "visible" (the pane is on screen); accept
 * either so an active tab never stays stuck waiting for a layout state that
 * may not fire a new render.
 * @param {LayoutService | undefined} Layout
 * @param {string} sessionId
 * @returns {boolean}
 */
function isPanelVisible(Layout, sessionId) {
  if (Layout === undefined) return true;
  try {
    const state = Layout.PanelState("android", sessionId);
    return state === "selected" || state === "visible";
  } catch {
    return true;
  }
}

/**
 * @param {{
 *   runtime: any,
 *   view: View,
 *   props: PanelProps,
 *   I18n: I18nService,
 *   changed: ScriptSignal<any[]>,
 *   Layout?: LayoutService,
 * }} env
 */
function renderPanel(env) {
  const { runtime, view, props, I18n, changed } = env;
  const locale = I18n.Locale().id;
  let panelState = "visible";
  if (env.Layout !== undefined) {
    try {
      panelState = env.Layout.PanelState("android", props.sessionId);
    } catch {
      panelState = "visible";
    }
  }
  const visible = props.active === true && isPanelVisible(env.Layout, props.sessionId);
  task.defer(() => {
    runtime.reconcile(props.sessionId, visible, props.directory);
  });
  const version = [
    visible ? "1" : "0",
    panelState,
    String(props.width),
    String(props.height),
    locale,
    String(changed.Version()),
  ].join("|");
  return view.Memo(`android-panel-${props.sessionId}`, version, () => buildPanel(runtime, props, I18n, view));
}

module.exports = { renderPanel, isPanelVisible };
