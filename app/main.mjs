// The Agent Connector app: the workbench in its own window, with a tray icon,
// around the same engine and page as `npm start`. One app at a time; opening
// it again brings the window forward. Closing the window hides it to the tray;
// Quit is in the tray's menu. The engine is used if it's running, or started
// and stopped with the app (app/engine.mjs).
//
// The page is the engine's own (http://127.0.0.1:<port>), shown with no Node:
// sandboxed, context isolation on, and it can't navigate away. Each window has
// one small preload, a bridge of plain values (workbench-preload.cjs,
// strip-preload.cjs). Links open in the browser; permission requests (camera,
// notifications) are refused, except writing to the clipboard from the page's
// own origin.
//
// The app signs its own windows in: its main process reads the workbench key
// (docs/stage-7-design.md §7.11) and adds it to their requests to the engine's
// origin, so the pages never see it. The tray's "Open in browser" opens a
// one-time sign-in link.
//
//   npm run app           (builds the page first)
//   start.cmd             (installs what's missing, builds, opens the app)
import { randomUUID as setupId } from "node:crypto";
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, Tray } from "electron";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { alive, appBearer, dataDirOf, findNode, pairingLink, readWorkbenchKey, runningEngine, startEngine, stopEngine } from "./engine.mjs";
import { Shortcut } from "./shortcut.mjs";
import { setupWindow } from "./api-setup.mjs";
import { savedTheme, themeName, titleBarOptions } from "./titlebar.mjs";

const projectDir = resolve(import.meta.dirname, "..");
const dataDir = dataDirOf();
const NAME = "Agent Connector";

// Its own name, and its browser data (cache, storage) in the data folder beside the engine's, not in the
// "Electron" folder every unnamed app shares. One app per data folder, like one engine per data folder.
app.setName(NAME);
app.setPath("userData", join(dataDir, "app"));
// The web cache: the engine marks the page's files "don't store", so this is only a ceiling (Chromium's own is 320 MB).
app.commandLine.appendSwitch("disk-cache-size", String(8 * 1024 * 1024));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  clearOldWebCache();
  main();
}

/**
 * Once: empties the web cache that earlier builds filled with copies of the page
 * (each build's files have new names). Only the Cache folder: the settings beside
 * it (Local Storage, shortcut.json) stay. Runs as the only app, before Chromium
 * opens the folder; a marker keeps it to once. If it can't, it's tried next start.
 */
function clearOldWebCache() {
  const marker = join(app.getPath("userData"), "web-cache-cleared");
  if (existsSync(marker)) return;
  try {
    rmSync(join(app.getPath("userData"), "Cache"), { recursive: true, force: true });
    writeFileSync(marker, `${new Date().toISOString()}\n`);
    console.log("[app] cleared the old web cache (once)");
  } catch (error) {
    console.error(`[app] couldn't clear the old web cache: ${error?.message ?? error}`);
  }
}

function main() {
  app.setAppUserModelId(NAME);
  // Say when one of Electron's own processes ends badly: the page then shows nothing.
  app.on("child-process-gone", (_event, d) => console.error(`[app] ${d.type} process gone: ${d.reason} (exit code ${d.exitCode})`));
  app.on("render-process-gone", (_event, _wc, d) => console.error(`[app] page process gone: ${d.reason} (exit code ${d.exitCode})`));
  /** The engine this app started (stopped on Quit), or null when it uses one that was running. */
  let owned = null;
  let origin = "";
  /** The engine in use (server.json's port and pid), and the bearer for that engine run: main process only, never a page. */
  let engineInfo = null;
  let workbenchKey = null;
  let bearer = null;
  let win = null;
  let tray = null;
  let quitting = false;
  /** The screen-edge strip's window. */
  let strip = null;

  const show = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  app.on("second-instance", () => {
    show();
    refreshStrip();
  });

  /**
   * Opening the app again (start.cmd rebuilds the page first) reaches this
   * one, which may still show a strip built before. The strip only reads, so
   * it's reloaded when the build it shows isn't the one the engine serves now.
   * The workbench isn't: its unsent drafts live in the page.
   */
  async function refreshStrip() {
    if (!strip || strip.isDestroyed() || !origin) return;
    try {
      // Its scripts and stylesheets, by their hashed file names: a change to either is a new build.
      const loaded = await strip.webContents.executeJavaScript(
        `[...document.querySelectorAll("script[src], link[href]")].map((e) => e.getAttribute("src") ?? e.getAttribute("href")).sort().join(" ")`,
      );
      const html = await (await fetch(`${origin}/strip.html`)).text();
      const served = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)]
        .map((m) => m[1])
        .sort()
        .join(" ");
      if (served && served !== loaded) {
        console.log(`[app] strip reloaded: its build changed (${loaded || "none"} → ${served})`);
        strip.reload();
      }
    } catch (error) {
      console.error(`[app] couldn't check the strip's build: ${error.message}`);
    }
  }

  const isWeb = (url) => /^https?:\/\//i.test(url);
  const sameOrigin = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };

  /** Keeps a window on the engine's page: other http(s) links open in the browser, anything else goes nowhere. */
  function lockDown(web) {
    web.on("will-navigate", (event, url) => {
      if (sameOrigin(url)) return;
      event.preventDefault();
      if (isWeb(url)) shell.openExternal(url);
    });
    web.setWindowOpenHandler(({ url }) => {
      if (isWeb(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    web.on("did-fail-load", (_event, code, description, url) => console.error(`[app] couldn't load ${url}: ${description} (${code})`));
  }

  /** The theme the window last showed (app/titlebar.mjs), kept so it opens in it. */
  const themeFile = () => join(app.getPath("userData"), "window-theme.json");
  let windowTheme = null;

  function createWindow() {
    let saved = "";
    try {
      saved = readFileSync(themeFile(), "utf8");
    } catch {} // first start: follow Windows until the page says
    windowTheme = savedTheme(saved, nativeTheme.shouldUseDarkColors ? "dark" : "light");
    win = new BrowserWindow({
      title: NAME,
      width: 1400,
      height: 900,
      minWidth: 720,
      minHeight: 480,
      show: false,
      // The top bar is the title bar: Windows draws its own controls over it (app/titlebar.mjs).
      ...titleBarOptions(windowTheme),
      // The menu's shortcuts (reload, developer tools, zoom) stay; its bar never shows, not even on Alt.
      autoHideMenuBar: false,
      icon: join(import.meta.dirname, "tray@2x.png"),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: true,
        preload: join(import.meta.dirname, "workbench-preload.cjs"),
      },
    });
    win.setMenuBarVisibility(false);
    lockDown(win.webContents);
    win.once("ready-to-show", show);
    // The strip steps aside while the workbench is in front, and comes back when it isn't.
    for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"]) win.on(event, updateStrip);
    // Closing hides to the tray: the app keeps watching for what's waiting.
    win.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      win.hide();
    });
    win.loadURL(`${origin}/`);
  }

  // ---- The screen-edge strip: what's waiting, while you work in other apps ----
  // The strip's page decides what to draw and says how big it is and how it
  // should be shown and placed (its preferences live with the page, in
  // stripPrefs.ts); this side checks those values, sizes and places the
  // window, and shows or hides it. The window never takes focus.

  const STRIP_MARGIN = 12;
  /** The most of the screen's height the strip may use. */
  const STRIP_ROOM = 0.4;
  const POSITIONS = new Set(["top-right", "top-left", "bottom-right", "bottom-left"]);
  /** What the strip's page last reported (see strip:layout). */
  let stripLayout = { width: 340, height: 0, count: 0, working: 0, finished: 0, enabled: true, showWhen: "background", position: "top-right" };

  function createStrip() {
    strip = new BrowserWindow({
      width: stripLayout.width,
      height: 48,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Never takes focus: appearing, changing or being clicked leaves you where you were.
      focusable: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#202020" : "#fafafa",
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(import.meta.dirname, "strip-preload.cjs") },
    });
    strip.setAlwaysOnTop(true, "floating");
    lockDown(strip.webContents);
    strip.webContents.on("did-finish-load", sendRoom);
    strip.on("close", (event) => {
      if (!quitting) event.preventDefault();
    });
    strip.loadURL(`${origin}/strip.html`);
  }

  const stripArea = () => screen.getPrimaryDisplay().workArea;

  /** Tells the page how much height it may use: about 40% of the work area, so it shows fewer rows on a short screen. */
  function sendRoom() {
    if (!strip || strip.isDestroyed()) return;
    strip.webContents.send("strip:room", Math.floor(stripArea().height * STRIP_ROOM));
  }

  /**
   * The chosen corner of the main screen's work area (inside the taskbar),
   * anchored there whatever the size, never past the screen's edges. Only
   * moved or resized when that changes something.
   */
  function placeStrip() {
    if (!strip || strip.isDestroyed()) return;
    const area = stripArea();
    const width = Math.min(stripLayout.width, area.width - 2 * STRIP_MARGIN);
    const height = Math.max(1, Math.min(Math.round(stripLayout.height), area.height - 2 * STRIP_MARGIN));
    const [vertical, horizontal] = stripLayout.position.split("-");
    const x = horizontal === "left" ? area.x + STRIP_MARGIN : area.x + area.width - width - STRIP_MARGIN;
    const y = vertical === "bottom" ? area.y + area.height - height - STRIP_MARGIN : area.y + STRIP_MARGIN;
    const now = strip.getBounds();
    if (now.x === x && now.y === y && now.width === width && now.height === height) return;
    strip.setBounds({ x, y, width, height });
    if (process.env.AGENT_CONNECTOR_DEBUG_STRIP) console.log(`[app] strip placed: ${width}x${height} at ${x},${y}`);
  }

  /** Shown while it's on, something waits, works or finished, and (unless set to "always") the workbench isn't the window in front. */
  function updateStrip() {
    if (!strip || strip.isDestroyed()) return;
    const workbenchInFront = !!win && win.isVisible() && !win.isMinimized() && win.isFocused();
    const shown = stripLayout.count + stripLayout.working + stripLayout.finished;
    const wanted = stripLayout.enabled && shown > 0 && stripLayout.height > 0 && (stripLayout.showWhen === "always" || !workbenchInFront);
    if (wanted) {
      placeStrip();
      if (!strip.isVisible()) {
        strip.showInactive();
        console.log(`[app] strip shown: ${stripLayout.count} waiting, ${stripLayout.working} working, ${stripLayout.finished} finished`);
      }
    } else if (strip.isVisible()) {
      strip.hide();
      const why = !stripLayout.enabled ? "turned off" : !shown ? "nothing waiting, working or finished" : "the workbench is in front";
      console.log(`[app] strip hidden: ${why}`);
    }
  }

  // ---- The global shortcut (app/shortcut.mjs), chosen in Settings → Notifications ----

  /** Saved beside the app's browser data: { accelerator } (a string, or null for none). */
  const shortcutFile = () => join(app.getPath("userData"), "shortcut.json");
  let shortcut = null;

  /**
   * The shortcut's press: the first session in the strip's order (approvals
   * first, oldest first), as the strip itself would open it; with nothing
   * waiting, the workbench as it was, its conversation and draft untouched.
   */
  async function pressShortcut() {
    let key = null;
    try {
      if (strip && !strip.isDestroyed()) key = await strip.webContents.executeJavaScript("window.stripFirst ?? null");
    } catch {} // the strip's page isn't loaded: nothing to open but the workbench
    if (typeof key === "string" && SESSION_KEY.test(key)) openSession(key);
    else show();
  }

  function startShortcut() {
    shortcut = new Shortcut({
      registrar: globalShortcut,
      onPress: () => {
        pressShortcut();
      },
      load: () => {
        let saved;
        try {
          saved = JSON.parse(readFileSync(shortcutFile(), "utf8"));
        } catch {
          return undefined; // never chosen, or unreadable: the default
        }
        return saved?.accelerator === null ? null : typeof saved?.accelerator === "string" ? saved.accelerator : undefined;
      },
      save: (accelerator) => writeFileSync(shortcutFile(), JSON.stringify({ accelerator })),
    });
    const status = shortcut.start();
    console.log(status.accelerator ? `[app] shortcut: ${status.accelerator}` : `[app] no shortcut${status.error ? ` (${status.tried}: ${status.error})` : ""}`);
  }

  const fromWorkbench = (event) => !!win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  let setupOpen = false;
  ipcMain.handle("api-setup:open", async (event, provider, workspace = false) => {
    if (
      typeof workspace !== "boolean" ||
      (workspace && !["openai-api", "claude-agent"].includes(provider)) ||
      setupOpen ||
      !fromWorkbench(event) ||
      !win.isFocused() ||
      !sameOrigin(event.senderFrame.url) ||
      process.platform !== "win32"
    )
      return false;
    setupOpen = true;
    try {
      const editor = await setupWindow({ parent: win, provider, workspace, node: findNode().file, theme: windowTheme, root: process.env.LOCALAPPDATA });
      if (!editor.isDestroyed()) await new Promise((done) => editor.once("closed", done));
      return true;
    } catch {
      return false;
    } finally {
      setupOpen = false;
    }
  });
  // The page's theme (light or dark, System already resolved): the title bar's controls follow it at once.
  ipcMain.on("theme:set", (event, value) => {
    const theme = themeName(value);
    if (!fromWorkbench(event) || !theme || !win || win.isDestroyed() || theme === windowTheme) return;
    windowTheme = theme;
    const options = titleBarOptions(theme);
    win.setTitleBarOverlay(options.titleBarOverlay);
    win.setBackgroundColor(options.backgroundColor);
    try {
      writeFileSync(themeFile(), JSON.stringify({ theme }));
    } catch (error) {
      console.error(`[app] couldn't save the window's theme: ${error.message}`);
    }
  });
  let settingUp = false;
  ipcMain.handle("agents:setup", async (event, payload) => {
    const child = owned?.child;
    if (settingUp || !fromWorkbench(event) || !child?.connected || !win)
      return { error: "Setup requires the desktop that started the engine. Wait for other checks to finish." };
    const id = setupId();
    settingUp = true;
    return new Promise((resolve) => {
      let closed = false;
      function end(value) {
        if (closed) return;
        closed = true;
        settingUp = false;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", lost);
        resolve(value);
      }
      function lost() {
        end({ error: "Setup interrupted. Check the current status before trying again." });
      }
      const timer = setTimeout(lost, 320000);
      async function onMessage(m) {
        if (closed || m?.id !== id) return;
        if (m.type === "setup-result") return end({ error: m.error, value: m.value });
        if (m.type !== "setup-confirm" || !win || owned?.child !== child || !fromWorkbench(event)) return;
        try {
          const choice = await dialog.showMessageBox(win, {
            type: "warning",
            message: m.title,
            detail: m.detail,
            buttons: ["Cancel", "Continue"],
            cancelId: 0,
            defaultId: 0,
          });
          if (!closed && child.connected)
            child.send({ type: "setup-confirmed", id, ok: choice.response === 1 && fromWorkbench(event) && owned?.child === child }, (err) => {
              if (err) lost();
            });
        } catch {
          lost();
        }
      }
      child.on("message", onMessage);
      child.once("exit", lost);
      child.send({ type: "settings-setup", id, payload }, (err) => {
        if (err) lost();
      });
    });
  });
  ipcMain.handle("shortcut:get", (event) => (fromWorkbench(event) && shortcut ? shortcut.status() : null));
  ipcMain.handle("shortcut:set", (event, accelerator) => {
    if (!fromWorkbench(event) || !shortcut) return null;
    if (accelerator !== null && typeof accelerator !== "string") return shortcut.status();
    const status = shortcut.set(accelerator);
    console.log(`[app] shortcut ${status.error ? `not changed (${status.tried}: ${status.error})` : `now ${status.accelerator ?? "none"}`}`);
    return status;
  });
  app.on("will-quit", () => shortcut?.stop());

  const fromStrip = (event) => !!strip && event.sender === strip.webContents && event.senderFrame === strip.webContents.mainFrame;
  /** A session key as the engine makes them: agent:id. */
  const SESSION_KEY = /^[a-z][a-z-]{0,30}:[^\s"'\\<>]{1,300}$/;

  ipcMain.on("strip:layout", (event, value) => {
    if (!fromStrip(event)) return;
    const width = Number(value?.width);
    const height = Number(value?.height);
    const count = Number(value?.count);
    const working = Number(value?.working ?? 0);
    const finished = Number(value?.finished ?? 0);
    if (![width, height, count, working, finished].every(Number.isFinite)) return;
    stripLayout = {
      width: Math.round(Math.min(400, Math.max(200, width))),
      height: Math.max(0, height),
      count: Math.max(0, Math.floor(count)),
      working: Math.max(0, Math.floor(working)),
      finished: Math.max(0, Math.floor(finished)),
      enabled: value?.enabled !== false,
      showWhen: value?.showWhen === "always" ? "always" : "background",
      position: POSITIONS.has(value?.position) ? value.position : "top-right",
    };
    updateStrip();
  });

  ipcMain.on("strip:open", (event, key) => {
    if (!fromStrip(event) || typeof key !== "string" || !SESSION_KEY.test(key)) return;
    openSession(key);
  });

  /** Brings the workbench forward on this conversation, the way Back and Forward move it: no reload, drafts kept. */
  function openSession(key) {
    if (!win) return;
    show();
    const script = `(() => { const u = new URL(location.href); u.searchParams.set("session", ${JSON.stringify(key)}); history.pushState(null, "", u); dispatchEvent(new PopStateEvent("popstate")); })()`;
    win.webContents.executeJavaScript(script).catch(() => win.loadURL(`${origin}/?session=${encodeURIComponent(key)}`));
  }

  function updateTray() {
    if (!tray) return;
    const stopped = owned && owned.child.exitCode !== null;
    tray.setToolTip(stopped ? `${NAME}: the engine stopped` : NAME);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Open ${NAME}`, click: show },
        ...(stopped ? [{ label: "Restart engine", click: () => restartEngine() }] : [{ label: "Open in browser", click: () => openInBrowser() }]),
        { type: "separator" },
        { label: "Quit", click: () => app.quit() },
      ]),
    );
  }

  function watch(started) {
    started.exit.then((code) => {
      if (quitting || owned !== started) return;
      console.error(`[app] the engine stopped (exit code ${code})`);
      bearer = null;
      updateTray();
    });
  }

  /** Uses the running engine, or starts one; shows why if neither works. Reads the workbench key it made. */
  async function connect() {
    const info = await findOrStart();
    workbenchKey = readWorkbenchKey(dataDir);
    if (!workbenchKey) throw new Error(`The engine (pid ${info.pid}) has no workbench key in ${dataDir}. Restart it with this version of ${NAME}.`);
    if (!info.instance)
      throw new Error(`The engine (pid ${info.pid}) is from an older version of ${NAME}. Stop it once (end its node process), then open ${NAME} again.`);
    engineInfo = info;
    bearer = appBearer(workbenchKey, info);
    return info;
  }

  let upgradeDeferred = false;
  function confirmBillingUpgrade() {
    upgradeDeferred =
      dialog.showMessageBoxSync({
        type: "warning",
        title: NAME,
        message: "Upgrading will pause native messages, replies and queued answers.",
        detail:
          "Subscription Only blocks unverified turns. After upgrading, only Codex and Claude Code queues can be restored in Settings → Usage & Billing, each with separate Provider Managed consent and no Connector spending limit. DeepSeek and Antigravity sends, Claude memory tasks and hosted Grok remain unavailable.\n\nBack up your data first. Older versions cannot open the upgraded ledger. Choose Defer to leave the ledger unchanged and continue with your previous version.",
        buttons: ["Defer", "Upgrade with Subscription Only"],
        defaultId: 0,
        cancelId: 0,
      }) !== 1;
    return !upgradeDeferred;
  }

  async function findOrStart() {
    const running = await runningEngine(dataDir);
    if (running) {
      console.log(`[app] using the engine that's running (pid ${running.pid}, port ${running.port})`);
      return running;
    }
    const node = findNode();
    owned = await startEngine({ projectDir, node: node.file, confirmBillingUpgrade });
    watch(owned);
    // Only the desktop that actually started this engine may request the owner's saved starts.
    if (!quitting && owned.child.connected)
      owned.child.send({ type: "desktop-ready" }, (error) => {
        if (error) console.error("[app] could not signal desktop startup");
      });
    console.log(`[app] started the engine (pid ${owned.info.pid}, port ${owned.info.port}, ${node.version})`);
    return owned.info;
  }

  /** Opens the workbench in the default browser, signed in by a one-time link. */
  async function openInBrowser() {
    try {
      if (!engineInfo || !alive(engineInfo.pid)) throw new Error("The engine isn't running.");
      await shell.openExternal(await pairingLink(engineInfo, workbenchKey));
    } catch (error) {
      dialog.showErrorBox(NAME, error.message);
    }
  }

  async function restartEngine() {
    try {
      const info = await connect();
      origin = `http://127.0.0.1:${info.port}`;
      updateTray();
      win?.loadURL(`${origin}/`);
      strip?.loadURL(`${origin}/strip.html`);
      show();
    } catch (error) {
      dialog.showErrorBox(NAME, error.message);
    }
  }

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // The page asks for one thing: to write to the clipboard (its Copy buttons), from its own origin only.
    // Reading the clipboard, and everything else (camera, notifications, …), is refused.
    const allowed = (permission, url) => permission === "clipboard-sanitized-write" && sameOrigin(url);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => callback(allowed(permission, details?.requestingUrl ?? "")));
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => allowed(permission, requestingOrigin));
    // The app's windows are the workbench: their requests to the engine (and only those) carry the workbench key.
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      // Only while that engine runs: what's sent is good for its run only, and nothing goes to whatever takes the port next.
      if (bearer && engineInfo && sameOrigin(details.url) && alive(engineInfo.pid)) details.requestHeaders.Authorization = `Bearer ${bearer}`;
      callback({ requestHeaders: details.requestHeaders });
    });
    let info;
    try {
      info = await connect();
    } catch (error) {
      if (upgradeDeferred) return app.exit(0);
      dialog.showErrorBox(`${NAME} couldn't start`, error.message);
      app.exit(1);
      return;
    }
    origin = `http://127.0.0.1:${info.port}`;
    tray = new Tray(nativeImage.createFromPath(join(import.meta.dirname, "tray.png")));
    tray.on("click", show);
    updateTray();
    createWindow();
    createStrip();
    startShortcut();
    for (const event of ["display-added", "display-removed", "display-metrics-changed"])
      screen.on(event, () => {
        sendRoom();
        placeStrip();
      });
  });

  // Quit: stop the engine only if this app started it, then leave.
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    if (!owned || owned.child.exitCode !== null) return;
    event.preventDefault();
    stopEngine({ child: owned.child, dataDir, exit: owned.exit }).then((how) => {
      console.log(`[app] engine stopped: ${how}`);
      app.exit(0);
    });
  });
  // Hidden windows don't end the app; only Quit does.
  app.on("window-all-closed", () => {});
}
