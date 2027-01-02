// The preview window for `capture.mjs --only room`: the Team room (docs/team.md, "The Team room") in a hidden window
// on a private engine. It takes the room's pictures at the sizes and in the themes its review asks for, presses what
// the owner would press, and checks what the room promises: no room while Team is off, a composer that is
// always there, a leader chosen from the header, filters over the one conversation, a feed that keeps its place while
// lines arrive, and columns that never push the page wider than its window.
const { app, BrowserWindow, ipcMain, screen, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const OUT = process.env.TEAM_PREVIEW_OUT;
const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
  [900, 800],
  [390, 800],
];
const THEMES = process.env.TEAM_PREVIEW_THEMES ? process.env.TEAM_PREVIEW_THEMES.split(",") : ["light", "dark"];
const ALL = ["run", "no-leader", "no-run", "paused", "ended", "leader-closed", "nothing", "limit"];
const STATES = process.env.TEAM_PREVIEW_STATES ? process.env.TEAM_PREVIEW_STATES.split(",") : ALL;

app.setPath("userData", process.env.TEAM_PREVIEW_PROFILE);
// The desktop rehearsal's window is drawn as the app draws its own.
if (process.env.TEAM_PREVIEW_ROOM !== "desktop") app.disableHardwareAcceleration();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waiting = new Map();
let asked = 0;
process.on("message", ({ id, answer, error }) => {
  const { done, fail } = waiting.get(id);
  waiting.delete(id);
  if (error) fail(Error(error));
  else done(answer);
});
const ask = (message) =>
  new Promise((done, fail) => {
    waiting.set(++asked, { done, fail });
    process.send({ id: asked, ...message });
  });

app
  .whenReady()
  .then(async () => {
    const bearers = new Map();
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const bearer = bearers.get(new URL(details.url).origin);
      if (bearer) details.requestHeaders.Authorization = `Bearer ${bearer}`;
      callback({ requestHeaders: details.requestHeaders });
    });
    // The desktop rehearsal (desktop.cjs) is the one that is shown: its window is made as the app makes its own
    // (app/main.mjs createWindow), so that the title bar, Windows' controls over the page and the region that moves
    // the window are the real ones. Every other room is drawn off screen.
    const DESKTOP = process.env.TEAM_PREVIEW_ROOM === "desktop";
    const titlebar = DESKTOP ? await import(pathToFileURL(join(__dirname, "../../app/titlebar.mjs")).href) : null;
    const w = DESKTOP
      ? new BrowserWindow({
          title: "Agent Connector",
          width: 1400,
          height: 900,
          minWidth: 720,
          minHeight: 480,
          show: false,
          ...titlebar.titleBarOptions("light"),
          autoHideMenuBar: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true, backgroundThrottling: false, preload: join(__dirname, "../../app/workbench-preload.cjs") },
        })
      : new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false } });
    if (DESKTOP) {
      w.setMenuBarVisibility(false);
      // The page says which theme it shows, and the controls take the top bar's colours, as in the app.
      ipcMain.on("theme:set", (_event, value) => {
        const theme = titlebar.themeName(value);
        if (!theme || w.isDestroyed()) return;
        const options = titlebar.titleBarOptions(theme);
        w.setTitleBarOverlay(options.titleBarOverlay);
        w.setBackgroundColor(options.backgroundColor);
      });
      ipcMain.handle("shortcut:get", () => ({ accelerator: null }));
    } else w.webContents.setFrameRate(30);
    const run = (code) =>
      w.webContents.executeJavaScript(code).catch((e) => {
        throw Error(`${e.message}\n  in: ${code.slice(0, 200)}`);
      });
    const wait = async (code, what = code) => {
      for (let i = 0; i < 150; i++) {
        if (await run(`Boolean(${code})`)) return;
        await sleep(80);
      }
      throw Error(`Timed out: ${what}. The page shows: ${await run("document.body.innerText.slice(0, 1800)")}`);
    };
    const failures = [];
    const saved = [];
    const check = (ok, what) => {
      if (!ok) failures.push(what);
    };
    // Paths under the preview's temporary folder or the user's profile never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.TEAM_PREVIEW_TEMP)}).join("C:\\\\Example").split(${JSON.stringify(process.env.TEAM_PREVIEW_HOME)}).join("%USERPROFILE%").replace(/Example\\\\\\d+\\\\Example/g, "Example");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("[title]")) if (el.title.includes(":\\\\")) el.title = swap(el.title);
      })()`);
    const shot = async (name) => {
      await mask();
      await sleep(300);
      writeFileSync(join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
      saved.push(name);
    };
    const size = async ([width, height]) => {
      w.setContentSize(width, height);
      await sleep(120);
    };

    /** A key as the keyboard sends it, to whatever has the focus. */
    const tap = async (keyCode, char) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode });
      if (char) w.webContents.sendInputEvent({ type: "char", keyCode: char });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode });
      await sleep(150);
    };
    /** Text as the keyboard enters it, where the caret is. */
    const insert = async (text) => {
      await w.webContents.insertText(text);
      await sleep(120);
    };
    /** The mouse, over the middle of something: down, and then up. It counts in the window's points, whatever the zoom. */
    const mouse = async (code, whileDown) => {
      const { x, y } = await run(`(() => { const r = ${code}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const f = w.webContents.getZoomFactor();
      const there = { x: Math.round(x * f), y: Math.round(y * f), button: "left", clickCount: 1 };
      w.webContents.sendInputEvent({ type: "mouseMove", x: there.x, y: there.y });
      w.webContents.sendInputEvent({ type: "mouseDown", ...there });
      await sleep(150);
      await whileDown?.();
      w.webContents.sendInputEvent({ type: "mouseUp", ...there });
      await sleep(200);
    };
    /** From here on the page has the focus, as a window that is worked in does. A hidden one hasn't, and hears of no focus that comes or goes. */
    const focused = async () => {
      if (!w.webContents.debugger.isAttached()) w.webContents.debugger.attach();
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    };
    const zoom = async (factor) => {
      w.webContents.setZoomFactor(factor);
      await sleep(120);
    };

    // ---- the page's parts ----
    const button = (text, inside = "") => `[...document.querySelectorAll(${JSON.stringify(`${inside} button`)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;
    const labelled = (label, inside = "") => `document.querySelector(${JSON.stringify(`${inside} [aria-label="${label}"]`)})`;
    const radio = (group, text) => `[...document.querySelectorAll('[aria-label=${JSON.stringify(group)}] [role=radio]')].find((b) => b.textContent === ${JSON.stringify(text)})`;
    const field = (label, inside = ".team") =>
      `(() => { const l = [...document.querySelectorAll(${JSON.stringify(`${inside} label`)})].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return l && document.getElementById(l.htmlFor); })()`;
    // The row that is called so, before any that only says so: a session's row can name a workstream in what it does.
    const row = (text) =>
      `(() => { const rows = [...document.querySelectorAll(".team-rail .ui-list-row-main")]; return rows.find((b) => b.querySelector(".ui-list-row-label")?.textContent.trim() === ${JSON.stringify(text)}) ?? rows.find((b) => b.textContent.includes(${JSON.stringify(text)})); })()`;
    const item = (text) => `[...document.querySelectorAll("[role=menu] [role^=menuitem]")].find((b) => b.textContent.includes(${JSON.stringify(text)}))`;
    const says = (text, inside = ".team") => `document.querySelector(${JSON.stringify(inside)})?.textContent.includes(${JSON.stringify(text)})`;
    const click = async (code, what = code) => {
      await wait(code, what);
      await run(`${code}.click(); void 0`);
    };
    /** Types into a field as a person's input reaches React: the native setter, then the event. */
    const type = async (code, text, what) => {
      await wait(code, what);
      await run(`(() => { const el = ${code}; const proto = { TEXTAREA: HTMLTextAreaElement, SELECT: HTMLSelectElement }[el.tagName] ?? HTMLInputElement;
        Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, ${JSON.stringify(text)}); el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); })()`);
    };
    const composer = `document.querySelector(".team-compose textarea")`;
    const enter = (shift = false) => run(`${composer}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: ${shift}, bubbles: true, cancelable: true })); void 0`);
    const scroller = `document.querySelector(".team-scroll")`;
    /**
     * What can be seen now, with nothing scrolled for it. `clear`: the most rows in one piece where the conversation is
     * drawn alone, across all of the width its words can take. `mixed`: words of it that are in its box and drawn with
     * something else. `box`: how high that box says it is. The button that goes to the end counts as something else;
     * only in a room that isn't short may it lie on words, under the least that is clear.
     */
    const inSight = () =>
      run(`(() => {
        const feed = document.querySelector(".team-scroll"), b = feed.getBoundingClientRect(), H = innerHeight;
        const others = ".team-now, .team-compose, .team-main-head, .team-top, .topbar";
        const alone = (x, y) => { const there = document.elementsFromPoint(x, y); return feed.contains(there[0]) && !there.some((el) => el.closest(others)); };
        const wide = feed.clientWidth - parseFloat(getComputedStyle(feed).paddingRight);
        const xs = [0.04, 0.25, 0.5, 0.75, 0.99].map((f) => b.left + f * wide);
        const short = Boolean(document.querySelector(".team[data-short]"));
        let clear = 0;
        for (let y = 0, piece = 0; y < H; y++) {
          piece = xs.every((x) => alone(x, y + 0.5)) ? piece + 1 : 0;
          clear = Math.max(clear, piece);
        }
        const mixed = [];
        const words = document.createTreeWalker(feed, NodeFilter.SHOW_TEXT);
        for (let n = words.nextNode(); n; n = words.nextNode()) {
          if (!n.nodeValue.trim() || n.parentElement.closest(".sr-only, .ui-visually-hidden")) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of range.getClientRects()) {
            const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
            // A line cut in half by the conversation's lower edge has its middle on that edge, and at a zoom that
            // point is counted to the next box's first row: within a pixel of the edge nothing is said of it.
            if (r.width < 2 || y < Math.max(0, b.top) || y > Math.min(H, b.bottom) - 1 || x < 0 || x > innerWidth) continue;
            // What it runs into is named with it: the first thing at that point that isn't the conversation's own.
            const over = () => { const there = document.elementsFromPoint(x, y); return there.map((el) => el.closest(others + ", .team-latest")).find(Boolean) ?? there[0]; };
            if (!alone(x, y) && (short || !document.elementFromPoint(x, y)?.closest(".team-latest")))
              mixed.push(n.nodeValue.trim().slice(0, 40) + " (under " + (String(over()?.className ?? "").split(" ")[0] || over()?.tagName) + ")");
          }
        }
        return { clear, mixed, box: Math.round(b.height) };
      })()`);
    const FLOOR = 120;
    /** What can be seen as things stand: at least the floor, and no words of the conversation under or over anything. */
    const clearly = async (name, where) => {
      const { clear, mixed, box } = await inSight();
      console.log(`Short: ${name}, ${where}: ${clear}px of the conversation can be seen (its box: ${box}px)${mixed.length ? `, and words of it run into something else: ${mixed.slice(0, 3).join(" | ")}` : ""}`);
      check(clear >= FLOOR, `${name}, ${where}: ${clear}px of the conversation can be seen`);
      check(!mixed.length, `${name}, ${where}: words of the conversation run into something else: ${mixed.slice(0, 4).join(" | ")}`);
    };
    /** Whether a control can be pressed where it is drawn: on the page whole, with nothing over it. */
    const pressable = (code) =>
      run(`(() => { const el = ${code}; if (!el) return false; const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return r.height > 0 && r.top >= -1 && r.bottom <= innerHeight + 1 && (el.contains(top) || top?.contains(el)); })()`);
    const sends = `document.querySelector(".team-compose .ui-composer-acts > :last-child")`;
    const at = async ([width, height, factor]) => {
      await size([width, height]);
      await zoom(factor);
      return run("`${innerWidth}x${innerHeight}`");
    };
    /** The engine stops answering what the room reads, until the page is loaded again. */
    const deaf = async () => {
      await run(`(() => { const real = window.fetch; window.fetch = (input, init) => (String(input).includes("/api/v1/working-state/runs") ? Promise.reject(new TypeError("Failed to fetch")) : real(input, init)); })()`);
      await ask({ step: "feedback-working" });
    };
    /** Nothing in the window may be wider than it, at any size: no column, no row, no dialog. */
    const fits = async (name) => {
      const wide = await run(`(() => { const limit = document.documentElement.clientWidth + 1;
        // Code keeps its lines and scrolls in its own box: that box has to fit, and not what it holds.
        const inside = (el) => { const pre = el.parentElement?.closest("pre"); return Boolean(pre) && /auto|scroll/.test(getComputedStyle(pre).overflowX); };
        return [...document.querySelectorAll(".team *")].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > limit && getComputedStyle(el).position !== "fixed" && !el.closest("[hidden]") && !inside(el); }).slice(0, 4).map((el) => String(el.className || el.tagName) + " in " + String(el.parentElement?.className || el.parentElement?.tagName));
      })()`);
      const scrolls = await run("document.documentElement.scrollWidth > document.documentElement.clientWidth + 1");
      if (wide.length || scrolls) failures.push(`${name}: wider than the window: ${wide.join(", ") || "the page scrolls sideways"}`);
    };
    /** The open dialog is drawn inside the window, and nothing in it is wider than it: `fits` looks at the room, and a dialog lies over it. */
    const fitsDialog = async (name) => {
      const out = await run(`(() => { const d = document.querySelector("dialog[open]"); if (!d) return ["no dialog is open"]; const box = d.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return ["the open dialog isn't drawn"];
        const wide = [...d.querySelectorAll("*")].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > box.right + 1 || r.left < box.left - 1) && !el.closest(".ui-visually-hidden"); });
        const outside = box.left < -1 || box.right > document.documentElement.clientWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1 ? ["the dialog is outside the window"] : [];
        return [...outside, ...wide.slice(0, 4).map((el) => String(el.className || el.tagName) + " is wider than the dialog")]; })()`);
      if (out.length) failures.push(`${name}: ${out.join(", ")}`);
    };
    /**
     * Something in the open dialog, brought to the middle of the part of it that scrolls. `scrollIntoView` would move
     * the dialog's own box under its clipped edge as well, which no owner can do: its title would be cut in the picture.
     */
    const seeInDialog = (code) =>
      run(`(() => { const el = ${code}; const body = el?.closest(".ui-dialog-body"); const d = el?.closest("dialog"); if (!body || !d) return;
        d.scrollTop = 0; const r = el.getBoundingClientRect(), b = body.getBoundingClientRect(); body.scrollTop += r.top - b.top - (b.height - r.height) / 2; })()`);

    // ---- getting there ----
    let origin = "";
    const open = async (options) => {
      const opened = await ask({ world: options });
      origin = opened.origin;
      bearers.set(origin, opened.bearer);
      await size([1440, 900]);
      await w.loadURL(`${origin}/?view=workspace#pair=${opened.pair}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    };
    const load = async (query, theme = "light") => {
      await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); void 0`).catch(() => {});
      await w.loadURL(`${origin}/${query}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the app");
    };
    const room = async (query = "", theme = "light") => {
      await load(`?view=team${query}`, theme);
      await wait(`document.querySelector(".team[data-state]")`, "the Team room");
    };

    if (process.env.TEAM_PREVIEW_ROOM === "interface") {
      await require("./interface.cjs")({ ask, open, load, run, wait, check, shot, size, type, sleep, w });
      if (failures.length) throw Error(failures.join("\n"));
      console.log(`Interface checks passed. ${saved.length} pictures.`);
      return app.exit(0);
    }

    const done = () => {
      if (failures.length) {
        console.error(failures.join("\n"));
        return app.exit(1);
      }
      console.log(`Team room checks passed. ${saved.length} pictures.`);
      app.exit(0);
    };
    // One message and what follows it, by itself (feedback.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "feedback") {
      await require("./feedback.cjs")({ ask, open, room, run, wait, check, shot, size, fits, inSight, click, type, button, labelled, field, says, composer, sleep, THEMES });
      return done();
    }
    // Short windows, and what can be seen of the conversation in them (short.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "short") {
      await require("./short.cjs")({ ask, open, room, run, wait, check, shot, size, zoom, at, tap, deaf, fits, clearly, pressable, click, type, button, labelled, says, row, item, composer, send: sends, sleep, THEMES });
      return done();
    }
    // Writing in them: the strip opened, then the field, then a draft that grows (writing.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "writing") {
      await require("./writing.cjs")({ ask, open, room, run, wait, focused, check, shot, size, zoom, at, tap, insert, mouse, deaf, clearly, pressable, click, type, button, labelled, says, row, composer, scroller, send: sends, sleep, THEMES });
      return done();
    }
    if (process.env.TEAM_PREVIEW_ROOM === "workstreams") {
      await require("./workstreams.cjs")({ ask, open, room, run, wait, check, shot, size, fits, click, type, button, labelled, field, says, row, item, radio, composer, sleep, THEMES });
      return done();
    }
    // The project coordinator: appointed, given authority, acting, asked of the owner, and removed (coordinator.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "coordinator") {
      const pictures = Boolean(process.env.TEAM_PREVIEW_PICTURES);
      await require("./coordinator.cjs")({ ask, open, room, run, wait, check, shot, size, zoom, at, fits, fitsDialog, seeInDialog, click, type, button, labelled, field, says, row, radio, composer, sleep, THEMES, pictures });
      return done();
    }
    // What a run may do without asking, with the terms of succession and review rounds, and who can lead (autonomy.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "autonomy") {
      const pictures = Boolean(process.env.TEAM_PREVIEW_PICTURES);
      await require("./autonomy.cjs")({ ask, open, room, run, wait, focused, check, shot, size, zoom, at, tap, insert, mouse, fits, fitsDialog, seeInDialog, pressable, click, type, button, labelled, field, says, row, sleep, THEMES, pictures });
      return done();
    }
    // How a run stands, and a Workbench over a failed read (standing.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "standing") {
      await require("./standing.cjs")({ ask, open, load, room, run, wait, check, shot, size, fits, click, says, sleep, THEMES });
      return done();
    }
    // Adoption by the leader (adoption.cjs), a task's review rounds (rounds.cjs), the unattended check (overnight.cjs) and
    // what a run left alone may do and says (unattended.cjs).
    if (["adoption", "rounds", "overnight", "unattended"].includes(process.env.TEAM_PREVIEW_ROOM)) {
      const pictures = Boolean(process.env.TEAM_PREVIEW_PICTURES);
      await require(`./${process.env.TEAM_PREVIEW_ROOM}.cjs`)({ ask, open, room, run, wait, focused, check, shot, size, zoom, at, tap, insert, mouse, fits, fitsDialog, seeInDialog, pressable, click, type, button, labelled, field, says, row, radio, sleep, THEMES, pictures });
      return done();
    }
    // The app's own kind of window on the desktop, asked of Windows and pressed with the real pointer (desktop.cjs).
    if (DESKTOP) {
      const desk = await require("./desktop-native.cjs")({ w, screen, run, sleep });
      try {
        await open({ web: "this", replies: true });
        await require("./desktop.cjs")({ ask, room, run, wait, check, sleep, w, screen, desk, type, enter, button, labelled, says, row, radio, composer, OUT, THEMES });
      } finally {
        desk.end();
      }
      return done();
    }
    // Forty workstreams and six hundred sessions: the column, its search, and one recipient among many (large.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "large") {
      await require("./large.cjs")({ ask, open, room, run, wait, check, shot, size, zoom, fits, click, tap, type, button, labelled, says, composer, sleep, THEMES });
      return done();
    }
    // A run's turns, background tasks and long messages in the conversation (conversation.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "conversation") {
      const parts = (process.env.TEAM_PREVIEW_STATES || "turns,background,messages").split(",");
      const pictures = Boolean(process.env.TEAM_PREVIEW_PICTURES);
      await require("./conversation.cjs")({ ask, open, room, run, wait, focused, check, shot, size, zoom, tap, fits, click, type, button, says, composer, send: sends, pressable, scroller, sleep, THEMES, parts, pictures });
      return done();
    }
    // Between workstreams, each with a conversation of its own (threads.cjs).
    if (process.env.TEAM_PREVIEW_ROOM === "threads") {
      await require("./threads.cjs")({ ask, open, room, run, wait, check, shot, size, fits, click, type, button, labelled, field, says, row, composer, sleep, THEMES });
      return done();
    }

    // ---- Team off: the top bar offers it, its address shows the project's setup, and nothing of the room is drawn or
    // kept (setup.cjs walks through the setup itself) ----
    await open({ web: "this", replies: true });
    await wait(`document.querySelector('.topbar [aria-label="Team"]')`, "Team in the top bar with Team off");
    await load("?view=team");
    await wait(says("Set up Team for this project"), "the project's setup with Team off");
    check(!(await run(`Boolean(document.querySelector(".team-main, .team-rail, .team-compose"))`)), "Team off: a part of the room is drawn");
    check((await run(`Object.keys(localStorage).filter((k) => k.includes("team")).join(",")`)) === "", "Team off: the browser kept something of Team");
    await shot("room-team-off-light-1440x900");
    await ask({ step: "team-on" });
    await load("?view=workspace");
    await wait(`document.querySelector('.topbar [aria-label="Team"]')`, "Team in the top bar once a project has it on");
    // The top bar's button opens the room, and says that it is open; the workspace's button leaves it.
    await click(`document.querySelector('.topbar [aria-label="Team"]')`, "Team, in the top bar");
    await wait(`document.querySelector(".team[data-state]") && document.querySelector('.topbar [aria-label="Team"]').getAttribute("aria-pressed") === "true"`, "the room, from the top bar");
    await click(`document.querySelector('.topbar [aria-label="Task workspace"]')`, "Task workspace, in the top bar");
    await wait(`!document.querySelector(".team")`, "the workspace again");

    // ---- made-up data: every state at every size, in both themes ----
    if (process.env.TEAM_PREVIEW_ROOM !== "real")
      for (const state of STATES)
        for (const theme of THEMES)
          for (const at of SIZES) {
            // The first state at every size; the others at the sizes that differ most.
            if (state !== STATES[0] && ![1440, 390].includes(at[0])) continue;
            await size(at);
            await room(`&team-sample=${state}`, theme);
            await sleep(200);
            const name = `room-${state}-${theme}-${at[0]}x${at[1]}`;
            await fits(name);
            check(await run(`document.querySelector(".team[data-sample]") && ${says("Made-up data")}`), `${name}: the made-up data isn't marked as made up`);
            check(await run(`Boolean(${composer})`), `${name}: no composer`);
            await shot(name);
          }

    // ---- what the owner presses, on made-up data ----
    if (process.env.TEAM_PREVIEW_ROOM !== "real")
      for (const theme of THEMES) {
        await size([1440, 900]);
        await room("&team-sample=run", theme);
        // The leader is chosen from the header.
        await click(`document.querySelector(".team-leader-menu")`, "the leader's menu");
        await wait(`document.querySelector("[role=menu]")`, "the open menu");
        check(await run(`document.querySelector("[role=menu] [aria-checked=true]")?.textContent.includes("Lead the login work")`), "The leader's menu doesn't mark who leads");
        await shot(`room-leader-menu-${theme}-1440x900`);
        await run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
        await wait(`!document.querySelector("[role=menu]")`, "the menu closed by Escape");
        check(await run(`document.activeElement === document.querySelector(".team-leader-menu")`), "Escape doesn't give the focus back to the leader's button");
        // An update opens to its details, in place.
        await run(`for (const d of document.querySelectorAll(".team-talk details")) d.open = true; void 0`);
        await shot(`room-details-${theme}-1440x900`);
        // A workstream has a conversation of its own, and a session its part of the team's.
        await click(row("Mobile app"), "the Mobile app workstream");
        await wait(says("Messages and updates for Mobile app.", ".team-filter"), "the workstream's conversation");
        check(!(await run(says("Reset email bug fixed", ".team-talk"))), "A workstream's conversation shows another workstream's update");
        check(!(await run(says("Get login stable by Friday", ".team-talk"))), "A workstream's conversation shows the run's goal, which is the project's");
        await shot(`room-workstream-${theme}-1440x900`);
        await click(row("Codex · Auth"), "the Codex · Auth session");
        await wait(says("Codex · Auth's own conversation, with what it sent the team.", ".team-filter"), "the session's filter");
        check(await run(`document.querySelectorAll(".team-talk .team-msg").length === 1`), "A session's filter shows other sessions' updates");
        await shot(`room-agent-${theme}-1440x900`);
        await click(button("Show everything", ".team-filter"), "Show everything");
        // Searching the conversation.
        await click(labelled("Search the conversation", ".team-main-tools"), "Search");
        await type(field("Search the conversation", ".team-filter"), "camera", "the search field");
        await wait(`document.querySelectorAll(".team-talk .team-msg").length === 1`, "the one update that says camera");
        await shot(`room-search-${theme}-1440x900`);
        await click(labelled("Close the search", ".team-main-tools"), "Close the search");
        // Quick prompts fill the composer and send nothing.
        await click(button("Quick prompts", ".team-compose"), "Quick prompts");
        await wait(`document.querySelector(".team-compose [role=menu]")`, "the prompts");
        await shot(`room-quick-prompts-${theme}-1440x900`);
        await click(item("Ask for a status summary"), "a prompt");
        await wait(`${composer}.value.startsWith("Give me a short status summary")`, "the prompt in the composer");
        // The plan and the tasks are one press away, and the composer stays.
        await click(radio("What to show", "Plan"), "Plan");
        await wait(says("Approve revision 2 of the plan?", ".team-main"), "the plan");
        check(await run(`${composer}.value.startsWith("Give me a short status summary")`), "The draft was lost when the plan was shown");
        await shot(`room-plan-${theme}-1440x900`);
        await click(radio("What to show", "Tasks and rubrics"), "Tasks");
        await wait(`document.querySelector(".team-tasks")`, "the tasks");
        await shot(`room-tasks-${theme}-1440x900`);
        await click(radio("What to show", "Conversation"), "Conversation");
        // A decision's "Review" in the feed goes to its card, and the conversation stays where it was.
        await click(button("Review", ".team-talk"), "Review, on the blocked update");
        check(await run(`document.activeElement?.classList.contains("team-need") || document.activeElement?.closest(".team-side")`), "Review doesn't go to what waits for the owner");
        // The overview hides and shows, and its width is the owner's.
        await click(labelled("Hide the overview", ".team-main-tools"), "Hide the overview");
        await wait(`document.querySelector(".team").dataset.side === "hidden"`, "the overview hidden");
        check(await run(`document.querySelector(".team-main-tools .ui-badge")?.textContent === "7"`), "With the overview hidden, the header doesn't say how much needs the owner");
        await shot(`room-overview-hidden-${theme}-1440x900`);
        await click(`document.querySelector('.team-main-tools [aria-label^="Show the overview"]')`, "Show the overview");
        // Start a run opens over the conversation, never above it.
        await room("&team-sample=ended", theme);
        await click(button("Start a team run…", ".team-compose"), "Start a team run");
        await wait(`document.querySelector("dialog[open]")?.textContent.includes("Start another run")`, "the start dialog");
        await shot(`room-start-run-${theme}-1440x900`);
        await click(labelled("Close", "dialog[open]"), "Close");
        // Narrow: the columns open over the conversation.
        await size([390, 800]);
        await room("&team-sample=run", theme);
        check((await run(`document.querySelector(".team").dataset.rail`)) === "closed", "Narrow: the left column isn't a drawer");
        // The leader's menu opens inside the window, wherever its button stands, and the arrow keys reach its last row.
        await click(`document.querySelector(".team-leader-menu")`, "the leader's menu, narrow");
        await wait(`document.querySelector("[role=menu]")`, "the open menu, narrow");
        await sleep(100);
        const outside = await run(`(() => { const width = document.documentElement.clientWidth;
          return [...document.querySelectorAll("[role=menu], [role=menu] .ui-menu-label, [role=menu] .ui-menu-foot button")].map((el) => el.getBoundingClientRect())
            .filter((r) => r.left < 0 || r.right > width + 1).map((r) => Math.round(r.left) + ".." + Math.round(r.right)); })()`);
        check(outside.length === 0, `Narrow, ${theme}: the leader's menu is outside the window: ${outside.join(", ")}`);
        await shot(`room-leader-menu-${theme}-390x800`);
        await run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); void 0`);
        check(await run(`document.activeElement?.textContent.includes("Leader details")`), "The arrow keys never reach Leader details in the leader's menu");
        await run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
        await wait(`!document.querySelector("[role=menu]")`, "the narrow menu closed by Escape");
        await click(labelled("Show workstreams and agents", ".team-main-head"), "Show workstreams and agents");
        await wait(`document.querySelector(".team").dataset.rail === "open"`, "the left column open");
        await shot(`room-rail-open-${theme}-390x800`);
        await click(row("Login fixes"), "a workstream, in the drawer");
        await wait(`document.querySelector(".team").dataset.rail === "closed"`, "the drawer closed by choosing");
        await click(`document.querySelector('.team-main-tools [aria-label^="Show the overview"]')`, "Show the overview");
        await wait(`document.querySelector(".team").dataset.side === "open"`, "the overview open");
        await fits(`room-side-open-${theme}-390x800`);
        await shot(`room-side-open-${theme}-390x800`);
        await run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
        await wait(`document.querySelector(".team").dataset.side === "closed"`, "the overview closed by Escape");
        await run(`localStorage.removeItem("agent-connector.team-room"); void 0`);
      }

    // ---- two sessions with one long title: what tells them apart is never the part that is cut ----
    /** Each mark drawn there: its text, whether all of it is inside everything that could cut it, and the whole name its row gives on hover. */
    const marksIn = (selector) =>
      run(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => { const r = el.getBoundingClientRect(); let shown = r.width > 0 && r.left >= 0 && r.right <= document.documentElement.clientWidth + 1;
        for (let a = el.parentElement; a && shown; a = a.parentElement) { if (getComputedStyle(a).overflowX === "visible") continue; const box = a.getBoundingClientRect(); shown = r.left >= box.left - 1 && r.right <= box.right + 1; }
        return { text: el.textContent.trim(), shown, title: el.closest("[title]")?.title ?? "" }; })`);
    const TWINS = "Codex · Review the changes to the login screen and verify the mobile regression tests";
    const twins = async (name, selector) => {
      const marks = (await marksIn(selector)).filter((m) => m.title.startsWith(TWINS));
      check(marks.length === 2, `${name}: ${marks.length} of the two sessions that read the same are drawn with a mark`);
      for (const id of ["7f3a9c21…", "b84e0d56…"]) {
        const mark = marks.find((m) => m.text.includes(id));
        check(mark?.shown, `${name}: ${id}, which tells the session apart, is cut or isn't drawn`);
        check(mark?.title === `${TWINS} · ${id}`, `${name}: the whole name of ${id} can't be read on hover (${mark?.title})`);
      }
    };
    if (process.env.TEAM_PREVIEW_ROOM !== "real")
      for (const theme of THEMES)
        for (const at of [
          [1440, 900],
          [390, 800],
        ]) {
          await size(at);
          await room("&team-sample=same-names", theme);
          const name = `room-same-names-${theme}-${at[0]}x${at[1]}`;
          await click(`document.querySelector(".team-leader-menu")`, "the leader's menu, with two sessions that read the same");
          await wait(`document.querySelector("[role=menu]")`, "the open menu");
          await sleep(100);
          await twins(`${name}, the leader's menu`, "[role=menu] .ui-menu-tail");
          await shot(`${name}-menu`);
          await run(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); void 0`);
          await wait(`!document.querySelector("[role=menu]")`, "the menu closed");
          if (at[0] < 900) {
            await click(labelled("Show workstreams and agents", ".team-main-head"), "Show workstreams and agents");
            await wait(`document.querySelector(".team").dataset.rail === "open"`, "the left column open");
            await sleep(250);
          }
          await run(`[...document.querySelectorAll(".team-rail .team-name-mark")].at(-1)?.scrollIntoView({ block: "center" }); void 0`);
          await twins(`${name}, the left column`, ".team-rail .team-name-mark");
          await fits(name);
          await shot(`${name}-rail`);
          await run(`localStorage.removeItem("agent-connector.team-room"); void 0`);
        }

    // ---- the engine's own data: the owner's part pressed in the room ----
    await size([1440, 900]);
    await room("");
    const real = async (name, prepare = async () => {}) => {
      for (const theme of THEMES)
        for (const at of [
          [1440, 900],
          [390, 800],
        ]) {
          await size(at);
          await room("", theme);
          await prepare();
          await sleep(200);
          await fits(`real-${name}-${theme}-${at[0]}x${at[1]}`);
          check(!(await run(`Boolean(document.querySelector(".team[data-sample]")) || ${says("Made-up data")}`)), `${name}: the engine's own data is marked as made up`);
          await shot(`real-${name}-${theme}-${at[0]}x${at[1]}`);
        }
      await size([1440, 900]);
      await room("");
    };
    // Nobody leads, and there is no run: the room is there all the same, and says what to do first.
    await wait(says("Nobody leads yet. Choose a leader to write to.", ".team-compose"), "why nothing can be written yet");
    check(await run(`${composer}.disabled`), "No leader: the composer takes text for nobody");
    await real("no-leader");
    // The leader is chosen from the header, by the existing designation.
    await click(`document.querySelector(".team-leader-menu")`, "the leader's menu");
    await click(item("Lead the login work"), "a session to lead");
    await wait(`document.querySelector(".team-leader-menu").textContent.includes("Leader · Claude Code · Lead the login work")`, "the leader in the header");
    await wait(`!${composer}.disabled`, "the composer, once somebody leads");
    await real("no-run");
    // Writing to the leader: Shift+Enter is a new line, Enter sends, and the message is the owner's in the feed.
    await type(composer, "Before any run: which part of login worries you most?", "the composer");
    await enter(true);
    check(!(await run(`Boolean(document.querySelector(".team-line--owner"))`)), "Shift+Enter sent the message");
    await enter();
    await wait(`document.querySelector(".team-line--owner .team-bubble")?.textContent.startsWith("Before any run")`, "the owner's message in the feed");
    check((await run(`${composer}.value`)) === "", "The composer kept the text it sent");
    await sleep(1500);
    const delivery = await run(`document.querySelector(".team-line--owner")?.dataset.state ?? "delivered"`);
    console.log(`Room: a message typed here ${delivery === "failed" || delivery === "refused" ? "was not delivered on this private engine, and the room says so" : `stands as "${delivery}"`}.`);
    await shot(`real-message-${delivery}-light-1440x900`);
    await ask({ step: "leader-answers" });
    await wait(says("The reset link, because people write to us about it.", ".team-talk"), "the leader's answer in the feed, with no run open");
    await real("before-run");

    // A run is started from a dialog, and its goal is the owner's line in the same conversation.
    await click(button("Start a team run…", ".team-compose"), "Start a team run");
    await type(field("Goal", "dialog[open]"), "Get login stable by Friday, and keep the mobile build moving.", "the goal");
    await type(field("Turn limit", "dialog[open]"), "20", "the turn limit");
    await click(button("Start run", "dialog[open]"), "Start run");
    await wait(`!document.querySelector("dialog[open]")`, "the dialog closed once the run started");
    await wait(says("The run started.", ".team-talk"), "the started run");
    check(await run(says("Before any run: which part of login worries you most?", ".team-talk")), "Starting a run took the earlier conversation away");

    // ---- what the run may do without asking (docs/team-autonomy.md): read, allowed for a night, the report, withdrawn ----
    {
      const summary = (text) => `[...document.querySelectorAll(".team-side summary")].find((s) => s.textContent.includes(${JSON.stringify(text)}))`;
      const inThemes = async (name) => {
        for (const theme of THEMES) {
          await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
          await fits(`${name}-${theme}-1440x900`);
          await shot(`${name}-${theme}-1440x900`);
        }
        await run(`document.documentElement.dataset.theme = "light"; void 0`);
      };
      const show = (text) => run(`${summary(text)}?.scrollIntoView({ block: "start" }); void 0`);
      await click(summary("Without asking"), "Without asking, in the overview");
      try {
        await wait(says("Nothing is allowed without asking.", ".team-side"), "how it stands with nothing allowed");
      } catch (error) {
        // The page's text is long: what the section itself says is what tells why.
        throw Error(`${error.message.slice(0, 80)} The section shows: ${await run(`${summary("Without asking")}?.parentElement?.innerText.slice(0, 600)`)} · open: ${await run(`${summary("Without asking")}?.parentElement?.open`)}`);
      }
      check(!(await run(says("Withdraw", ".team-side"))), "Nothing was allowed, and the section offers to withdraw it");
      await click(summary("Allow for a night"), "Allow for a night");
      // The run's turn limit is the owner's own, set on the run: nothing here is about it.
      check(!(await run(says("raise the turn limit", ".team-side"))), "The form offers a raise of the turn limit");
      await show("Without asking");
      await inThemes("real-without-asking-form");
      await click(button("Allow", ".team-side"), "Allow");
      await wait(says("Allowed until", ".team-side"), "what was allowed, standing");
      check(await run(says("A worker that is gone isn't replaced.", ".team-side")), "What was allowed doesn't say what it leaves to the owner");
      check(await run(says("A session counts as gone after 10 minutes. At most 40 steps are taken without asking.", ".team-side")), "What was allowed doesn't say its two limits");
      // Changing it keeps the end it has unless the owner asks for a new one.
      await click(summary("Change what is allowed"), "Change what is allowed");
      check(await run(says("Leave empty to keep the end at", ".team-side")), "The form over what stands doesn't say that its end is kept");
      await show("Without asking");
      await inThemes("real-without-asking-allowed");
      await click(button("Withdraw", ".team-side"), "Withdraw");
      await wait(says("You withdrew what you allowed.", ".team-side"), "what was allowed, withdrawn");
      // What was withdrawn isn't offered back: the form allows nothing again, and has no earlier end to keep.
      check(!(await run(says("Leave empty to keep the end at", ".team-side"))), "The form offers to keep an end the owner withdrew");
      await click(summary("Without asking"), "Without asking, closed again");
      // The project's report is a section of its own, there whether or not a run is on.
      await click(summary("Report"), "Report, in the overview");
      await click(button("Read the report", ".team-side"), "Read the report");
      await wait(`document.querySelector("dialog[open]")?.textContent.includes("Team report")`, "the report");
      await inThemes("real-report");
      await run(`document.querySelector("dialog[open]").dispatchEvent(new Event("cancel", { cancelable: true })); void 0`);
      await run(`document.querySelector("dialog[open]")?.close(); void 0`);
      await wait(`!document.querySelector("dialog[open]")`, "the report closed");
      await click(summary("Report"), "Report, closed again");
      await run(`document.querySelector(".team-side")?.scrollTo?.(0, 0); void 0`);
    }
    await ask({ step: "talk" });
    await wait(says("Login comes first.", ".team-talk"), "the leader's own words");
    await ask({ step: "propose" });
    await wait(says("Approve the plan?", ".team-side"), "the plan under Needs you");
    await real("plan-waits");
    await click(button("Review the plan", ".team-side"), "Review the plan");
    await wait(says("Approve the plan?", ".team-main"), "the plan");
    await click(button("Approve", ".team-main"), "Approve");
    await click(radio("What to show", "Conversation"), "Conversation");
    await wait(says("You approved the plan.", ".team-talk"), "the approval in the feed");
    await ask({ step: "work" });
    await wait(`document.querySelectorAll(".team-talk .team-update").length > 0`, "the sessions' updates");
    await real("working");

    // Two reports in a row from one session about one task are one update. The earlier one is under it, whole: every
    // line its session wrote, and the report it came with.
    await ask({ step: "progress-twice" });
    for (const theme of THEMES) {
      await room("", theme);
      await wait(says("1 earlier update on this", ".team-talk"), "a folded update");
      await run(`for (const d of document.querySelectorAll(".team-talk details")) d.open = true; void 0`);
      await run(`${scroller}.scrollTop = ${scroller}.scrollHeight; void 0`);
      const under = (text) => `[...document.querySelectorAll(".team-earlier-updates")].some((el) => el.textContent.includes(${JSON.stringify(text)}))`;
      check(await run(under("The third thing: nothing tests a link that is used twice.")), "A folded update lost the end of what its session wrote");
      check(await run(under("Add the test for a link used twice.")), "A folded update lost the report it came with");
      await shot(`real-folded-updates-${theme}-1440x900`);
    }
    await room("");

    // Lines that arrive while the owner reads back move nothing; at the end, the feed follows.
    await ask({ step: "long-talk" });
    await wait(says("Answer 24:", ".team-talk"), "a long conversation");
    await run(`${scroller}.scrollTop = ${scroller}.scrollHeight; void 0`);
    await sleep(200);
    await run(`${scroller}.scrollTop = 300; void 0`);
    await sleep(200);
    await ask({ step: "more-talk" });
    await wait(says("Line 1 since then", ".team-talk"), "a line arriving");
    check(Math.abs((await run(`${scroller}.scrollTop`)) - 300) < 4, "A line that arrived moved the conversation while it was read");
    await wait(`[...document.querySelectorAll(".team-latest button")].some((b) => b.textContent.includes("Jump to latest"))`, "Jump to latest");
    await shot("real-long-reading-back-light-1440x900");
    await click(`document.querySelector(".team-latest button")`, "Jump to latest");
    await sleep(900);
    check(await run(`${scroller}.scrollHeight - ${scroller}.scrollTop - ${scroller}.clientHeight < 48`), "Jump to latest doesn't reach the end");
    await ask({ step: "more-talk" });
    await wait(says("Line 2 since then", ".team-talk"), "another line arriving");
    await sleep(200);
    check(await run(`${scroller}.scrollHeight - ${scroller}.scrollTop - ${scroller}.clientHeight < 48`), "At its end, the conversation doesn't follow a new line");
    await real("long");

    // Paused, from the overview.
    await click(button("Pause this run", ".team-side"), "Pause this run");
    await wait(says("This run is paused", ".team-side"), "the paused run");
    await real("paused");
    await click(button("Resume this run", ".team-side"), "Resume this run");
    await wait(`!${says("This run is paused", ".team-side")}`, "the run resumed");

    // Another leader, from the header: the conversation, the workstreams and the tasks stay.
    const lines = await run(`document.querySelectorAll(".team-talk > li").length`);
    await click(`document.querySelector(".team-leader-menu")`, "the leader's menu");
    await wait(`document.querySelector("[role=menu]")`, "the open menu");
    await shot("real-leader-menu-light-1440x900");
    await click(item("Docs and reviews"), "another session to lead");
    await wait(`document.querySelector(".team-leader-menu").textContent.includes("Docs and reviews")`, "the new leader in the header");
    await wait(says("Leader changed to Claude Code · Docs and reviews.", ".team-talk"), "the change, said in the conversation");
    check((await run(`document.querySelectorAll(".team-talk > li").length`)) >= lines, "A new leader took lines out of the conversation");
    for (const kept of ["Login comes first.", "Before any run: which part of login worries you most?"]) check(await run(says(kept, ".team-talk")), `A new leader took "${kept}" out of the conversation`);
    check(await run(says("Login fixes", ".team-rail")), "A new leader took the workstream away");
    await real("leader-switched");

    // A session that closed: the room says so beside it, and where it leads, why nothing can be written.
    await ask({ step: "close-leader" });
    await wait(says("is closed. Agent Connector doesn't open it", ".team-compose"), "a closed leader, said at the composer");
    check(await run(`${composer}.disabled`), "A closed leader: the composer still takes text");
    await real("disconnected");
    await ask({ step: "open-leader" });
    await wait(`!${composer}.disabled`, "the leader open again");

    // After the run the room is the same room.
    await click(`[...document.querySelectorAll(".team-side .ui-confirm button, .team-side button")].find((b) => b.textContent.trim() === "Stop run")`, "Stop run");
    await click(`[...document.querySelectorAll(".team-side .ui-confirm button")].filter((b) => b.textContent.trim() === "Stop run").at(-1)`, "Stop run, confirmed");
    await wait(says("The run ended.", ".team-talk"), "the ended run");
    check(!(await run(`${composer}.disabled`)), "After a run, the composer is closed");
    check(await run(says("Login comes first.", ".team-talk")), "The run's conversation is gone once it ended");
    await ask({ step: "after-run" });
    await wait(says("Nothing more is running. Tell me when you want the next run.", ".team-talk"), "what the leader says after the run");
    await real("ended");

    // ---- what becomes of a message the owner writes ----
    const send = `[...document.querySelectorAll(".team-compose button")].find((b) => b.textContent.trim() === "Send")`;
    const mine = (text) => `[...document.querySelectorAll(".team-line--owner")].find((l) => l.querySelector(".team-bubble")?.textContent === ${JSON.stringify(text)})`;
    /**
     * A draft begun for one leader, once another leads: it is held with its words, it goes to nobody, and the owner
     * confirms who it goes to now. Then the composer writes to that session, with the draft as it was.
     */
    const confirmTo = async (name, what) => {
      const draft = await run(`${composer}.value`);
      await wait(says("Confirm the recipient again.", ".team-compose"), `the draft held, for ${what}`);
      check((await run(`${send}.getAttribute("aria-disabled")`)) === "true", `${what}: a held draft can be sent before its recipient is confirmed`);
      await click(button("Change", ".team-compose"), `Change, for ${what}`);
      await wait(says("Your draft is saved.", "dialog[open]"), "the picker saying why, and that the draft is kept");
      await click(`[...document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main")].find((b) => b.textContent.includes(${JSON.stringify(name)}))`, `${name}, in the picker`);
      await wait(`${composer}.getAttribute("aria-label")?.includes(${JSON.stringify(name)}) && ${send}.getAttribute("aria-disabled") !== "true"`, what);
      check((await run(`${composer}.value`)) === draft, `${what}: confirming the recipient changed the draft`);
    };
    const toEnd = () => run(`${scroller}.scrollTop = ${scroller}.scrollHeight; void 0`);
    // The owner leaves Team while the engine hasn't answered a send, and comes back: the message has its answer, and
    // the composer sends again.
    await run(`(() => { const real = window.fetch; window.heldReplies = [];
      window.fetch = (input, init) => /\\/reply$/.test(String(input)) && init?.method === "POST" && window.heldReplies
        ? new Promise((go, fail) => window.heldReplies.push(() => real(input, init).then(go, fail))) : real(input, init); })()`);
    await type(composer, "Sent just before leaving the room.", "the composer");
    await enter();
    await wait(`${mine("Sent just before leaving the room.")}?.dataset.state === "sending"`, "a message on its way");
    check((await run(`${send}.getAttribute("aria-busy")`)) === "true", "While a message is on its way, Send doesn't say so");
    await click(`document.querySelector('.topbar [aria-label="Task workspace"]')`, "Task workspace, while a message is on its way");
    await wait(`!document.querySelector(".team")`, "the workspace, with the room gone");
    await run(`(() => { for (const go of window.heldReplies) go(); window.heldReplies = null; })()`);
    await sleep(600);
    await click(`document.querySelector('.topbar [aria-label="Team"]')`, "Team again");
    await wait(`document.querySelector(".team[data-state]") && ${mine("Sent just before leaving the room.")}`, "the room again, with the message");
    await wait(`${mine("Sent just before leaving the room.")}.dataset.state !== "waiting"`, "the engine's word on the message");
    const stands = await run(`${mine("Sent just before leaving the room.")}.dataset.state`);
    check(stands === "started", `A message sent just before leaving Team stands as "${stands}", not as delivered`);
    check((await run(`${send}.getAttribute("aria-busy")`)) !== "true", "After leaving Team during a send, Send stays busy");
    await type(composer, "And one more, after coming back.", "the composer, after coming back");
    await enter();
    await wait(`${mine("And one more, after coming back.")}?.dataset.state === "started"`, "a message sent after coming back");

    // Somebody else wrote "Please go ahead" into the leader's conversation. The owner writes the same words, and the
    // session's client refuses them: the earlier line stays somebody's, and the owner's message says it wasn't delivered.
    await ask({ step: "said-before" });
    await wait(`[...document.querySelectorAll(".team-line--note")].some((l) => l.textContent.includes("Please go ahead"))`, "the words somebody else wrote");
    await ask({ step: "refuse-replies" });
    await type(composer, "Please go ahead", "the composer");
    await enter();
    await wait(`${mine("Please go ahead")}?.dataset.state === "refused"`, "a refused message");
    const refusal = async (name) => {
      check(await run(`${mine("Please go ahead")}.textContent.includes("Not delivered: The client refused it.")`), `${name}: a refused message doesn't say that it wasn't delivered`);
      check(await run(`${mine("Please go ahead")}.textContent.includes("Send again to Claude Code · Docs and reviews")`), `${name}: Send again doesn't name where it goes`);
      check(await run(`[...document.querySelectorAll(".team-line--note")].filter((l) => l.textContent.includes("Please go ahead")).length === 1`), `${name}: the words somebody else wrote are shown as the owner's`);
      check(await run(`document.querySelectorAll(".team-line--owner[data-state=refused]").length === 1`), `${name}: the refused message isn't there once`);
    };
    for (const theme of THEMES) {
      await room("", theme);
      await wait(`${mine("Please go ahead")}?.dataset.state === "refused"`, "the refused message, kept by the browser");
      await toEnd();
      await refusal(`refused, ${theme}`);
      await shot(`real-message-refused-${theme}-1440x900`);
    }
    await room("");
    await ask({ step: "take-replies" });

    // A press on Send that began for one leader sends nothing once another leads, and the draft goes to nobody the
    // owner didn't confirm: it is held with its words, and a whole press sends it once they chose who it goes to now.
    await type(composer, "For whoever led when I pressed.", "the composer");
    const press = async (type) => {
      const at = await run(`(() => { const r = ${send}.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      w.webContents.sendInputEvent({ type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      await sleep(120);
    };
    await press("mouseDown");
    await ask({ step: "lead-again" });
    await wait(says("Confirm the recipient again.", ".team-compose"), "the draft held once another was appointed under the press");
    await press("mouseUp");
    await sleep(700);
    check((await run(`${composer}.value`)) === "For whoever led when I pressed.", "A press on Send that began for another leader sent the message");
    check(!(await run(`Boolean(${mine("For whoever led when I pressed.")})`)), "A press on Send that began for another leader put a message in the feed");
    await confirmTo("Lead the login work", "the composer writing to the leader the owner confirmed");
    await press("mouseDown");
    await press("mouseUp");
    await wait(`${mine("For whoever led when I pressed.")}?.dataset.state === "started"`, "the message, sent by a whole press");
    check((await run(`${composer}.value`)) === "", "A whole press on Send didn't send");
    // The refused message was written to the leader before. It isn't offered to that session again, nor to the new one unseen.
    await wait(`${mine("Please go ahead")}.textContent.includes("which doesn't lead now")`, "why a message to a former leader isn't sent again");
    check(!(await run(`[...${mine("Please go ahead")}.querySelectorAll("button")].some((b) => b.textContent.startsWith("Send again"))`)), "Send again is offered for a session that no longer leads");
    await toEnd();
    await shot("real-message-former-leader-light-1440x900");
    await click(`[...${mine("Please go ahead")}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Edit it")`, "Edit it");
    await wait(`${composer}.value === "Please go ahead" && !${mine("Please go ahead")}`, "the message back in the composer");
    await type(composer, "", "the composer, cleared");

    // Every control is reached with Tab, and shows where the focus is.
    w.webContents.debugger.attach("1.3");
    await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    await run(`document.querySelector(".team button, .team select").focus(); void 0`);
    // The mouse was used just before (the presses on Send), and a browser draws no focus outline on what a program
    // focuses after that. One Tab on and one back, by the keyboard, and the walk begins where it would for a person.
    for (const modifiers of [[], ["shift"]]) {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab", modifiers });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab", modifiers });
      await sleep(60);
    }
    const seen = [];
    const unringed = [];
    for (let i = 0; i < 200; i++) {
      const at = await run(`(() => { const el = document.activeElement; if (!el || !el.closest(".team")) return null; const s = getComputedStyle(el); const box = el.closest(".ui-composer") ? getComputedStyle(el.closest(".ui-composer")) : s;
        // The app's resize handle shows the focus as its own line.
        const line = el.getAttribute("role") === "separator" && !/rgba\(0, 0, 0, 0\)|transparent/.test(getComputedStyle(el, "::after").backgroundColor);
        return { name: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 50), ring: line || (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (box.outlineStyle !== "none" && parseFloat(box.outlineWidth) > 0) }; })()`);
      if (!at) break;
      seen.push(at.name);
      if (!at.ring) unringed.push(at.name);
      w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
      await sleep(40);
    }
    for (const name of ["All workstreams", "Conversation", "Leader ·", "Search the conversation", "Message ", "Quick prompts", "Send", "Pause all"])
      check(
        seen.some((s) => s.includes(name)),
        `Keyboard: Tab never reached "${name}" (reached: ${seen.join(" | ")})`,
      );
    check(unringed.length === 0, `Keyboard: no focus outline on: ${unringed.join(" | ")}`);

    // ---- what the second review found, pressed as it was reproduced there ----
    // The page's requests are watched, and some are made to go wrong as a network or an engine would make them.
    await room("");
    await run(`(() => { const real = window.fetch; const on = (window.r2 = { posts: [], lose: false, deaf: false, refuse: false, release: null, slow: false, designate: null, late: false, boards: [], room: false, bodies: [] });
      window.fetch = async (input, init) => { const url = String(input); const method = init?.method ?? "GET";
        if (method === "POST") on.posts.push(url);
        if (method === "POST" && /\\/reply$/.test(url)) on.bodies.push(String(init.body));
        // A change of leader stays on its way until it is let through.
        if (on.slow && method === "POST" && url.endsWith("/api/v1/working-state/designations")) await new Promise((go) => (on.designate = go));
        // The room's own read asks for its runs and for the board in one go. Any other read of the board is the
        // workbench's, for its own views: that one is answered late.
        if (method === "GET" && url.includes("/api/v1/working-state/runs?project=")) { on.room = true; setTimeout(() => (on.room = false), 0); }
        if (on.late && method === "GET" && url.includes("/api/v1/working-state/board") && !on.room) await new Promise((go) => on.boards.push(go));
        // The engine takes the message, and its answer is lost on the way back.
        if (on.lose && method === "POST" && /\\/reply$/.test(url)) { await real(input, init); throw new TypeError("Failed to fetch"); }
        // The engine doesn't answer what the Team room reads.
        if (on.deaf && method === "GET" && url.includes("/api/v1/working-state/runs")) throw new TypeError("Failed to fetch");
        // The engine refuses a new workstream, after a while.
        if (on.refuse && method === "POST" && url.endsWith("/api/v1/workbench/workstreams")) { await new Promise((go) => (on.release = go));
          return new Response(JSON.stringify({ error: "A workstream with this name exists." }), { status: 409, headers: { "content-type": "application/json" } }); }
        return real(input, init); }; })()`);
    const posts = (to) => run(`window.r2.posts.filter((u) => u.includes(${JSON.stringify(to)}))`);
    const key = async (type, keyCode) => {
      w.webContents.sendInputEvent({ type, keyCode });
      await sleep(120);
    };
    const leaderButton = `document.querySelector(".team-leader-menu")`;
    const paint = (theme) => run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
    const both = async (name) => {
      for (const theme of THEMES) {
        await paint(theme);
        await shot(`${name}-${theme}-1440x900`);
      }
      await paint("light");
    };

    // B3. Space goes down on a session in the leader's menu. Before it comes up, another run is the project's run.
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "Round 2 begins with another leader than the one it expects");
    await click(leaderButton, "the leader's menu");
    await wait(item("Docs and reviews"), "the session to choose");
    await run(`${item("Docs and reviews")}.focus(); void 0`);
    await key("keyDown", "Space");
    await ask({ step: "run-under-press" });
    await wait(says("Make signing up simpler as well.", ".team-talk"), "the run that started under the press");
    const stillOpen = await run(`Boolean(${item("Docs and reviews")})`);
    await key("keyUp", "Space");
    await sleep(700);
    check((await posts("/designations")).length === 0, "A press on the leader's menu that began under one run chose a leader for the next");
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "A press that began under another run changed who leads");
    console.log(`Room: the leader's menu ${stillOpen ? "stayed open" : "closed"} while another run started under a held key, and nothing was sent.`);
    // A whole press over the run that is shown chooses.
    if (!(await run(`Boolean(${item("Docs and reviews")})`))) await click(leaderButton, "the leader's menu again");
    await wait(item("Docs and reviews"), "the session to choose, under the new run");
    await run(`${item("Docs and reviews")}.focus(); void 0`);
    await key("keyDown", "Space");
    await key("keyUp", "Space");
    await wait(`${leaderButton}.textContent.includes("Docs and reviews")`, "the leader chosen by a whole press");
    check((await posts("/designations")).length === 1, "A whole press on the leader's menu didn't choose once");
    await wait(`${composer}.getAttribute("aria-label")?.includes("Docs and reviews") && !${composer}.disabled`, "the composer writing to the new leader");

    // A key held since before the composer had the focus sends nothing: only a new press of Enter does.
    await type(composer, "Typed, and not sent by a key that was already down.", "the composer");
    await run(`${composer}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true })); void 0`);
    await sleep(400);
    check((await posts("/reply")).length === 0 && (await run(`${composer}.value`)) !== "", "A key that was held down sent the message");
    await type(composer, "", "the composer, cleared");

    // B6. The engine takes a message and its answer is lost. The room doesn't say "Not sent", and one press on
    // "Send again" sends nothing: it asks first.
    await run(`window.r2.lose = true; void 0`);
    await type(composer, "Tell me when the suite is green.", "the composer");
    await enter();
    await wait(`${mine("Tell me when the suite is green.")}?.dataset.state === "unknown"`, "a message whose answer was lost");
    await run(`window.r2.lose = false; void 0`);
    const lost = mine("Tell me when the suite is green.");
    check(await run(`${lost}.textContent.includes("Not known whether it was delivered")`), "A message whose answer was lost doesn't say that it may have been sent");
    check(!(await run(`${lost}.textContent.includes("Not sent")`)), "A message whose answer was lost is called not sent");
    check((await run(`${send}.getAttribute("aria-busy")`)) !== "true", "After a lost answer, Send stays busy");
    const toDocs = await posts("/reply");
    check(toDocs.length === 1, `The message with the lost answer was sent ${toDocs.length} times`);
    await toEnd();
    const againButton = `[...${lost}.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("Send again to"))`;
    await wait(againButton, "Send again, on the message with the lost answer");
    await run(`${againButton}.focus(); void 0`);
    await key("keyDown", "Space");
    await key("keyUp", "Space");
    await wait(`[...${lost}.querySelectorAll("button")].some((b) => b.textContent.trim() === "Send it again")`, "the question before a second copy is sent");
    await sleep(500);
    check((await posts("/reply")).length === 1, "One press on Send again sent a second copy of a message that may have arrived");
    check(await run(`/may already have reached|very likely arrived/.test(${lost}.textContent)`), "Send again doesn't say that the message may arrive twice");
    await toEnd();
    await both("real-message-unknown-asks");
    await click(`[...${lost}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Cancel")`, "Cancel");
    await sleep(300);
    check((await posts("/reply")).length === 1, "Cancel sent the message");
    await toEnd();
    await both("real-message-unknown");
    await click(`[...${lost}.querySelectorAll("button")].find((b) => b.textContent.trim() === "It arrived: remove this")`, "It arrived: remove this");
    await wait(`!${lost}`, "the message taken out of the feed");
    check((await posts("/reply")).length === 1, "Removing the message sent it");

    // B2. The owner changes the leader, and the engine doesn't answer the read that follows. The page still shows the
    // former leader: Enter sends nothing to it, and nothing else is changed from here either.
    await type(composer, "For the leader this page shows.", "the composer");
    await run(`window.r2.deaf = true; void 0`);
    await click(leaderButton, "the leader's menu");
    await click(item("Lead the login work"), "another session to lead");
    await wait(says("Team not updated"), "a read that wasn't answered, after the change");
    check((await posts("/designations")).length === 2, "The leader wasn't changed before the read failed");
    check(await run(`${leaderButton}.textContent.includes("Docs and reviews")`), "The page read the new leader although the engine didn't answer");
    await wait(says("Nothing is sent until the team has been read again.", ".team-compose"), "why the composer sends nothing");
    await enter();
    await sleep(700);
    check((await posts("/reply")).length === 1, "Enter sent a message to the session that led before the change");
    check((await run(`${composer}.value`)) === "For the leader this page shows.", "The composer lost what was typed while it couldn't be sent");
    check(!(await run(`${composer}.disabled`)), "While the page isn't current, the composer takes no text");
    check((await run(`${send}.getAttribute("aria-disabled")`)) === "true", "While the page isn't current, Send looks ready");
    await press("mouseDown");
    await press("mouseUp");
    await sleep(500);
    check((await posts("/reply")).length === 1, "A press on Send sent a message to the session that led before the change");
    check(await run(`${leaderButton}.disabled`), "While the page isn't current, a leader can be chosen from it");
    const live = await run(`[...document.querySelectorAll(".team-side button")].filter((b) => /^(Pause|Resume|Stop|Set limit)/.test(b.textContent.trim()) && !b.disabled && b.getAttribute("aria-disabled") !== "true").map((b) => b.textContent.trim())`);
    check(live.length === 0, `While the page isn't current, the run can be changed from it: ${live.join(", ")}`);
    await both("real-stale-held");
    // The owner asks again and the engine answers: the page shows who leads now, and the message goes there.
    const retry = `[...document.querySelectorAll(".team-compose button")].find((b) => b.textContent.trim() === "Try again")`;
    await wait(retry, "Try again, at the composer");
    await run(`window.r2.deaf = false; ${retry}.click(); void 0`);
    await wait(`${leaderButton}.textContent.includes("Lead the login work") && !${says("Team not updated")}`, "the team read again");
    await confirmTo("Lead the login work", "the composer writing to who leads now");
    await enter();
    await wait(`${mine("For the leader this page shows.")}?.dataset.state === "started"`, "the message, delivered to who leads now");
    const sent = await posts("/reply");
    check(sent.length === 2 && sent[1] !== toDocs[0], `After the team was read again the message went to the former leader (${sent.join(", ")})`);

    // B5. A workstream that the engine refuses: the form stays through the save, with the name and then with why.
    await run(`window.r2.refuse = true; void 0`);
    await click(labelled("New workstream", ".team-rail"), "New workstream");
    const nameField = field("Name", "dialog[open]");
    await type(nameField, "Sign-up fixes", "the workstream's name");
    const createButton = `[...document.querySelectorAll("dialog[open] button")].find((b) => b.textContent.trim() === "Create workstream")`;
    await click(createButton, "Create workstream");
    await wait(`window.r2.release`, "the save on its way");
    await sleep(300);
    check(await run(`Boolean(document.querySelector("dialog[open]")) && ${nameField}?.value === "Sign-up fixes"`), "While a workstream is being saved, its form or its name is gone");
    check(await run(`${createButton}?.getAttribute("aria-busy") === "true"`), "While a workstream is being saved, the form doesn't say so");
    await shot("real-new-stream-saving-light-1440x900");
    await run(`window.r2.release(); window.r2.release = null; window.r2.refuse = false; void 0`);
    await wait(`document.querySelector("dialog[open] .ui-field-message")`, "why the workstream wasn't created");
    check(await run(`${nameField}?.value === "Sign-up fixes"`), "A workstream that wasn't created lost its name");
    check(await run(`document.querySelector("dialog[open] .ui-field-message").textContent.includes("A workstream with this name exists.")`), "A workstream that wasn't created doesn't say why");
    check(!(await run(`${nameField}.disabled`)), "After a failed save the name can't be changed");
    await both("real-new-stream-failed");
    // Tried again, it is made, and only then the form closes and the name is forgotten.
    await click(createButton, "Create workstream, again");
    await wait(`!document.querySelector("dialog[open]")`, "the form closed once the workstream exists");
    await wait(says("Sign-up fixes", ".team-rail"), "the new workstream in the left column");
    check((await posts("/api/v1/workbench/workstreams")).length === 2, "The workstream wasn't created by one refused and one accepted request");
    await click(labelled("New workstream", ".team-rail"), "New workstream, once more");
    await wait(nameField, "an empty form");
    check((await run(`${nameField}.value`)) === "", "A workstream that was created left its name in the form");
    await click(labelled("Close", "dialog[open]"), "Close");

    // ---- what the third review found: two orders of events in which a message went to the leader from before ----
    // B. A change of leader is on its way. Something else changes meanwhile and the room reads, and that read is
    // answered from before the change. Nothing is sent until the change was answered and the room has read after it.
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "Round 3 begins with another leader than the one it expects");
    let replied = (await posts("/reply")).length;
    await type(composer, "Written while the leader changes.", "the composer");
    await run(`window.r2.slow = true; void 0`);
    await click(leaderButton, "the leader's menu");
    await click(item("Docs and reviews"), "another session to lead, by a request that stays on its way");
    await wait(`window.r2.designate`, "the change of leader on its way");
    await ask({ step: "more-talk" });
    await wait(says("Line 3 since then", ".team-talk"), "a read answered while the change is on its way");
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "The read during the change wasn't answered from before it");
    check((await run(`${send}.getAttribute("aria-disabled")`)) === "true", "While a change of leader is on its way, Send is ready for the leader from before");
    check(await run(says("Reading the team again…", ".team-compose")), "While a change of leader is on its way, the composer doesn't say why it waits");
    await enter();
    await press("mouseDown");
    await press("mouseUp");
    await sleep(600);
    check((await posts("/reply")).length === replied, "While a change of leader was on its way, a message went to the leader from before");
    check((await run(`${composer}.value`)) === "Written while the leader changes.", "The composer lost what was typed while the leader changed");
    await shot("real-leader-changing-light-1440x900");
    await run(`window.r2.slow = false; window.r2.designate(); window.r2.designate = null; void 0`);
    await wait(`${leaderButton}.textContent.includes("Docs and reviews")`, "the new leader, once the change was answered and the room read again");
    await confirmTo("Docs and reviews", "the composer writing to the new leader");
    await enter();
    await wait(`${mine("Written while the leader changes.")}?.dataset.state === "started"`, "the message, delivered to the new leader");
    let urls = await posts("/reply");
    check(urls.length === replied + 1 && urls.at(-1) === toDocs[0], `After the change of leader the message went to ${urls.at(-1)}`);

    // A. After a run ended, who leads is on the board. The owner chooses another leader, and the workbench's own read
    // of the board is answered late: the room shows and writes to the new leader by its own read all the same.
    await click(`[...document.querySelectorAll(".team-side .ui-confirm button, .team-side button")].find((b) => b.textContent.trim() === "Stop run")`, "Stop run");
    await click(`[...document.querySelectorAll(".team-side .ui-confirm button")].filter((b) => b.textContent.trim() === "Stop run").at(-1)`, "Stop run, confirmed");
    await wait(`document.querySelector(".team").dataset.state === "ended"`, "the second run, ended");
    await wait(`${leaderButton}.textContent.includes("Docs and reviews") && !${leaderButton}.disabled`, "the project's leader after the run");
    replied = (await posts("/reply")).length;
    await run(`window.r2.late = true; void 0`);
    await click(leaderButton, "the leader's menu, after the run");
    await click(item("Lead the login work"), "another session to lead, after the run");
    await wait(`window.r2.boards.length > 0`, "the workbench's read of the board, not answered yet");
    await wait(`${leaderButton}.textContent.includes("Lead the login work")`, "the new leader, by the room's own read of the board");
    await type(composer, "After the run, to who leads now.", "the composer");
    await wait(`${composer}.getAttribute("aria-label")?.includes("Lead the login work") && ${send}.getAttribute("aria-disabled") !== "true"`, "the composer writing to the new leader, after the run");
    check(await run(`window.r2.boards.length > 0`), "The workbench's read of the board was answered before the room showed the new leader");
    await enter();
    await wait(`${mine("After the run, to who leads now.")}?.dataset.state === "started"`, "the message, delivered after the run");
    urls = await posts("/reply");
    check(urls.length === replied + 1 && urls.at(-1) === sent[1], `After the run the message went to ${urls.at(-1)}, not to the leader that was just chosen`);
    check(urls.at(-1) !== toDocs[0], "After the run the message went to the leader from before");
    await run(`window.r2.late = false; for (const go of window.r2.boards.splice(0)) go(); void 0`);

    // ---- what the fourth review found: the room is drawn again while a change of leader is on its way ----
    // The owner chooses another leader, looks at the tasks before the engine answered, and comes back. The room that
    // is drawn then reads who led before. Nothing is sent by it until the change was answered and read.
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "Round 4 begins with another leader than the one it expects");
    replied = (await posts("/reply")).length;
    await type(composer, "Written before I looked elsewhere.", "the composer");
    await run(`window.r2.slow = true; void 0`);
    await click(leaderButton, "the leader's menu");
    await click(item("Docs and reviews"), "another session to lead, by a request that stays on its way");
    await wait(`window.r2.designate`, "the change of leader on its way");
    await click(`document.querySelector('[aria-label="Task workspace"]')`, "the task workspace, in the app's navigation");
    await wait(`!document.querySelector(".team")`, "the Team room taken off the page");
    await click(`document.querySelector('[aria-label="Team"]')`, "Team, in the app's navigation");
    await wait(`document.querySelector(".team[data-state]") && ${leaderButton}`, "the Team room, drawn again");
    check(await run(`${leaderButton}.textContent.includes("Lead the login work")`), "The room that was drawn again didn't read who led before the change");
    check((await run(`${composer}.value`)) === "Written before I looked elsewhere.", "What was typed was lost with the room");
    check((await run(`${send}.getAttribute("aria-disabled")`)) === "true", "A room drawn while a change of leader is on its way has Send ready for the leader from before");
    check(await run(says("Reading the team again…", ".team-compose")), "A room drawn while a change of leader is on its way doesn't say why it waits");
    await enter();
    await press("mouseDown");
    await press("mouseUp");
    await sleep(600);
    check((await posts("/reply")).length === replied, "From a room drawn while a change of leader was on its way, a message went to the leader from before");
    await shot("real-leader-changing-redrawn-light-1440x900");
    // The change is answered to the page that is gone. The room on the page reads again all the same.
    await run(`window.r2.slow = false; window.r2.designate(); window.r2.designate = null; void 0`);
    await wait(`${leaderButton}.textContent.includes("Docs and reviews")`, "the new leader, once the change was answered and the room that is drawn now read again");
    await confirmTo("Docs and reviews", "the composer writing to the new leader, in the room drawn again");
    await enter();
    await wait(`${mine("Written before I looked elsewhere.")}?.dataset.state === "started"`, "the message, delivered to the new leader from the room drawn again");
    urls = await posts("/reply");
    check(urls.length === replied + 1 && urls.at(-1) === toDocs[0], `From the room drawn again the message went to ${urls.at(-1)}`);
    // Every message says as what its session is written to, which the engine holds it to.
    const last = JSON.parse(await run(`window.r2.bodies.at(-1)`));
    check(
      last.text === "Written before I looked elsewhere." && typeof last.leading?.project === "string" && last.leading.run === null && Object.keys(last).length === 2,
      `The message didn't say as what its session is written to: ${JSON.stringify(last)}`,
    );

    // ---- what the fifth review found ----
    // B1. Space goes down on Send in a run. The run ends in another window, under the same leader, and the room reads
    // again. The key comes up: nothing is sent, because the message was written in the run.
    const space = async (on, what) => {
      await wait(on, what);
      await run(`${on}.focus(); void 0`);
      await key("keyDown", "Space");
    };
    const body = async () => JSON.parse((await run(`window.r2.bodies.at(-1)`)) ?? "{}");
    const ready = `${send}.getAttribute("aria-disabled") !== "true" && ${send}.getAttribute("aria-busy") !== "true"`;
    check(await run(`${leaderButton}.textContent.includes("Docs and reviews")`), "Round 5 begins with another leader than the one it expects");
    await ask({ step: "run-begins" });
    await wait(`document.querySelector(".team").dataset.state !== "ended" && ${says("Tidy the help pages.", ".team-talk")}`, "a run under the leader that stands");
    replied = (await posts("/reply")).length;
    await type(composer, "Continue the current plan.", "the composer");
    await wait(ready, "Send, ready in the run");
    await space(send, "Send");
    await ask({ step: "run-ends" });
    await wait(`document.querySelector(".team").dataset.state === "ended" && ${ready}`, "the run ended under the press, and the room read again");
    check(await run(`${leaderButton}.textContent.includes("Docs and reviews")`), "The leader changed with the run");
    await key("keyUp", "Space");
    await sleep(700);
    check((await posts("/reply")).length === replied, "A press on Send that began in a run sent the message after the run had ended");
    check((await run(`${composer}.value`)) === "Continue the current plan.", "The composer lost what was typed when a run ended under a press on Send");
    // A whole press on what is shown now sends it, as leader of the project outside a run.
    if ((await run(`${composer}.value`)) !== "") {
      await space(send, "Send, after the run");
      await key("keyUp", "Space");
    }
    await wait(`${mine("Continue the current plan.")}?.dataset.state === "started"`, "the message, sent by a whole press after the run");
    check((await posts("/reply")).length === replied + 1 && (await body()).leading?.run === null, `After the run the message didn't go out once, outside a run: ${JSON.stringify(await body())}`);

    // The other way: the press begins with no run open, and one begins under it.
    replied = (await posts("/reply")).length;
    await type(composer, "And then the tablet layout.", "the composer");
    await wait(ready, "Send, ready outside a run");
    await space(send, "Send");
    await ask({ step: "run-begins" });
    await wait(`document.querySelector(".team").dataset.state !== "ended" && ${ready}`, "a run that began under the press, and the room read again");
    await key("keyUp", "Space");
    await sleep(700);
    check((await posts("/reply")).length === replied, "A press on Send that began outside a run sent the message into the run that began under it");
    if ((await run(`${composer}.value`)) !== "") {
      await space(send, "Send, in the run");
      await key("keyUp", "Space");
    }
    await wait(`${mine("And then the tablet layout.")}?.dataset.state === "started"`, "the message, sent by a whole press in the run");
    check(
      (await posts("/reply")).length === replied + 1 && typeof (await body()).leading?.run === "string",
      `In the run the message didn't go out once, as leader of that run: ${JSON.stringify(await body())}`,
    );

    // A message that may have arrived asks before it is sent again. The question is open when the run ends: it
    // closes and says so, and nothing is sent again.
    await run(`window.r2.lose = true; void 0`);
    await type(composer, "Tell me when it is merged.", "the composer");
    await enter();
    await wait(`${mine("Tell me when it is merged.")}?.dataset.state === "unknown"`, "a message whose answer was lost, in the run");
    await run(`window.r2.lose = false; void 0`);
    replied = (await posts("/reply")).length;
    const asked = mine("Tell me when it is merged.");
    const asks = (text) => `[...(${asked}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim()${text === "Send again to" ? `.startsWith("Send again to")` : ` === ${JSON.stringify(text)}`})`;
    await toEnd();
    await space(asks("Send again to"), "Send again, in the run");
    await key("keyUp", "Space");
    await wait(asks("Send it again"), "the question before a second copy is sent");
    await ask({ step: "run-ends" });
    await wait(`document.querySelector(".team").dataset.state === "ended" && !${says("Reading the team again…", ".team-compose")}`, "the run ended under the open question");
    await sleep(700);
    check(!(await run(`Boolean(${asks("Send it again")})`)), "The question about sending a message again stayed open when its run ended, to be confirmed outside it");
    // The message was written in that run. With the run over it isn't offered again at all, and says why: the owner
    // takes its words back and picks who they are for.
    check(await run(`${asked}.textContent.includes("The run changed since you wrote this")`), "A question that closed because the run ended doesn't say so");
    check(!(await run(`Boolean(${asks("Send again to")})`)), "A message written in a run is offered again after that run ended");
    check((await posts("/reply")).length === replied, "A message was sent again while its question closed");
    await toEnd();
    await both("real-send-again-run-ended");
    if (await run(`Boolean(${asks("Cancel")})`)) await click(asks("Cancel"), "Cancel");
    await click(asks("It arrived: remove this"), "It arrived: remove this");
    await wait(`!${asked}`, "the message taken out of the feed");

    // B3. Another window of this browser has a message that the engine refused: the browser's record is every
    // window's. This window shows it, and what this window records afterwards leaves it where it is. The other
    // window is a frame of the same origin, whose write the browser tells this window of as it does a window's.
    const project = await run(`(() => { const frame = document.createElement("iframe"); frame.hidden = true; document.body.append(frame);
      const kept = frame.contentWindow.localStorage; const all = JSON.parse(kept.getItem("agent-connector.team-sent")); const project = Object.keys(all).find((p) => all[p].length);
      all[project] = [...all[project], { id: "local:other:1", session: all[project].at(-1).session, text: "Written in another window.", at: Date.now(), state: "failed", reason: "The session is closed." }];
      kept.setItem("agent-connector.team-sent", JSON.stringify(all)); frame.remove(); return project; })()`);
    await sleep(700);
    await toEnd();
    check(await run(`${mine("Written in another window.")}?.dataset.state === "failed"`), "A message that another window couldn't send isn't shown in this window");
    await type(composer, "Written in this window.", "the composer");
    await enter();
    await wait(`${mine("Written in this window.")}?.dataset.state === "started"`, "this window's message, delivered");
    const record = await run(`JSON.parse(localStorage.getItem("agent-connector.team-sent"))[${JSON.stringify(project)}].map((m) => m.text + ": " + m.state)`);
    check(
      record.includes("Written in another window.: failed") && record.includes("Written in this window.: started"),
      `This window's delivery update erased the message that another window couldn't send. The browser has: ${record.slice(-3).join("; ")}`,
    );
    await toEnd();
    await shot("real-other-window-message-light-1440x900");
    // Taken out here ("Edit it" puts its words into the composer): gone from the browser's record, and nothing else is.
    if (await run(`Boolean(${mine("Written in another window.")})`)) {
      await click(`[...${mine("Written in another window.")}.querySelectorAll("button")].find((b) => b.textContent.trim() === "Edit it")`, "Edit it");
      await wait(`!${mine("Written in another window.")}`, "the other window's message, taken back");
      const after = await run(`JSON.parse(localStorage.getItem("agent-connector.team-sent"))[${JSON.stringify(project)}].map((m) => m.text)`);
      check(!after.includes("Written in another window.") && after.includes("Written in this window."), `Taking one message back changed more than that message: ${after.slice(-3).join("; ")}`);
      await type(composer, "", "the composer, cleared");
    }

    // B2. Agent messaging is off. In "Start a run" the owner enters a goal, a limit and a leader, and presses "Open
    // Messaging settings". The dialog closes first: Settings is open on Messaging and takes the keyboard. Back in the
    // room, the form has what was entered.
    await ask({ step: "messaging-off" });
    const startButton = `[...document.querySelectorAll(".team-side button")].find((b) => /^Start (a|another) run…$/.test(b.textContent.trim()))`;
    const settings = `document.querySelector(".modal.settings")`;
    const inDialog = (text) => `[...document.querySelectorAll("dialog[open] button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`;
    await click(startButton, "Start another run…");
    await wait(inDialog("Open Messaging settings"), "the Start a run dialog, saying that messaging is off");
    const [goalField, limitField, leaderField] = [field("Goal", "dialog[open]"), field("Turn limit", "dialog[open]"), field("Leader", "dialog[open]")];
    await type(goalField, "Move the help pages to the new site.", "the goal");
    await type(limitField, "7", "the turn limit");
    const leaders = await run(`[...${leaderField}.options].map((o) => o.value)`);
    await type(leaderField, leaders.at(-1), "the leader");
    await both("real-start-run-messaging-off");
    await space(inDialog("Open Messaging settings"), "Open Messaging settings");
    await key("keyUp", "Space");
    await wait(settings, "Settings");
    await sleep(400);
    check(!(await run(`Boolean(document.querySelector("dialog[open]"))`)), "Open Messaging settings left the Start a run dialog open, over Settings");
    // Settings' sections are a navigation since Architecture C: the one that is open is the current page.
    check(await run(`document.querySelector("#settings-tab-messaging")?.getAttribute("aria-current") === "page"`), "Settings didn't open on Messaging");
    check(await run(`Boolean(document.activeElement?.closest(".settings"))`), "Settings opened from Start a run didn't take the keyboard");
    check(
      await run(`(() => { const tab = document.querySelector("#settings-tab-messaging"); document.body.focus(); tab?.focus(); return document.activeElement === tab; })()`),
      "The Messaging tab of Settings can't take the focus: something modal is still over it",
    );
    await shot("real-start-run-to-settings-light-1440x900");
    // Escape closes Settings, and nothing else is left to close.
    for (let i = 0; i < 3 && (await run(`Boolean(${settings})`)); i++) {
      await key("keyDown", "Escape");
      await key("keyUp", "Escape");
      await sleep(300);
    }
    check(!(await run(`Boolean(${settings})`)), "Settings didn't close");
    check(!(await run(`Boolean(document.querySelector("dialog[open]"))`)), "After Settings closed, a dialog is still open");
    await click(startButton, "Start another run…, again");
    await wait(goalField, "the form, opened again");
    const entered = await run(`[${goalField}.value, ${limitField}.value, ${leaderField}.value]`);
    check(
      entered[0] === "Move the help pages to the new site." && entered[1] === "7" && entered[2] === leaders.at(-1),
      `Start a run lost what was entered when its dialog closed for Settings: ${JSON.stringify(entered)}`,
    );
    await both("real-start-run-draft-kept");
    await click(labelled("Close", "dialog[open]"), "Close");
    await wait(`!document.querySelector("dialog[open]")`, "the dialog closed");
    await ask({ step: "messaging-on" });
    w.webContents.debugger.detach();

    done();
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
