// The workbench window's bridge to the app (app/main.mjs): the global shortcut
// only, for Settings → Notifications. Plain values; the page stays sandboxed,
// with no Node. The app checks that each call comes from the workbench window
// and that a shortcut is one it accepts.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agentConnector", {
  shortcut: {
    /** The shortcut that works now, and the last problem, if any. */
    get: () => ipcRenderer.invoke("shortcut:get"),
    /** A new shortcut, or null for none; the current one stays until the new one is registered. */
    set: (accelerator) => ipcRenderer.invoke("shortcut:set", accelerator === null ? null : String(accelerator)),
  },
});
