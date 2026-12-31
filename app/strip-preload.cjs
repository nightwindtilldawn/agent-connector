// The strip window's only bridge to the app (app/main.mjs). Plain values only;
// the page stays sandboxed, with no Node. The app checks that each message
// comes from the strip, that a session key is well formed, and every value
// of a layout. Nothing here can approve, answer or change a request.
const { contextBridge, ipcRenderer } = require("electron");

// The first layout can run before React installs its effect. Retain only the
// latest dimensions, and replace the listener when StrictMode mounts twice.
let room = null;
let notify = null;
ipcRenderer.on("strip:room", (_event, height, width, side, anchor) => {
  room = [Number(height), Number(width), side, anchor];
  notify?.(...room);
});

contextBridge.exposeInMainWorld("strip", {
  /** Opens this session's conversation in the workbench. */
  open: (key) => ipcRenderer.send("strip:open", String(key)),
  chime: () => ipcRenderer.send("strip:chime"),
  dock: (side) => ipcRenderer.send("strip:dock", String(side)),
  drag: (phase) => ipcRenderer.send("strip:drag", String(phase)),
  /** What the strip drew (width, height, sessions waiting, working and finished) and the preferences that show and place it. */
  layout: (l) =>
    ipcRenderer.send("strip:layout", {
      width: Number(l?.width) || 0,
      height: Number(l?.height) || 0,
      count: Number(l?.count) || 0,
      working: Number(l?.working) || 0,
      finished: Number(l?.finished) || 0,
      enabled: l?.enabled !== false,
      style: String(l?.style ?? ""),
      vertical: l?.vertical === true,
      renderedEdge: String(l?.renderedEdge ?? ""),
      // Keep a third entry only so main can reject oversized surface lists.
      surfaces: Array.isArray(l?.surfaces) ? l.surfaces.slice(0, 3).map((r) => ({ x: r?.x, y: r?.y, width: r?.width, height: r?.height })) : undefined,
      flight:
        l?.flight && Array.isArray(l.flight.routes)
          ? {
              plane: l.flight.plane,
              vertical: l.flight.vertical,
              scale: l.flight.scale,
              routes: l.flight.routes.slice(0, 3).map(({ a, b, from, to, id, state }) => ({ a, b, from, to, id, state })),
            }
          : undefined,
      active: l?.active === true,
      snap: l?.snap !== false,
      stable: l?.stable === true,
      topmost: l?.topmost !== false,
      opacity: Number(l?.opacity),
      monitor: String(l?.monitor ?? ""),
      reset: Number(l?.reset),
      showWhen: String(l?.showWhen ?? ""),
      position: String(l?.position ?? ""),
    }),
  /** How much space the strip may use on its screen; called again when screens change. */
  onRoom: (listener) => {
    if (typeof listener !== "function") return;
    notify = listener;
    if (room) listener(...room);
    return () => {
      if (notify === listener) notify = null;
    };
  },
});
