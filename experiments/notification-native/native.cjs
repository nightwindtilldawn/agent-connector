// Desktop and profile are disposable. The only loaded user interface is the built strip.
// All /api responses, including EventSource, are fulfilled in process. No server, engine or key.
const { app, BrowserWindow, ipcMain, screen, session } = require("electron");
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const env = process.env;
const before = env.TRAY_BEFORE === "yes";
const scale = Number(env.TRAY_SCALE);
const origin = "http://127.0.0.1:37091";
const label = (before ? "before" : "after") + "-" + scale * 100;
const log = (message) => appendFileSync(join(env.TEMP, "log"), message + "\n");
const save = (name, bytes) => writeFileSync(join(env.TRAY_OUT, label + "-" + name), bytes);
const powershell = join(env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
const exits = [];
let closing = false;
function finish(e) {
  if (closing) return;
  closing = true;
  if (e) log(e.stack);
  for (const stop of exits) stop();
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  setTimeout(() => app.exit(e ? 1 : 0), 250);
}
process.on("uncaughtException", finish);

assert.match(env.TRAY_DESKTOP ?? "", /^NotificationProbe_[a-f0-9]{32}$/);
const dir = join(env.TEMP, "profile");
mkdirSync(dir);
app.setPath("userData", dir);
app.setPath("sessionData", dir);
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-sync");
app.commandLine.appendSwitch("no-proxy-server");
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND");

function probe(w) {
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-File", join(__dirname, "probe.ps1")], {
    windowsHide: true,
    env: { ...env, TRAY_PID: String(process.pid) },
  });
  child.stderr.on("data", (b) => log(String(b)));
  exits.push(() => child.stdin.end());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const hwnd = w.getNativeWindowHandle().readUInt32LE();
  return async (points = [], width = 1, kind = "test") => {
    child.stdin.write(JSON.stringify({ hwnd, points, width, kind }) + "\n");
    let next = await lines.next();
    if (next.value === '{"ready":true}') next = await lines.next();
    assert.ok(next.value, "Probe exited");
    const result = JSON.parse(next.value);
    assert.ok(!result.error, result.error);
    return result;
  };
}

function synthetic(sample) {
  const counts = { sessions: 0, streams: 0, peakStreams: 0, refused: [] };
  const streams = new Set();
  exits.push(() => {
    for (const stream of streams) stream.close();
    streams.clear();
  });
  let fixture = sample(0);
  const ses = session.defaultSession;
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_w, _p, callback) => callback(false));
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !details.url.startsWith(origin + "/") && !details.url.startsWith("data:") }));
  ses.protocol.handle("http", (req) => {
    const { pathname, origin: requested } = new URL(req.url);
    if (requested === origin && req.method === "GET") {
      if (pathname === "/") return new Response("<!doctype html><title>Fixture</title>", { headers: { "Content-Type": "text/html" } });
      if (pathname === "/strip.html" || /^\/assets\/[A-Za-z0-9_.-]+\.(js|css|svg|png)$/.test(pathname)) {
        const type = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", png: "image/png" }[pathname.split(".").pop()];
        return new Response(readFileSync(join(env.TRAY_WEB, pathname)), { headers: { "Content-Type": type } });
      }
      if (pathname === "/api/stream") {
        let connection;
        return new Response(
          new ReadableStream({
            start(c) {
              connection = c;
              streams.add(c);
              counts.streams++;
              counts.peakStreams = Math.max(counts.peakStreams, streams.size);
              c.enqueue(Buffer.from(": start\n\n"));
            },
            cancel() {
              streams.delete(connection);
            },
          }),
          { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } },
        );
      }
      if (pathname === "/api/v1/workbench/session") return Response.json({});
      if (pathname === "/api/sessions") counts.sessions++;
      if (["/api/sessions", "/api/requests", "/api/quotas"].includes(pathname))
        return fixture ? Response.json(fixture[pathname.slice(5)]) : new Response(null, { status: 503 });
    }
    counts.refused.push(req.method + " " + pathname);
    return new Response(null, { status: 403 });
  });
  return {
    counts,
    disconnect() {
      for (const stream of streams) stream.close();
      streams.clear();
    },
    message(type, id) {
      const [from, , to] = fixture.sessions;
      const data = JSON.stringify({ schema: "message-event/1", messageId: "m-" + id, type, at: Date.now(), from, to });
      for (const stream of streams) stream.enqueue(Buffer.from("event: domain\ndata: " + data + "\n\n"));
    },
    set(count) {
      fixture = count === null ? null : sample(count);
      for (const stream of streams) stream.enqueue(Buffer.from("event: change\ndata: {}\n\n"));
    },
  };
}

async function until(check, name) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await sleep(40);
  }
  throw Error("Timed out: " + name);
}

async function main() {
  log(label + " Electron " + process.versions.electron);
  const { sample } = await import("./fixture.mjs");
  const server = synthetic(sample);
  const workbench = new BrowserWindow({ show: false, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await workbench.loadURL(origin + "/");
  const settings = async (prefs, theme = "light") =>
    workbench.webContents.executeJavaScript(
      "localStorage.setItem('agent-connector.strip'," +
        JSON.stringify(JSON.stringify(prefs)) +
        "); localStorage.setItem('theme'," +
        JSON.stringify(theme) +
        ");",
    );
  await settings({ showWhen: "background", showWorking: true, showLimits: true });
  const api = before ? null : await import("../../app/notification-window.mjs");
  const strip = new BrowserWindow(
    before
      ? {
          width: 340,
          height: 48,
          show: false,
          frame: false,
          resizable: false,
          movable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          focusable: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, "../../app/strip-preload.cjs") },
        }
      : api.notificationOptions(),
  );
  const wc = strip.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event) => event.preventDefault());
  wc.on("console-message", (_event, message) => {
    if (message.level === "error") log(message.message);
  });
  const run = (script) => wc.executeJavaScript(script);
  const hit = probe(strip);
  const check = await hit();
  log(JSON.stringify(check));
  assert.ok(!check.foreground, "Initial HWND activated");
  let cursor = { x: 0, y: 0 };
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  let primary = display;
  let displays = [display];
  const create = () =>
    api.notificationWindow({
      strip,
      workbench: () => workbench,
      file: join(dir, "notification-position.json"),
      screen: {
        getPrimaryDisplay: () => primary,
        getAllDisplays: () => displays,
        getDisplayNearestPoint: (p) => screen.getDisplayNearestPoint(p),
        getCursorScreenPoint: () => cursor,
      },
    });
  let controller = before ? null : create();
  const flight = before ? null : (await import("../../app/notification-flight.mjs")).notificationFlight({BrowserWindow,strip,screen});
  for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"]) workbench.on(event, () => controller?.update());
  // Renderer comparison shell for the legacy build, matching the old size and visibility semantics.
  let latest,
    activations = 0;
  const opened = [];
  const measures = {};
  const scenarios = {};
  const drags = [];
  strip.on("focus", () => activations++);
  ipcMain.on("strip:layout", (event, value) => {
    assert.equal(event.sender, wc);
    latest = value;
    if(controller){controller.layout(value);flight.layout(value);return;}
    if (value.height > 0 && value.enabled && value.count + value.working + value.finished > 0) {
      const width = Math.min(primary.workArea.width - 24, value.width);
      strip.setBounds({ x: area.x + primary.workArea.width - width - 12, y: area.y + 12, width, height: value.height });
      if (!strip.isVisible()) strip.showInactive();
    } else strip.hide();
  });
  ipcMain.on("strip:open", (event, value) => {
    assert.equal(event.sender, wc);
    opened.push(value);
  });
  ipcMain.on("strip:dock", (event, value) => {
    assert.equal(event.sender, wc);
    controller?.dock(value);
  });
  ipcMain.on("strip:drag", (event, value) => {
    assert.equal(event.sender, wc);
    drags.push(value);
    controller?.drag(value);
  });
  wc.on("did-finish-load", () => (controller ? controller.room() : wc.send("strip:room", Math.floor(area.height * 0.4))));
  await strip.loadURL(origin + "/strip.html");
  await until(() => server.counts.sessions && server.counts.streams && latest, "first read and event subscription");
  log(JSON.stringify({ latest, counts: server.counts }));
  assert.ok(!strip.isVisible());
  const show = async (n) => {
    server.set(n);
    await until(() => latest?.count === n && strip.isVisible() === n > 0, "show " + n);
    await sleep(150);
  };
  await show(5);
  const controls = async () =>
    run(`(() => {
    const points=[];
    for(const el of document.querySelectorAll("button,[data-strip-grip]")){
      const r=el.getBoundingClientRect(),x=Math.floor(r.x+r.width/2),y=Math.floor(r.y+r.height/2);
      if(r.width>0 && r.height>0 && el.contains(document.elementFromPoint(x,y))) points.push([x,y]);
    }
    return {width:innerWidth,height:innerHeight,points,scale:devicePixelRatio};
  })()`);
  const targets = await controls();
  const native = await hit(targets.points, targets.width);
  log(JSON.stringify({ targets, native }));
  assert.ok(!native.foreground && !activations);
  assert.ok(targets.points.length && native.hits.every(([v, over]) => v === 1 && over === 1));
  assert.equal(targets.scale, scale);
  const capture = async (name) => {
    await sleep(150);
    save(name + ".png", (await wc.capturePage()).toPNG());
  };
  const frames = [];
  const reflow = async (width, zoom) => {
    primary = { ...display, workArea: { ...area, width } };
    displays = [primary];
    wc.setZoomFactor(zoom);
    if (controller) controller.displaysChanged();
    else {
      wc.send("strip:room", Math.floor(area.height * 0.4));
      const w = Math.min(primary.workArea.width - 24, latest.width);
      strip.setBounds({ x: area.x + width - w - 12, y: area.y + 12, width: w, height: latest.height });
    }
    await sleep(250);
  };
  const gallery = async (prefix) => {
    for (const [width, zoom, name] of scale === 1
      ? [
          [area.width, 1, ""],
          [344, 1, "narrow-"],
          [area.width, 2, "zoom-"],
        ]
      : [[area.width, 1, ""]]) {
      await reflow(width, zoom);
      for (const theme of ["light", "dark"]) {
        await settings({ style: prefix ? "hud" : "traditional", orientation: "horizontal" }, theme);
        await until(() => run('document.documentElement.dataset.theme==="' + theme + '"'), theme);
        await capture(prefix + name + theme);
        const { width: css, height } = await controls();
        frames.push({ name: prefix + name + theme, css, height, zoom });
      }
    }
    await reflow(area.width, 1);
  };
  await gallery("");
  scenarios.passiveActivations = activations;
  assert.equal(activations, 0, "Passive updates must leave focus alone");
  const row = await run(`(() => {
    const b=[...document.querySelectorAll("button")].find(el=>el.textContent.includes("Review the project plan"));
    if (!b) return null;
    const r=b.getBoundingClientRect();
    return [Math.floor(r.x+r.width/2),Math.floor(r.y+r.height/2)];
  })()`);
  assert.ok(row, "First session is shown");
  await hit([row], targets.width, "down");
  await sleep(80);
  await hit([row], targets.width, "up");
  await until(() => opened.length, "WM_LBUTTON opens one session");
  assert.deepEqual(opened, ["codex:sample-0"]);
  log("Scoped native click passed.");
  if (before) assert.ok(!activations);
  const drag = async (style) => {
    // Move focus from the previously clicked session. Its blur must not
    // cancel this new press on the grip.
    await run("document.querySelector('.notify-row, .hud-agent')?.focus()");
    const grip = await run(`(() => {
      const r=document.querySelector('[data-strip-grip]').getBoundingClientRect();
      return [Math.floor(r.x+r.width/2),Math.floor(r.y+r.height/2)];
    })()`);
    const b = strip.getBounds();
    const { width } = await controls();
    cursor = { x: b.x + grip[0], y: b.y + grip[1] };
    const start = drags.length;
    await hit([grip], width, "down");
    await until(() => drags[start] === "start", style + " grip capture");
    cursor = { x: cursor.x - 50, y: cursor.y + 35 };
    await hit([[grip[0] - 50, grip[1] + 35]], width, "move");
    await until(() => drags.includes("move", start), style + " grip movement");
    await hit([grip], width, "up");
    await until(() => drags.includes("end", start), style + " grip release");
    const at = strip.getBounds();
    log(JSON.stringify({ style, b, at, drags }));
    assert.ok(Math.abs(at.x - b.x + 50) <= 2 && Math.abs(at.y - b.y - 35) <= 2, style + " wrong DIP position");
    controller = create();
    controller.layout(latest);
    assert.deepEqual(strip.getBounds(), at, "Saved position survives recreating controller");
    scenarios[style + "Drag"] = { dx: at.x - b.x, dy: at.y - b.y, reopened: true };
    return at;
  };
  const desktop = async () => {
    const under = probe(workbench);
    await under();
    workbench.show();
    workbench.setFullScreen(true);
    await until(() => workbench.isFullScreen(), "fullscreen");
    await settings({ showWhen: "always", style: "hud", orientation: "horizontal" });
    await until(() => strip.isVisible() && latest.showWhen === "always", "HUD above fullscreen");
    await sleep(300);
    const b = strip.getBounds();
    const r = workbench.getContentBounds();
    const stripBounds = await hit();
    log(JSON.stringify({ stripBounds, b, r }));
    const left = b.x - r.x,
      top = b.y - r.y;
    const x = left + Math.floor(b.width / 2),
      y = top + Math.floor(b.height / 2);
    const outside = [
      [left - 1, y],
      [left + b.width, y],
      [x, top - 1],
      [x, top + b.height],
    ];
    server.message("observed", "fullscreen");
    await until(() => latest.active, "flight above fullscreen");
    await until(()=>flight.window?.isVisible(),"visible click-through motion window");
    const glass = flight.window;
    assert.ok(!glass.isFocused() && !glass.isFocusable(),"Motion never accepts focus");
    const g=glass.getBounds();
    const mid=[Math.floor(g.x-r.x+g.width/2),Math.floor(g.y-r.y+g.height/2)];
    const underlay = await under([...outside,mid], r.width);
    log(JSON.stringify({ b, r, underlay }));
    assert.ok(
      underlay.hits.every(([v, over]) => v === 1 && over === 1),
      "Fullscreen window blocked one pixel outside HUD",
    );
    const points = await controls();
    const on = await hit(points.points, points.width);
    assert.ok(on.hits.length && on.hits.every(([v, over]) => v === 1 && over === 1), "HUD interactive above fullscreen");
    await workbench.webContents.executeJavaScript("window.clicks=0; window.addEventListener('click',()=>window.clicks++);");
    for (const point of [...outside,mid]) {
      await under([point], r.width, "down");
      await under([point], r.width, "up");
    }
    await until(() => workbench.webContents.executeJavaScript("window.clicks===5"), "Windows routed adjacent clicks to fullscreen window");
    scenarios.fullscreen = { adjacentClicks: 4, motionClicks:1, hudTargets: on.hits.length, distance: 1, underlay };
    const toggleInbox = async () => {
      const point = await run(`(() => {
        const b = document.querySelector(".hud-bell").getBoundingClientRect();
        return [Math.round(b.x+b.width/2), Math.round(b.y+b.height/2)];
      })()`);
      const { width } = await controls();
      await hit([point], width, "down");
      await hit([point], width, "up");
    };
    const gaps = [];
    for (const orientation of ["horizontal", "vertical"]) {
      await settings({ showWhen: "always", style: "hud", orientation });
      await until(() => run(`document.querySelector(".agent-dock").dataset.vertical === "${orientation === "vertical"}"`), orientation);
      await sleep(120);
      const original=strip.getBounds();
      await toggleInbox();
      await until(() => latest.surfaces?.length === 2, "native HUD detail areas");
      await capture("hud-" + orientation + "-inbox");
      const expanded = strip.getBounds();
      const [bar, card] = latest.surfaces;
      assert.ok(Math.abs(expanded.x+bar.x-original.x)<=1 && Math.abs(expanded.y+bar.y-original.y)<=1,"opening a card must not move its rail");
      const across = card.x >= bar.x + bar.width || bar.x >= card.x + card.width;
      const checkGaps = [];
      if (across) {
        checkGaps.push([(Math.min(bar.x + bar.width, card.x + card.width) + Math.max(bar.x, card.x)) / 2, expanded.height / 2]);
      } else {
        checkGaps.push([expanded.width / 2, (Math.min(bar.y + bar.height, card.y + card.height) + Math.max(bar.y, card.y)) / 2]);
      }
      // Check the space beyond the ends of the shorter surface, too.
      for (const surface of [bar, card]) {
        const { x, y, width, height } = surface;
        if (across) {
          if (y > 3) checkGaps.push([x + width / 2, y / 2]);
          if (y + height < expanded.height - 3) checkGaps.push([x + width / 2, (expanded.height + y + height) / 2]);
        } else {
          if (x > 3) checkGaps.push([x / 2, y + height / 2]);
          if (x + width < expanded.width - 3) checkGaps.push([(expanded.width + x + width) / 2, y + height / 2]);
        }
      }
      const through = checkGaps.map(([x, y]) => [expanded.x - r.x + Math.floor(x), expanded.y - r.y + Math.floor(y)]);
      const probe = await under(through, r.width);
      log(JSON.stringify({ orientation, expanded, bar, card, through, probe }));
      assert.ok(probe.hits.every(([v, over]) => v === 1 && over === 1), "Empty space around the card blocks native input");
      for (const point of through) {
        await under([point], r.width, "down");
        await under([point], r.width, "up");
      }
      gaps.push({ orientation, bar, card, through });
      const total = 5 + gaps.reduce((count, gap) => count + gap.through.length, 0);
      await until(() => workbench.webContents.executeJavaScript("window.clicks===" + total), "Windows routed gap clicks");
      const inbox = await controls();
      const details = await hit(inbox.points, inbox.width);
      assert.ok(inbox.points.length > points.points.length && details.hits.every(([v, over]) => v === 1 && over === 1), "Card controls still interactive");
      await toggleInbox();
      await until(() => !latest.surfaces || latest.surfaces.length < 2, "native card closed");
      const closed=strip.getBounds();
      assert.ok(Math.abs(closed.x-original.x)<=1&&Math.abs(closed.y-original.y)<=1,"closing a card must not move its rail");
    }
    scenarios.fullscreen.gaps = gaps;
    workbench.setFullScreen(false);
    await settings({ style: "hud" });
    workbench.minimize();
    await until(() => workbench.isMinimized() && strip.isVisible() && latest.showWhen === "background", "minimized workbench");
    scenarios.minimized = true;
    workbench.hide();
  };
  const hotplug = async () => {
    // Fit two synthetic monitor rectangles entirely inside the private desktop. Use the actual HWND bounds.
    const half = Math.floor(area.width / 2);
    const other = { id: display.id === 707 ? 808 : 707, workArea: { ...area, x: area.x + half, width: half } };
    primary = { ...display, workArea: { ...area, width: half } };
    displays = [primary, other];
    await settings({ monitor: String(other.id) });
    await until(() => strip.getBounds().x >= other.workArea.x, "secondary monitor");
    const original = strip.getBounds();
    displays = [primary];
    controller.displaysChanged();
    await until(() => strip.getBounds().x + strip.getBounds().width <= other.workArea.x, "removed monitor");
    const fallback = strip.getBounds();
    displays = [primary, other];
    controller.displaysChanged();
    await until(() => strip.getBounds().x >= other.workArea.x, "reconnected monitor");
    scenarios.simulatedDisplays = { original, fallback, reconnected: strip.getBounds() };
    primary = display;
    displays = [display];
    await settings({ monitor: "primary" });
    await until(() => latest.monitor === "primary", "restore primary");
  };
  if (scale === 1) {
    if (!before) {
      const second = await run(`(() => {
        const r=[...document.querySelectorAll("button")].find(el=>el.textContent.includes("Release checklist")).getBoundingClientRect();
        return [Math.floor(r.x+r.width/2),Math.floor(r.y+r.height/2)];
      })()`);
      await hit([second], targets.width, "down");
      await show(1);
      const stayed = await run("document.elementFromPoint(" + second.join(",") + ").closest('button')?.getAttribute('aria-disabled')");
      await hit([second], targets.width, "up");
      assert.equal(stayed, "true", "The vacated row must stay inert under a pressed pointer");
      await sleep(120);
      assert.deepEqual(opened, ["codex:sample-0"]);
      scenarios.removedWhilePressed = true;
    }
    await show(0);
    await show(1);
    await capture("single");
    await show(7);
    await capture("seven");
    await show(53);
    await capture("burst");
    server.set(null);
    await until(() => !strip.isVisible(), "disconnected");
    await show(5);
    if (!before) {
      assert.equal(server.counts.streams, 1);
      server.disconnect();
      await until(() => !strip.isVisible(), "EventSource ended");
      assert.equal(await run("window.stripFirst"), null);
      await until(() => server.counts.streams === 2 && latest.count === 5 && strip.isVisible(), "EventSource reconnected");
      scenarios.streamRecovered = true;
      await settings({ enabled: false });
      await until(() => !strip.isVisible() && latest.enabled === false, "disabled");
      assert.equal(await run("window.stripFirst"), "codex:sample-0");
      scenarios.shortcutWhileDisabled = true;
      await settings({ enabled: true });
      await until(() => strip.isVisible(), "re-enable");
      await hotplug();
    }
    if (env.TRAY_PERF === "yes") {
      const measure = require("./measure.cjs");
      measures.stripIdle = await measure(powershell, server, false);
      measures.stripBurst = await measure(powershell, server, true);
      log(JSON.stringify(measures));
    }
  }
  if (!before) {
    await show(5);
    const traditional = await drag("traditional");
    server.message("queued", "switch");
    await settings({ style: "hud", orientation: "horizontal" });
    await until(() => latest.style === "hud" && strip.isVisible(), "live style switch");
    assert.equal(latest.count, 5);
    await sleep(200);
    assert.ok(latest.active, "message survived style switch");
    assert.equal(latest.count, 5, "messages do not increase waiting");
    assert.equal(await run("window.stripFirst"), "codex:sample-0");
    const hud = await controls();
    const hits = await hit(hud.points, hud.width);
    assert.ok(hits.hits.length && hits.hits.every(([v, over]) => v === 1 && over === 1), "HUD targets");
    scenarios.hud = { hud, hits };
    await drag("hud");
    await settings({ style: "traditional" });
    await until(() => latest.style === "traditional", "return to strip");
    await sleep(120);
    assert.deepEqual(strip.getBounds(), traditional, "Strip position survived style change");
    await settings({ style: "hud", orientation: "horizontal" });
    await until(() => latest.style === "hud", "return to HUD");
    await gallery("hud-");
    if (scale === 1) {
      await settings({ style: "hud", orientation: "vertical" });
      await sleep(300);
      await capture("hud-vertical");
      assert.ok(strip.getBounds().height > strip.getBounds().width, "Vertical HUD");
      await desktop();
      await until(() => !latest.active, "fullscreen flight expired");
      if (env.TRAY_PERF === "yes") {
        const measure = require("./measure.cjs");
        measures.hudIdle = await measure(powershell, server, false);
        measures.hudBurst = await measure(powershell, server, true, "hud");
      }
      await show(5);
      await until(() => !latest.active, "previous flights expired");
      const record = require("./record.cjs");
      for (const animation of ["plane", "envelope"]) {
        await settings({ style: "hud", orientation: "horizontal", animation }, animation === "plane" ? "light" : "dark");
        await sleep(180);
        scenarios[animation] = await record({ wc, save, flight, name: animation, notify: () => server.message("observed", animation) });
      }
    }
    scenarios.heldDrag = await require("./held-drag.cjs")({
      strip, area, settings, run, hit, drags, opened, until, log,
      setCursor: (point) => { cursor = point; },
      restore: () => {
        controller = create();
        controller.layout(latest);
      },
      capture: scale === 1 ? capture : null,
    });
  }
  assert.deepEqual(server.counts.refused, []);
  assert.equal(server.counts.peakStreams, 1);
  assert.equal(server.counts.streams, scenarios.streamRecovered ? 2 : 1);
  const assets = await run('Array.from(document.querySelectorAll("script[src], link[href]"), e=>e.getAttribute("src")??e.getAttribute("href"))');
  save(
    "results.json",
    JSON.stringify(
      { label, electron: process.versions.electron, assets, targets, native, activations, opened, counts: server.counts, measures, frames, scenarios },
      null,
      2,
    ),
  );
  log("ok.");
}
app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(main)
  .then(() => finish(), finish);
