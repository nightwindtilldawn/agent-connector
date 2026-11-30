// The strip window's only bridge to the app (app/main.mjs). Plain values only;
// the page stays sandboxed, with no Node. The app checks that each message
// comes from the strip, that a session key is well formed, and every value
// of a layout. Nothing here can approve, answer or change a request.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("strip", {
  /** Opens this session's conversation in the workbench. */
  open: (key) => ipcRenderer.send("strip:open", String(key)),
  /** What the strip drew (width, height, sessions waiting, working and finished) and the preferences that show and place it. */
  layout: (l) =>
    ipcRenderer.send("strip:layout", {
      width: Number(l?.width) || 0,
      height: Number(l?.height) || 0,
      count: Number(l?.count) || 0,
      working: Number(l?.working) || 0,
      finished: Number(l?.finished) || 0,
      enabled: l?.enabled !== false,
      showWhen: String(l?.showWhen ?? ""),
      position: String(l?.position ?? ""),
    }),
  /** How much height the strip may use on its screen; called again when screens change. */
  onRoom: (listener) => {
    ipcRenderer.on("strip:room", (_event, height) => listener(Number(height)));
  },
});
