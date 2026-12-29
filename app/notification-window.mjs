// One interactive window for both presentations. Its bounds are the controls, never a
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
    transparent: true,
    hasShadow: false,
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
  // The HUD supplies the bar first, then its optional floating detail card.
  // Accept no arbitrary masks or off-window rectangles from a renderer.
  const surfaces = v.style === "hud" ? v.surfaces : undefined;
  if (surfaces !== undefined) {
    if (!Array.isArray(surfaces) || surfaces.length < 1 || surfaces.length > 2) return null;
    for (const r of surfaces) {
      if (![r?.x, r?.y, r?.width, r?.height].every(Number.isFinite)) return null;
      if (r.x < 0 || r.y < 0 || r.width < 1 || r.height < 1 || r.x + r.width > v.width + 1 || r.y + r.height > v.height + 1) return null;
    }
  }
  return {
    style: v.style === "hud" ? "hud" : "traditional",
    surfaces,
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

// setShape clips painting as well as native input. Use DIPs and clip both
// ends independently when the work area shrinks before the renderer reflows.
function regions(surfaces, zoom, width, height) {
  const result = [];
  for (const r of surfaces ?? []) {
    const x = clamp(r.x * zoom, 0, width);
    const y = clamp(r.y * zoom, 0, height);
    const right = clamp((r.x + r.width) * zoom, x, width);
    const bottom = clamp((r.y + r.height) * zoom, y, height);
    if (right > x && bottom > y) result.push({ x, y, width: right - x, height: bottom - y });
  }
  return result;
}

export function notificationWindow({ strip, screen, workbench, file }) {
  let saved = loadPositions(file);
  let layout = null;
  let dragging = null;
  let previousRoom = null;
  let lastDisplay = null;
  let opacity = null;
  let topmost = null;
  let shape = [];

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
    const zoom = strip.webContents.getZoomFactor();
    // Snap orientation and available space are separate. An explicitly vertical
    // bar in the top-right corner still opens its detail to the left.
    const p = custom?.display === String(display.id) ? custom : null;
    const anchor =
      layout?.style === "hud" ? { corner: p?.corner ?? layout.position, inset: Math.max(0, Math.floor(((p?.x ?? margin) - margin) / zoom)) } : undefined;
    const result = { ...roomFor(display, zoom), side, anchor };
    if (
      force ||
      result.anchor?.corner !== previousRoom?.anchor?.corner ||
      result.anchor?.inset !== previousRoom?.anchor?.inset ||
      result.side !== previousRoom?.side ||
      result.height !== previousRoom?.height ||
      result.width !== previousRoom?.width
    ) {
      previousRoom = result;
      strip.webContents.send("strip:room", result.height, result.width, result.side, ...(anchor ? [anchor] : []));
    }
    return result;
  }

  function barBounds() {
    const b = strip.getBounds(),
      bar = shape[0];
    return bar ? { x: b.x + bar.x, y: b.y + bar.y, width: bar.width, height: bar.height } : b;
  }

  function place(available, hold) {
    const display = displayFor();
    const a = display.workArea;
    const zoom = strip.webContents.getZoomFactor();
    const width = Math.min(a.width, Math.ceil(Math.min(layout.width, available.width) * zoom));
    const height = Math.min(a.height, Math.ceil(Math.min(layout.height, available.height) * zoom));
    const next = regions(layout.surfaces, zoom, width, height);
    const now = strip.getBounds();
    const custom = saved[layout.style];
    const p = custom?.display === String(display.id) ? custom : { corner: layout.position, x: margin, y: margin };
    const bar = next[0] ?? { width, height, x: 0, y: 0 };
    let x = (p.corner.endsWith("right") ? a.width - bar.width - p.x : p.x) - bar.x;
    let y = (p.corner.startsWith("bottom") ? a.height - bar.height - p.y : p.y) - bar.y;
    if (dragging) {
      x = edge(dragging.x - a.x, a.width, width, layout.snap);
      y = edge(dragging.y - a.y, a.height, height, layout.snap);
    } else if (hold && lastDisplay === display.id && strip.isVisible()) {
      // Growing a card above or to the left must not displace the bar.
      x = now.x - a.x + (shape[0]?.x ?? 0) - (next[0]?.x ?? 0);
      y = now.y - a.y + (shape[0]?.y ?? 0) - (next[0]?.y ?? 0);
    }
    x = a.x + limit(x, a.width, width);
    y = a.y + limit(y, a.height, height);
    if (now.x !== x || now.y !== y || now.width !== width || now.height !== height) strip.setBounds({ x, y, width, height });
    if (JSON.stringify(next) !== JSON.stringify(shape) || (next.length && lastDisplay !== display.id)) {
      strip.setShape(next); // [] restores the normal rectangular window.
      shape = next;
    }
    lastDisplay = display.id;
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
      // A DPI change can leave both the display id and the DIP rectangles
      // unchanged. Reinstall the physical input region at the new scale.
      lastDisplay = null;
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
      const p = anchor(displayFor(), barBounds());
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
          const p = anchor(dragging.display, barBounds());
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
