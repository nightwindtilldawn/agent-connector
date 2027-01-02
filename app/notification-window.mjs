// One interactive window for both presentations. Its bounds are the controls, never a
// desktop-sized animation canvas. The page owns content and preferences. Only
// main chooses a display or reads the cursor, in device-independent pixels.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dragEdge, grabPoint, snapDistance } from "./notification-drag.mjs";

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
    vertical: v.style === "hud" && v.vertical === true,
    renderedEdge: sides.has(v.renderedEdge) ? v.renderedEdge : undefined,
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
  if (snap && available >= 2 * margin && Math.min(n, available - n) <= snapDistance) return n <= available / 2 ? margin : available - margin;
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
  let landing = null;
  let previousRoom = null;
  let lastDisplay = null;
  let opacity = null;
  let topmost = null;
  let shape = [];
  // Fractional DPI can round the native rectangle outwards by a DIP on
  // readback. Reuse the requested DIPs so releasing cannot move the bar.
  let placed = null;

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
    // A default corner places the original list without forcing it into a row.
    const side = dragging?.moved
      ? dragging.side
      : custom?.display === String(display.id)
        ? custom.side
        : layout?.style === "hud"
          ? layout.position.split("-")[0]
          : undefined;
    const zoom = strip.webContents.getZoomFactor();
    // Snap orientation and available space are separate. An explicitly vertical
    // bar in the top-right corner still opens its detail to the left.
    const p = custom?.display === String(display.id) ? custom : null;
    const point = dragging?.moved && layout?.surfaces ? dragging.point : null;
    const a = display.workArea;
    const corner = point
      ? (point.y < a.y + a.height / 2 ? "top-" : "bottom-") + (point.x < a.x + a.width / 2 ? "left" : "right")
      : (p?.corner ?? layout?.position);
    const anchor = layout?.style === "hud" ? { corner, inset: point ? 0 : Math.max(0, Math.floor(((p?.x ?? margin) - margin) / zoom)) } : undefined;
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
    const b = placed ?? strip.getBounds(),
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
    const now = placed ?? strip.getBounds();
    const custom = saved[layout.style];
    const p = custom?.display === String(display.id) ? custom : { corner: layout.position, x: margin, y: margin };
    const bar = next[0] ?? { width, height, x: 0, y: 0 };
    let x = (p.corner.endsWith("right") ? a.width - bar.width - p.x : p.x) - bar.x;
    let y = (p.corner.startsWith("bottom") ? a.height - bar.height - p.y : p.y) - bar.y;
    if (dragging?.moved) {
      const { point, snap, grab } = dragging;
      const offset = grab(bar, layout.vertical);
      x = edge(point.x - a.x - offset.x, a.width, bar.width, layout.snap);
      y = edge(point.y - a.y - offset.y, a.height, bar.height, layout.snap);
      // Stay under the pointer even at a corner. Outside the work area
      // (for example, over the taskbar), keep the normal dock margin.
      if (snap === "left") x = margin;
      if (snap === "right") x = a.width - margin - bar.width;
      if (snap === "top") y = margin;
      if (snap === "bottom") y = a.height - margin - bar.height;
      const px = point.x - a.x;
      const py = point.y - a.y;
      if (px >= 0 && px < a.width) x = clamp(x, px - bar.width + 1, px);
      if (py >= 0 && py < a.height) y = clamp(y, py - bar.height + 1, py);
      x -= bar.x;
      y -= bar.y;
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
    placed = { x, y, width, height };
    lastDisplay = display.id;
  }

  function update(hold = layout?.stable) {
    if (!layout || strip.isDestroyed()) return;
    const win = workbench();
    const front = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
    const shown = layout.showWhen === "pinned" || (layout.active && (layout.showWhen === "always" || !front));
    const available = room(false);
    if (!layout.enabled || !shown || !layout.height) {
      dragging = landing = null;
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

  function finish(drag) {
    const p = anchor(drag.display, barBounds());
    saved[layout.style] = { ...p, side: drag.side };
    save();
  }

  return {
    room,
    update: () => update(),
    displaysChanged() {
      dragging = landing = null;
      // A DPI change can leave both the display id and the DIP rectangles
      // unchanged. Reinstall the physical input region at the new scale.
      placed = null;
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
      // On a style change the first paint can still have the other style's
      // dimensions. Apply the saved anchor again as the correct layout arrives.
      const reflow = next.renderedEdge !== layout?.renderedEdge || next.vertical !== layout?.vertical;
      if (changed || switched || next.snap !== layout?.snap) dragging = landing = null;
      layout = next;
      // A fast release can beat the resized renderer's response. Re-anchor
      // once with the measured bar before accepting ordinary layout updates.
      if (landing && next.renderedEdge === landing.side) {
        dragging = landing;
        landing = null;
        update(false);
        if (dragging) finish(dragging);
        dragging = null;
      } else update(!changed && !switched && !reflow && next.stable);
    },
    dock(side) {
      if (!layout || !sides.has(side) || strip.isDestroyed() || !strip.isVisible()) return;
      dragging = landing = null;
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
        const bar = barBounds();
        if (p.x < bar.x || p.x >= bar.x + bar.width || p.y < bar.y || p.y >= bar.y + bar.height) return;
        landing = null;
        const display = displayFor();
        const custom = saved[layout.style];
        dragging = {
          display,
          point: p,
          grab: grabPoint(bar, p, layout.vertical),
          moved: false,
          side: custom?.display === String(display.id) ? custom.side : undefined,
        };
      } else if (dragging && phase === "move") {
        const point = screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(point);
        const a = display.workArea;
        const snap = layout.snap ? dragEdge(a, point, dragging.display.id === display.id ? dragging.snap : undefined) : undefined;
        // A bar that already lies along an edge can snap by its outer
        // boundary too. Never rotate from a resized surface's bounds.
        if (snap) dragging.side = snap;
        else if (layout.snap && layout.style === "hud" && !layout.vertical && dragging.side !== "left" && dragging.side !== "right") {
          const bar = barBounds();
          const top = point.y - a.y - dragging.grab(bar, false).y;
          if (top <= snapDistance) dragging.side = "top";
          else if (a.height - top - bar.height <= snapDistance) dragging.side = "bottom";
        }
        Object.assign(dragging, { point, display, snap, moved: true });
        update();
      } else if (dragging && (phase === "end" || phase === "cancel")) {
        const drag = dragging;
        dragging = null;
        if (!drag.moved) return;
        if (phase === "end") {
          finish(drag);
          if (layout.renderedEdge !== drag.side) landing = drag;
        }
        update(false);
      }
    },
  };
}
