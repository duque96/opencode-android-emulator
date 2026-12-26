// Android Emulator GUI window half (OpenCode Desktop plugin contract 1.22).

"use strict";

const plugin = require("@opencode/plugin");
const { resolveGuiOptions } = require("./options");
const { renderPanel, isPanelVisible } = require("./panel");
const { createRuntime } = require("./state");

/**
 * @param {WindowContext} ctx
 * @param {string} name
 * @returns {any}
 */
function optionalService(ctx, name) {
  try {
    return ctx.GetService(/** @type {any} */ (name));
  } catch {
    return null;
  }
}

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n");
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Process = optionalService(ctx, "Process");
  const Images = optionalService(ctx, "Images");
  const options = resolveGuiOptions(ctx.options);
  const changed = ctx.CreateSignal();

  const runtime = createRuntime({ Server, Process, Images, I18n, options, changed });

  ctx.AddPanel({
    id: "android",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    icon: "device",
    width: 420,
    launcher: true,
    render: (view, props) => renderPanel({ runtime, view, props, I18n, changed, Layout }),
    onFocus: (props) => {
      task.defer(() => {
        runtime.reconcile(props.sessionId, isPanelVisible(Layout, props.sessionId), props.directory);
      });
    },
    onClose: (props) => {
      runtime.reconcile(props.sessionId, false, props.directory);
    },
  });

  ctx.AddCommand({
    id: "open",
    title: I18n.T("command.open"),
    description: I18n.T("command.description"),
    keywords: "android emulator adb mobile flutter device",
    group: I18n.T("command.group"),
    bind: "mod+alt+a",
    slash: { name: "android" },
    requiresSession: true,
    run: () => {
      Layout.TogglePanel("android");
    },
  });

  ctx.Disposing.Connect(() => {
    runtime.dispose();
  });

  // The agent asks the server plugin to open/close the panel (android_panel);
  // the server emits a live RPC event and every connected Desktop window
  // reacts by opening the panel for the originating session.
  const panelEvents = Server.OnEvent("rpc.android-emulator.panel");
  panelEvents.Connect((event) => {
    const data =
      event && typeof event === "object" && event.data && typeof event.data === "object"
        ? /** @type {Record<string, any>} */ (event.data)
        : {};
    const action = typeof data.action === "string" ? data.action : "open";
    const sessionId =
      typeof data.sessionID === "string" && data.sessionID.length > 0 ? data.sessionID : undefined;
    const options = sessionId !== undefined ? { sessionId } : undefined;
    try {
      if (action === "close") {
        Layout.ClosePanel("android", options);
      } else if (action === "toggle") {
        Layout.TogglePanel("android", options);
      } else {
        Layout.OpenPanel("android", options);
      }
    } catch {
      // A window without the panel (e.g. a different server) ignores the event.
    }
  });
});
