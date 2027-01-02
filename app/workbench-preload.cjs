// The workbench window's bridge to the app (app/main.mjs): the global shortcut,
// for Settings → Notifications, and the theme the page shows, for the title bar. Plain values; the page stays sandboxed,
// with no Node. The app checks that each call comes from the workbench window
// and that a shortcut is one it accepts.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agentConnector", {
  /** The theme the page shows ("light" or "dark"), so the title bar's controls match it. */
  theme: { set: (theme) => ipcRenderer.send("theme:set", String(theme)) },
  ...(process.platform === "win32" && process.isMainFrame
    ? {
        openApiChat: (provider) => ipcRenderer.invoke("api-setup:open", provider, true),
        apiSpending: () => ipcRenderer.invoke("api-setup:summary"),
        editApiLimits: (provider) => ipcRenderer.invoke("api-setup:open", provider, false, "limits"),
        openApiReporting: (provider) => ipcRenderer.invoke("api-setup:open", provider, true, "reporting"),
        openApiSetup: (provider) => ipcRenderer.invoke("api-setup:open", provider),
        openUsageKey: (source) => ipcRenderer.invoke("usage-key:open", source),
      }
    : {}),
  setupAgent: (request) => ipcRenderer.invoke("agents:setup", request),
  displays: () => ipcRenderer.invoke("notifications:displays"),
  shortcut: {
    /** The shortcut that works now, and the last problem, if any. */
    get: () => ipcRenderer.invoke("shortcut:get"),
    /** A new shortcut, or null for none; the current one stays until the new one is registered. */
    set: (accelerator) => ipcRenderer.invoke("shortcut:set", accelerator === null ? null : String(accelerator)),
  },
});
