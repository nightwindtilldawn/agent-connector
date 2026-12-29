// An independent transparent surface for the curve outside the dock. The
// interactive window keeps its own hit region even while a flight is visible.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const file = join(import.meta.dirname, "flight.html");
const assets = new Set([file, join(import.meta.dirname, "flight-view.mjs")].map((path) => pathToFileURL(path).href));
const states = new Set(["observed", "queued", "accepted"]);
const label = (s) => typeof s === "string" && s.length <= 512 && !!s.trim();
const fits = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

function prepare(value, strip, screen) {
  if (value?.style !== "hud" || value.active !== true || value.enabled !== true || strip.isDestroyed() || !strip.isVisible()) return null;
  const f = value.flight;
  if (!f || typeof f.plane !== "boolean" || typeof f.vertical !== "boolean" || ![0.9, 1, 1.2].includes(f.scale) || !Array.isArray(f.routes)) return null;
  const dock = strip.getBounds();
  const zoom = strip.webContents.getZoomFactor();
  const { plane, vertical } = f;
  const scale = f.scale * zoom;
  const limit = vertical ? dock.height : dock.width;
  const routes = [];
  for (const r of f.routes.slice(0, 3)) {
    if (!states.has(r?.state) || !label(r.from) || !label(r.to) || !label(r.id)) continue;
    if (![r.a, r.b].every((n) => Number.isFinite(n) && n >= 0 && n * zoom <= limit)) continue;
    routes.push({ a: r.a * zoom, b: r.b * zoom, from: r.from, to: r.to, state: r.state, id: r.id });
  }
  if (!routes.length) return null;
  const area = screen.getDisplayMatching(dock).workArea;
  const depth = Math.ceil(188 * scale);
  for (const reverse of [false, true]) {
    const bounds = vertical
      ? { x: dock.x + (reverse ? -depth : dock.width), y: dock.y, width: depth, height: dock.height }
      : { x: dock.x, y: dock.y + (reverse ? -depth : dock.height), width: dock.width, height: depth };
    if (fits(bounds, area)) return { dock, bounds, frame: { vertical, plane, scale, routes, reverse } };
  }
  return null;
}

function surface(BrowserWindow) {
  const win = new BrowserWindow({
    width: 1,
    height: 1,
    show: false,
    frame: false,
    transparent: true,
    thickFrame: false,
    hasShadow: false,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    webPreferences: {
      partition: "notification-flight",
      preload: join(import.meta.dirname, "flight-preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  win.setIgnoreMouseEvents(true);
  const web = win.webContents;
  // This in-memory partition does not inherit engine cookies or header hooks.
  web.session.setPermissionCheckHandler(() => false);
  web.session.setPermissionRequestHandler((_web, _permission, callback) => callback(false));
  web.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !assets.has(details.url) }));
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  web.on("will-navigate", (event) => event.preventDefault());
  return win;
}

export function notificationFlight({ BrowserWindow, strip, screen }) {
  let win = null;
  let ready = false;
  let current = null;
  let expiry;
  let idle;
  function dispose() {
    clearTimeout(expiry);
    clearTimeout(idle);
    current = null;
    ready = false;
    const old = win;
    win = null;
    if (old && !old.isDestroyed()) old.destroy();
  }
  function hide() {
    clearTimeout(expiry);
    current = null;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) {
      win.hide();
      win.webContents.send("flight:hide");
    }
    idle ??= setTimeout(dispose, 5000);
  }
  function invalidated() {
    return strip.isDestroyed() || !strip.isVisible() || JSON.stringify(current.dock) !== JSON.stringify(strip.getBounds());
  }
  function appearance() {
    if (strip.isDestroyed() || !win || win.isDestroyed()) return;
    if (strip.isAlwaysOnTop() !== win.isAlwaysOnTop()) win.setAlwaysOnTop(strip.isAlwaysOnTop(), "floating");
    if (strip.getOpacity() !== win.getOpacity()) win.setOpacity(strip.getOpacity());
  }
  function render() {
    if (!current || !ready || !win || win.isDestroyed()) return;
    if (invalidated()) return hide();
    win.setBounds(current.bounds);
    appearance();
    win.webContents.send("flight:frame", current.frame);
    if (!win.isVisible()) win.showInactive();
  }
  function layout(value) {
    const next = prepare(value, strip, screen);
    if (!next) return hide();
    if (JSON.stringify(current) === JSON.stringify(next)) return appearance();
    current = next;
    clearTimeout(idle);
    idle = undefined;
    clearTimeout(expiry);
    expiry = setTimeout(hide, 2400);
    if (win) return render();
    const created = surface(BrowserWindow);
    win = created;
    const cleanup = () => {
      if (win === created) dispose();
    };
    created.once("closed", cleanup);
    created.webContents.once("render-process-gone", cleanup);
    created.loadFile(file).then(() => {
      if (win !== created) return;
      ready = true;
      render();
    }, cleanup);
  }
  strip.once("closed", dispose);
  strip.on("always-on-top-changed", appearance);
  strip.on("hide", hide);
  for (const event of ["move", "resize"])
    strip.on(event, () => {
      if (current && invalidated()) hide();
    });
  strip.webContents.on("did-start-loading", dispose);
  strip.webContents.on("render-process-gone", dispose);
  return {
    layout,
    get window() {
      return win;
    },
  };
}
