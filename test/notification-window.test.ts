import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { dragEdge } from "../app/notification-drag.mjs";
import { notificationOptions, notificationWindow } from "../app/notification-window.mjs";
import { notificationFlight } from "../app/notification-flight.mjs";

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
    shapes: [] as { x: number; y: number; width: number; height: number }[][],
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
    setShape: (regions: (typeof desktop.bounds)[]) => desktop.shapes.push(regions),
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
    isVisible: (): boolean => true,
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
  assert.equal(opts.transparent, true);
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
  assert.equal(s.rooms.at(-1)?.[3], "bottom");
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
  assert.equal(s.rooms.at(-1)?.[3], undefined);
  w.dock("right");
  assert.equal(s.bounds.x, 908);
  assert.equal(s.rooms.at(-1)?.[3], "right");
  w.dock("top");
  assert.equal(s.bounds.y, 52);
  assert.equal(s.rooms.at(-1)?.[3], "top");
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
    assert.deepEqual(s.rooms.at(-1), ["strip:room", Math.floor(640 / zoom), Math.floor(976 / zoom), undefined]);
    assert.equal(s.bounds.width, 320 * zoom);
    assert.equal(s.bounds.height, 120 * zoom);
  }
  drag(989, 829);
  assert.deepEqual(s.bounds, { x: 360, y: 600, width: 640, height: 240 });
  drag(8999, 8999);
  assert.deepEqual(s.bounds, { x: 348, y: 588, width: 640, height: 240 });
  s.monitors = [{ id: 14, workArea: { x: 20, y: -60, width: 400, height: 240 } }];
  w.displaysChanged();
  assert.deepEqual(s.rooms.at(-1), ["strip:room", 96, 188, "bottom"]);
  assert.deepEqual(s.bounds, { x: 32, y: -24, width: 376, height: 192 });
});

test("edge intent follows the pointer with separate entry, exit and corner thresholds", () => {
  for (const area of [primary.workArea, secondary.workArea]) {
    const edge = (x: number, y: number, previous?: string) => dragEdge(area, { x: area.x + x, y: area.y + y }, previous);
    assert.equal(edge(25, 90), undefined);
    assert.equal(edge(24, 90), "left");
    assert.equal(edge(44, 90, "left"), "left");
    assert.equal(edge(45, 90, "left"), undefined);
    assert.equal(edge(12, 10, "left"), "left");
    assert.equal(edge(18, 7, "left"), "top");
    assert.equal(edge(area.width - 12, area.height - 10, "right"), "right");
    assert.equal(edge(area.width - 40, area.height - 4, "right"), "bottom");
  }
});

test("turn while held, retain the same agent under the pointer and keep the rail vertical while floating", (t) => {
  const { window: w, state: s, start } = desktop(t);
  const across = { ...hud, width: 405, height: 66, vertical: false, renderedEdge: "top" };
  const upright = { ...across, width: 66, height: 405, vertical: true, renderedEdge: "left" };
  w.layout(across);
  s.cursor = { x: s.bounds.x + 203, y: s.bounds.y + 30 };
  w.drag("start");
  s.cursor = { x: 14, y: 384 };
  w.drag("move");
  assert.equal(s.rooms.at(-1)?.[3], "left");
  w.layout(upright);
  assert.equal(s.bounds.y, 181);
  assert.equal(s.bounds.x, 12);
  assert.equal(existsSync(s.file), false);
  s.cursor = { x: 440, y: 494 };
  w.drag("move");
  const floating = { x: 410, y: 291, width: 66, height: 405 };
  assert.deepEqual(s.bounds, floating);
  w.drag("end");
  assert.deepEqual(s.bounds, floating);
  const reopened = start();
  reopened.layout(across);
  reopened.layout({ ...upright, stable: true });
  assert.deepEqual(s.bounds, floating);
  assert.equal(s.rooms.at(-1)?.[3], "left");
});

test("rounding a native rectangle at fractional DPI never feeds back into a saved position", (t) => {
  const { window: w, state: s, start } = desktop(t);
  w.layout(regular);
  s.cursor = { x: s.bounds.x + 30, y: s.bounds.y + 25 };
  w.drag("start");
  s.cursor = { x: 547, y: 484 };
  w.drag("move");
  const desired = s.bounds;
  const moves = s.moves;
  s.bounds = { ...desired, x: desired.x - 1, width: desired.width + 1, height: desired.height + 1 };
  w.drag("end");
  w.layout({ ...regular, stable: true });
  assert.equal(s.moves, moves);
  start().layout(regular);
  assert.deepEqual(s.bounds, desired);
});

test("Traditional can turn before release, cancel, or land before its resized frame arrives", (t) => {
  const { window: w, state: s, start } = desktop(t);
  w.layout(regular);
  const original = s.bounds;
  const begin = () => {
    s.cursor = { x: s.bounds.x + 160, y: s.bounds.y + 60 };
    w.drag("start");
    s.cursor = { x: 420, y: 56 };
    w.drag("move");
    assert.equal(s.rooms.at(-1)?.[3], "top");
  };
  begin();
  w.drag("cancel");
  assert.deepEqual(s.bounds, original);
  assert.equal(existsSync(s.file), false);
  begin();
  w.drag("end");
  const row = { ...regular, width: 700, height: 90, renderedEdge: "top", stable: true };
  w.layout(row);
  assert.deepEqual(s.bounds, { x: 70, y: 52, width: 700, height: 90 });
  const reopened = start();
  reopened.layout(regular);
  reopened.layout(row);
  assert.deepEqual(s.bounds, { x: 70, y: 52, width: 700, height: 90 });
  reopened.dock("left");
  reopened.layout({ ...regular, renderedEdge: "left", stable: true });
  assert.equal(s.bounds.x, 12);
});

test("HUD has two native targets, no hit area between them, and resets on close and switching styles", (t) => {
  const { state: s, window: w } = desktop(t);
  const bar = { ...hud, width: 404, height: 66, position: "bottom-right" };
  w.layout(bar);
  const start = s.bounds;
  const surfaces = [
    { x: 0, y: 220, width: 404, height: 66 },
    { x: 90, y: 0, width: 314, height: 208 },
  ];
  const card = { ...bar, height: 286, stable: true, surfaces };
  w.layout(card);
  assert.equal(s.bounds.y + 220, start.y);
  assert.deepEqual(s.shapes, [surfaces]);
  w.layout(card);
  assert.equal(s.shapes.length, 1);
  w.displaysChanged(); // Physical DPI can change without a change in CSS or DIP bounds.
  assert.deepEqual(s.shapes, [surfaces, surfaces]);
  w.layout({ ...bar, stable: true });
  assert.deepEqual(s.bounds, start);
  assert.deepEqual(s.shapes.at(-1), []);
  w.layout(card);
  w.layout(regular);
  assert.deepEqual(s.shapes, [surfaces, surfaces, [], surfaces, []]);
});

test("HUD regions reject malformed IPC, scale with page zoom and are clipped on display changes", (t) => {
  const { state: s, window: w } = desktop(t);
  const bar = { x: 0, y: 0, width: 66, height: 300 };
  const card = { x: 78, y: 0, width: 310, height: 200 };
  const message = { ...hud, monitor: String(primary.id), width: 388, surfaces: [bar, card] };
  for (const surfaces of [null, [], [null], [bar, card, bar], [{ ...bar, x: -1 }], [{ ...bar, height: 0 }], [{ ...bar, width: NaN }], [{ ...card, x: 360 }]]) {
    w.layout({ ...message, surfaces });
  }
  assert.equal(s.visible, false);
  s.zoom = 1.5;
  w.layout(message);
  assert.deepEqual(s.shapes.at(-1), [
    { x: 0, y: 0, width: 99, height: 450 },
    { x: 117, y: 0, width: 465, height: 300 },
  ]);
  s.monitors = [{ ...primary, workArea: { x: 0, y: 0, width: 420, height: 300 } }];
  w.displaysChanged();
  assert.deepEqual(s.shapes.at(-1), [
    { x: 0, y: 0, width: 99, height: 240 },
    { x: 117, y: 0, width: 279, height: 240 },
  ]);
});

test("an explicitly vertical HUD at top right opens inward and keeps the grip stationary on close", (t) => {
  const { state: s, window: w } = desktop(t);
  const bar = { ...hud, width: 66, height: 299, stable: true, position: "top-right" };
  w.layout(bar);
  assert.deepEqual(s.rooms.at(-1)?.slice(3), ["top", { corner: "top-right", inset: 0 }]);
  const before = s.bounds;
  const card = { x: 0, y: 0, width: 314, height: 361 };
  const rail = { x: 326, y: 0, width: 66, height: 299 };
  w.layout({ ...bar, width: 392, height: 361, surfaces: [rail, card] });
  assert.equal(s.bounds.x + rail.x, before.x);
  w.layout(bar);
  assert.deepEqual(s.bounds, before);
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

const route = { a: 32, b: 130, from: "Writer", to: "Reviewer", state: "queued", id: "one" };
const movement = { vertical: false, scale: 1, plane: true, routes: [route] };
const sending = { style: "hud", enabled: true, active: true, flight: movement };

function flightFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bounds = { x: 10, y: 60, width: 405, height: 66 };
  const strip = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: () => 2 }),
    getBounds: () => ({ ...bounds }),
    isDestroyed: () => false,
    isVisible: (): boolean => true,
    isAlwaysOnTop: () => false,
    getOpacity: () => 0.9,
  });
  const sent: unknown[] = [];
  let shown = false;
  let ignored = false;
  let opacity = 1;
  let region: typeof bounds | undefined;
  let request: (details: { url: string }, callback: (result: { cancel: boolean }) => void) => void;
  class Surface extends EventEmitter {
    constructor(options: { webPreferences: { partition: string; sandbox: boolean; nodeIntegration: boolean }; show: boolean; focusable: boolean }) {
      super();
      assert.ok(!options.show && !options.focusable);
      const p = options.webPreferences;
      assert.ok(p.partition && !p.partition.startsWith("persist:") && p.sandbox && !p.nodeIntegration);
    }
    webContents = Object.assign(new EventEmitter(), {
      session: {
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        webRequest: {
          onBeforeRequest(listener: typeof request) {
            request = listener;
          },
        },
      },
      setWindowOpenHandler() {},
      send(channel: string, frame: unknown) {
        if (channel === "flight:frame") sent.push(frame);
      },
    });
    isDestroyed = () => false;
    isAlwaysOnTop = () => false;
    isVisible = () => shown;
    getOpacity = () => opacity;
    setOpacity = (v: number) => {
      opacity = v;
    };
    setIgnoreMouseEvents = (v: boolean) => {
      ignored = v;
    };
    setBounds = (v: typeof bounds) => {
      region = v;
    };
    loadFile = (path: string) => {
      const page = pathToFileURL(path);
      for (const url of [page.href, new URL("./flight-view.mjs", page).href]) request({ url }, (reply) => assert.equal(reply.cancel, false));
      for (const url of [new URL("./main.mjs", page).href, "http://127.0.0.1/api/v1/workbench/session", "https://example.invalid"]) {
        request({ url }, (reply) => assert.equal(reply.cancel, true));
      }
      return Promise.resolve();
    };
    showInactive() {
      assert.ok(ignored);
      assert.equal(opacity, 0.9);
      shown = true;
    }
    hide() {
      shown = false;
    }
    destroy() {
      shown = false;
      this.emit("closed");
    }
  }
  const manager = notificationFlight({ BrowserWindow: Surface, strip, screen: { getDisplayMatching: () => primary } });
  return { bounds, strip, sent, manager, visible: () => shown, region: () => region };
}

test("flight is input-transparent, mirrors zoom, clips to the work area, and never waits for another layout to expire", async (t) => {
  const { bounds, strip, sent, manager, visible, region } = flightFixture(t);
  manager.layout({ ...sending, flight: { ...movement, routes: [1, 2, 3, 4].map((n) => ({ ...route, id: String(n), extra: "not forwarded" })) } });
  await Promise.resolve();
  assert.ok(visible());
  assert.deepEqual(region(), { x: 10, y: 126, width: 405, height: 376 });
  assert.deepEqual(sent, [{ ...movement, scale: 2, reverse: false, routes: [1, 2, 3].map((n) => ({ ...route, id: String(n), a: 64, b: 260 })) }]);
  bounds.x = 920;
  bounds.width = 66;
  bounds.height = 405;
  strip.emit("move");
  assert.ok(!visible());
  const left = { ...sending, flight: { ...movement, vertical: true } };
  manager.layout(left);
  manager.layout(left);
  assert.ok(visible());
  assert.deepEqual(region(), { x: 544, y: 60, width: 376, height: 405 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { ...movement, scale: 2, vertical: true, reverse: true, routes: [{ ...route, a: 64, b: 260 }] });
  t.mock.timers.tick(2400);
  assert.ok(!visible());
  t.mock.timers.tick(5000);
  assert.equal(manager.window, null);
});

test("no satellite on invalid routes, insufficient room, disabled, hidden or idle HUD, or changes before load", async (t) => {
  const { manager, sent, strip, bounds, visible } = flightFixture(t);
  for (const change of [{ state: "unknown" }, { a: -1 }, { b: NaN }, { b: 203 }, { from: "" }, { id: "a".repeat(513) }]) {
    manager.layout({ ...sending, flight: { ...movement, routes: [{ ...route, ...change }] } });
  }
  for (const change of [{ style: "traditional" }, { active: false }, { enabled: false }, { flight: { ...movement, scale: 99 } }]) {
    manager.layout({ ...sending, ...change });
  }
  strip.isVisible = () => false;
  manager.layout(sending);
  strip.isVisible = () => true;
  bounds.y = 400;
  manager.layout(sending);
  assert.equal(manager.window, null);
  bounds.y = 60;
  manager.layout(sending);
  strip.emit("hide");
  await Promise.resolve();
  assert.equal(sent.length, 0);
  manager.layout(sending);
  assert.ok(visible());
  manager.layout({ ...sending, flight: null });
  assert.ok(!visible());
  strip.emit("closed");
  assert.equal(manager.window, null);
});
