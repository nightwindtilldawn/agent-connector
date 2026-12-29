// One native window for both presentations. Its bounds are the controls, never a
// desktop-sized animation canvas. The page owns content and preferences. Only
// main chooses a display or reads the cursor, in device-independent pixels.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function notificationOptions() {
  return {
    width: 340,
    height: 48,
    show: false,
    frame: false,
    // The default DWM resize frame catches clicks outside the visible client.
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    // showInactive never takes focus. Explicit interaction permits keyboard navigation.
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(import.meta.dirname, "strip-preload.cjs") },
  };
}

const sides = new Set(["left", "right", "top", "bottom"]);
const corners = new Set(["top-right", "top-left", "bottom-right", "bottom-left"]);
const displayId = (id) => typeof id === "string" && /^-?\d{1,20}$/.test(id);
const clamp = (n, min, max) => Math.min(max, Math.max(min, Math.round(n)));
const margin = 12;
const threshold = 24;

function readLayout(v) {
  if (![v?.width, v?.height, v?.count, v?.working ?? 0, v?.finished ?? 0].every(Number.isFinite)) return null;
  return {
    style: v.style === "hud" ? "hud" : "traditional",
    width: clamp(v.width, 24, 1440),
    height: clamp(v.height, 0, 4096),
    enabled: v.enabled !== false,
    showWhen: v.showWhen === "always" || v.showWhen === "pinned" ? v.showWhen : "background",
    active: v.count > 0 || v.working > 0 || v.finished > 0 || v.active === true,
    position: corners.has(v.position) ? v.position : "top-right",
    monitor: displayId(v.monitor) ? v.monitor : "primary",
    snap: v.snap !== false,
    topmost: v.topmost !== false,
    opacity: Number.isFinite(v.opacity) ? clamp(v.opacity, 60, 100) : 100,
    stable: v.stable === true,
    reset: Number.isSafeInteger(v.reset) && v.reset > 0 ? v.reset : 0,
  };
}

function loadPositions(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const result = { position: data.position, monitor: data.monitor, reset: data.reset };
    for (const style of ["traditional", "hud"]) {
      const p = data[style];
      if (displayId(p?.display) && corners.has(p.corner) && Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y) && p.x >= 0 && p.y >= 0)
        result[style] = { display: p.display, corner: p.corner, x: p.x, y: p.y, side: sides.has(p.side) ? p.side : undefined };
    }
    return result;
  } catch {
    return {};
  }
}

// Store distances to the nearest edges. Opening details grows inwards on a
// docked edge, and a taskbar move or a smaller display cannot strand the grip.
function anchor(display, bounds) {
  const a = display.workArea;
  const left = bounds.x - a.x;
  const right = a.width - left - bounds.width;
  const top = bounds.y - a.y;
  const bottom = a.height - top - bounds.height;
  const corner = (top <= bottom ? "top-" : "bottom-") + (left <= right ? "left" : "right");
  return { display: String(display.id), corner, x: Math.min(left, right), y: Math.min(top, bottom) };
}

function limit(n, extent, size) {
  return clamp(n, 0, extent - size);
}

function edge(n, extent, size, snap) {
  const available = extent - size;
  if (snap && available >= 2 * margin && Math.min(n, available - n) <= threshold) return n <= available / 2 ? margin : available - margin;
  return limit(n, extent, size);
}

function roomFor(display, zoom) {
  const a = display.workArea;
  return {
    width: Math.max(1, Math.floor((a.width - 2 * margin) / zoom)),
    height: Math.max(1, Math.floor(Math.min(a.height - 2 * margin, a.height * 0.8) / zoom)),
  };
}

export function notificationWindow({ strip, screen, workbench, file }) {
  let saved = loadPositions(file);
  let layout = null;
  let dragging = null;
  let previousRoom = null;
  let lastDisplay = null;
  let opacity = null;
  let topmost = null;

  function save() {
    try {
      writeFileSync(file, JSON.stringify(saved));
    } catch (error) {
      console.error(`[app] couldn't save notification positions: ${error.message}`);
    }
  }

  function displayFor() {
    if (dragging) return dragging.display;
    const displays = screen.getAllDisplays();
    const find = (id) => displays.find((d) => String(d.id) === id);
    return find(saved[layout?.style]?.display) ?? find(layout?.monitor) ?? screen.getPrimaryDisplay();
  }

  // A renderer sharing the Workbench's origin can inherit its page zoom.
  function room(force = true) {
    const display = displayFor();
    const custom = saved[layout?.style];
    const side = custom?.display === String(display.id) ? custom.side : layout?.position.split("-")[0];
    const result = { ...roomFor(display, strip.webContents.getZoomFactor()), side };
    if (force || result.side !== previousRoom?.side || result.height !== previousRoom?.height || result.width !== previousRoom?.width) {
      previousRoom = result;
      strip.webContents.send("strip:room", result.height, result.width, result.side);
    }
    return result;
  }

  function place(available, hold) {
    const display = displayFor();
    const a = display.workArea;
    const zoom = strip.webContents.getZoomFactor();
    const width = Math.min(a.width, Math.ceil(Math.min(layout.width, available.width) * zoom));
    const height = Math.min(a.height, Math.ceil(Math.min(layout.height, available.height) * zoom));
    const now = strip.getBounds();
    const custom = saved[layout.style];
    const p = custom?.display === String(display.id) ? custom : { corner: layout.position, x: margin, y: margin };
    let x = p.corner.endsWith("right") ? a.width - width - p.x : p.x;
    let y = p.corner.startsWith("bottom") ? a.height - height - p.y : p.y;
    if (dragging) {
      x = edge(dragging.x - a.x, a.width, width, layout.snap);
      y = edge(dragging.y - a.y, a.height, height, layout.snap);
    } else if (hold && lastDisplay === display.id && strip.isVisible()) {
      x = now.x - a.x;
      y = now.y - a.y;
    }
    x = a.x + limit(x, a.width, width);
    y = a.y + limit(y, a.height, height);
    lastDisplay = display.id;
    if (now.x !== x || now.y !== y || now.width !== width || now.height !== height) strip.setBounds({ x, y, width, height });
  }

  function update(hold = layout?.stable) {
    if (!layout || strip.isDestroyed()) return;
    const win = workbench();
    const front = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
    const shown = layout.showWhen === "pinned" || (layout.active && (layout.showWhen === "always" || !front));
    const available = room(false);
    if (!layout.enabled || !shown || !layout.height) {
      dragging = null;
      if (strip.isVisible()) strip.hide();
      return;
    }
    if (topmost !== layout.topmost) {
      topmost = layout.topmost;
      strip.setAlwaysOnTop(topmost, "floating");
    }
    if (opacity !== layout.opacity) {
      opacity = layout.opacity;
      strip.setOpacity(opacity / 100);
    }
    place(available, hold);
    if (!strip.isVisible()) strip.showInactive();
  }

  return {
    room,
    update: () => update(),
    displaysChanged() {
      dragging = null;
      update(false);
    },
    layout(value) {
      const next = readLayout(value);
      if (!next) return;
      // Explicit Settings changes supersede dragged positions in both styles.
      // Unplugging a display is temporary and must never rewrite the saved anchors.
      const changed = saved.position !== next.position || saved.monitor !== next.monitor || saved.reset !== next.reset;
      if (changed) {
        const hadCustom = saved.traditional || saved.hud;
        saved = { position: next.position, monitor: next.monitor, reset: next.reset };
        if (hadCustom) save();
      }
      const switched = next.style !== layout?.style;
      if (changed || switched) dragging = null;
      layout = next;
      update(!changed && !switched && next.stable);
    },
    dock(side) {
      if (!layout || !sides.has(side) || strip.isDestroyed() || !strip.isVisible()) return;
      dragging = null;
      const p = anchor(displayFor(), strip.getBounds());
      const [vertical, horizontal] = p.corner.split("-");
      if (side === "left" || side === "right") {
        p.corner = vertical + "-" + side;
        p.x = margin;
      } else {
        p.corner = side + "-" + horizontal;
        p.y = margin;
      }
      saved[layout.style] = { ...p, side };
      save();
      update(false);
    },
    drag(phase) {
      if (!layout || strip.isDestroyed() || !strip.isVisible()) return;
      if (phase === "start") {
        const p = screen.getCursorScreenPoint();
        const { x, y, width, height } = strip.getBounds();
        if (p.x < x || p.x >= x + width || p.y < y || p.y >= y + height) return;
        dragging = { display: displayFor(), x, y, dx: p.x - x, dy: p.y - y, moved: false };
      } else if (dragging && phase === "move") {
        const p = screen.getCursorScreenPoint();
        dragging.x = p.x - dragging.dx;
        dragging.y = p.y - dragging.dy;
        dragging.display = screen.getDisplayNearestPoint(p);
        dragging.moved = true;
        update();
      } else if (dragging && phase === "end") {
        if (dragging.moved) {
          const p = anchor(dragging.display, strip.getBounds());
          const [vertical, horizontal] = p.corner.split("-");
          const side = layout.snap && Math.min(p.x, p.y) <= threshold ? (p.x < p.y ? horizontal : vertical) : undefined;
          saved[layout.style] = { ...p, side };
          save();
        }
        dragging = null;
        update(false);
      }
    },
  };
}
