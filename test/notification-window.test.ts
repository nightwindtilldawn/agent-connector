import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { notificationOptions, notificationWindow } from "../app/notification-window.mjs";

const primary = { id: 14, workArea: { x: 0, y: 40, width: 1000, height: 800 } };
const secondary = { id: 72, workArea: { x: -800, y: 0, width: 800, height: 640 } };
const regular = { width: 320, height: 120, count: 1 };
const hud = { ...regular, style: "hud", width: 80, height: 300 };

function desktop(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ac-notifications-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "positions.json");
  const desktop = {
    file,
    monitors: [primary, secondary],
    cursor: { x: 0, y: 0 },
    zoom: 1,
    visible: false,
    front: false,
    minimized: false,
    dead: false,
    opacity: 1,
    topmost: true,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    moves: 0,
    appearances: 0,
    rooms: [] as unknown[][],
  };
  const strip = {
    isDestroyed: () => desktop.dead,
    isVisible: () => desktop.visible,
    getBounds: () => desktop.bounds,
    setBounds: (b: typeof desktop.bounds) => {
      desktop.bounds = b;
      desktop.moves++;
    },
    showInactive: () => {
      desktop.appearances++;
      desktop.visible = true;
    },
    hide: () => {
      desktop.visible = false;
    },
    setOpacity: (opacity: number) => {
      desktop.opacity = opacity;
    },
    setAlwaysOnTop: (topmost: boolean) => {
      desktop.topmost = topmost;
    },
    webContents: {
      getZoomFactor: () => desktop.zoom,
      send: (...args: unknown[]) => desktop.rooms.push(args),
    },
  };
  const screen = {
    getCursorScreenPoint: () => desktop.cursor,
    getAllDisplays: () => desktop.monitors,
    getPrimaryDisplay: () => primary,
    getDisplayNearestPoint: (p: { x: number }) => (p.x < 0 ? secondary : primary),
  };
  const workbench = () => ({
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => desktop.minimized,
    isFocused: () => desktop.front,
  });
  const start = () => notificationWindow({ strip, screen, workbench, file });
  const window = start();
  const drag = (x: number, y: number) => {
    desktop.cursor = { x: desktop.bounds.x + 10, y: desktop.bounds.y + 10 };
    window.drag("start");
    desktop.cursor = { x: x + 10, y: y + 10 };
    window.drag("move");
    window.drag("end");
  };
  return { state: desktop, window, start, drag };
}

test("one hidden sandboxed window shows inactive, preserving legacy background, always and activity-only behavior", (t) => {
  const opts = notificationOptions();
  assert.equal(opts.show, false);
  assert.equal(opts.frame, false);
  assert.equal(opts.thickFrame, false);
  assert.equal(opts.skipTaskbar, true);
  assert.equal(opts.webPreferences.nodeIntegration, false);
  assert.ok(opts.webPreferences.contextIsolation && opts.webPreferences.sandbox);
  const { window: w, state: s } = desktop(t);
  w.layout({ ...regular, count: 0 });
  assert.equal(s.visible, false);
  w.layout(regular);
  assert.equal(s.visible, true);
  assert.deepEqual(s.bounds, { x: 668, y: 52, width: 320, height: 120 });
  for (let i = 0; i < 50; i++) w.layout({ ...regular, count: i + 1 });
  assert.deepEqual([s.moves, s.appearances, s.rooms.length], [1, 1, 1]);
  s.front = true;
  w.update();
  assert.equal(s.visible, false);
  s.minimized = true;
  w.update();
  assert.equal(s.visible, true);
  s.minimized = false;
  w.layout({ ...regular, showWhen: "always" });
  assert.equal(s.visible, true);
  w.layout({ ...regular, count: 0, showWhen: "always" });
  assert.equal(s.visible, false);
  s.front = false;
  for (const activity of [{ finished: 1 }, { working: 1 }, { active: true }]) {
    w.layout({ ...hud, count: 0, ...activity });
    assert.equal(s.visible, true);
    w.layout({ ...hud, count: 0 });
    assert.equal(s.visible, false);
  }
  w.layout({ ...hud, count: 0, showWhen: "pinned" });
  assert.equal(s.visible, true);
  w.layout({ ...hud, height: 0, showWhen: "pinned" });
  assert.equal(s.visible, false);
  w.layout({ ...hud, enabled: false, showWhen: "pinned" });
  assert.equal(s.visible, false);
  assert.equal(existsSync(s.file), false);
});

test("drag saves only geometry per style, snaps, recovers on reconnect and survives restart", (t) => {
  const { window: w, state: s, drag, start } = desktop(t);
  w.layout(regular);
  drag(-795, 100);
  const first = { x: -788, y: 100, width: 320, height: 120 };
  assert.deepEqual(s.bounds, first);
  assert.deepEqual(s.rooms.at(-1), ["strip:room", 512, 776, "left"]);
  w.layout(hud);
  assert.deepEqual(s.bounds, { x: 908, y: 52, width: 80, height: 300 });
  drag(300, 530);
  const second = { x: 300, y: 528, width: 80, height: 300 };
  assert.deepEqual(s.bounds, second);
  assert.equal(s.rooms.at(-1)?.at(-1), "bottom");
  const stored = readFileSync(s.file, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ["hud", "monitor", "position", "reset", "traditional"]);
  const resumed = start();
  resumed.layout(regular);
  assert.deepEqual(s.bounds, first);
  s.monitors = [primary];
  resumed.displaysChanged();
  assert.deepEqual(s.bounds, { x: 668, y: 52, width: 320, height: 120 });
  assert.equal(readFileSync(s.file, "utf8"), stored);
  s.monitors = [primary, secondary];
  resumed.displaysChanged();
  assert.deepEqual(s.bounds, first);
  resumed.layout(hud);
  assert.deepEqual(s.bounds, second);
  resumed.layout({ ...regular, reset: 12 });
  assert.deepEqual(s.bounds, { x: 668, y: 52, width: 320, height: 120 });
  start().layout({ ...hud, reset: 12 });
  assert.deepEqual(s.bounds, { x: 908, y: 52, width: 80, height: 300 });
});

test("owner can disable snapping, manually dock either axis by keyboard and change displays", (t) => {
  const { window: w, state: s, drag } = desktop(t);
  w.layout({ ...hud, snap: false, topmost: false, opacity: 84 });
  assert.equal(s.topmost, false);
  assert.equal(s.opacity, 0.84);
  drag(2, 240);
  assert.deepEqual(s.bounds, { x: 2, y: 240, width: 80, height: 300 });
  assert.equal(s.rooms.at(-1)?.at(-1), undefined);
  w.dock("right");
  assert.equal(s.bounds.x, 908);
  assert.equal(s.rooms.at(-1)?.at(-1), "right");
  w.dock("top");
  assert.equal(s.bounds.y, 52);
  assert.equal(s.rooms.at(-1)?.at(-1), "top");
  w.layout({ ...hud, monitor: "72", position: "bottom-left" });
  assert.deepEqual(s.bounds, { x: -788, y: 328, width: 80, height: 300 });
  assert.equal(s.topmost, true);
  assert.equal(s.opacity, 1);
  w.layout({ ...hud, monitor: "72", position: "bottom-left", height: 110, stable: true });
  assert.equal(s.bounds.y, 328);
  w.layout({ ...hud, monitor: "72", position: "bottom-left", height: 110 });
  assert.equal(s.bounds.y, 518);
});

test("room and placement respect CSS zoom, tiny displays, offscreen coordinates and work area changes", (t) => {
  const { window: w, state: s, drag } = desktop(t);
  for (const zoom of [1, 1.25, 1.5, 1.75, 2]) {
    s.zoom = zoom;
    w.layout(regular);
    assert.deepEqual(s.rooms.at(-1), ["strip:room", Math.floor(640 / zoom), Math.floor(976 / zoom), "top"]);
    assert.equal(s.bounds.width, 320 * zoom);
    assert.equal(s.bounds.height, 120 * zoom);
  }
  drag(8999, 8999);
  assert.deepEqual(s.bounds, { x: 348, y: 588, width: 640, height: 240 });
  s.monitors = [{ id: 14, workArea: { x: 20, y: -60, width: 400, height: 240 } }];
  w.displaysChanged();
  assert.deepEqual(s.rooms.at(-1), ["strip:room", 96, 188, "bottom"]);
  assert.deepEqual(s.bounds, { x: 32, y: -24, width: 376, height: 192 });
});

test("bad positions, malformed layouts and stale drag events cannot reposition or resurrect the strip", (t) => {
  const { state: s, start } = desktop(t);
  writeFileSync(
    s.file,
    JSON.stringify({ position: "top-right", monitor: "primary", reset: 0, traditional: { corner: "top-left", display: "72", x: -1, y: 100 } }),
  );
  const w = start();
  w.layout({ ...regular, opacity: 0, position: "bogus", style: "unknown" });
  const initial = { x: 668, y: 52, width: 320, height: 120 };
  assert.deepEqual(s.bounds, initial);
  assert.equal(s.opacity, 0.6);
  w.dock("random");
  w.drag("start"); // cursor outside
  w.drag("move");
  w.drag("end");
  w.layout({ ...hud, width: Number.NaN });
  w.layout({ ...hud, count: Infinity });
  w.layout(null);
  assert.equal(s.moves, 1);
  s.cursor = { x: 680, y: 66 };
  w.drag("start");
  w.layout({ ...regular, enabled: false });
  s.cursor = { x: 20, y: 100 };
  w.drag("move");
  w.drag("end");
  w.dock("left");
  assert.equal(s.visible, false);
  assert.deepEqual(s.bounds, initial);
  s.dead = true;
  w.layout(hud);
  assert.equal(s.visible, false);
});
