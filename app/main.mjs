// The Agent Connector app: the workbench in its own window, with a tray icon,
// around the same engine and page as `npm start`. One app at a time; opening
// it again brings the window forward. Closing the window hides it to the tray;
// Quit is in the tray's menu. The engine is used if it's running, or started
// and stopped with the app (app/engine.mjs).
//
// The page is the engine's own (http://127.0.0.1:<port>), shown with no Node
// and no preload: sandboxed, context isolation on, and it can't navigate
// away. Links open in the browser; permission requests (camera, notifications)
// are refused.
//
//   npm run app           (builds the page first)
//   start.cmd             (installs what's missing, builds, opens the app)
import { app, BrowserWindow, dialog, Menu, nativeImage, session, shell, Tray } from "electron";
import { join, resolve } from "node:path";
import { dataDirOf, findNode, runningEngine, startEngine, stopEngine } from "./engine.mjs";

const projectDir = resolve(import.meta.dirname, "..");
const dataDir = dataDirOf();
const NAME = "Agent Connector";

// Its own name, so its own folder (%APPDATA%\Agent Connector) and not the "Electron" one every unnamed app shares.
app.setName(NAME);
if (!app.requestSingleInstanceLock()) app.quit();
else main();

function main() {
  app.setAppUserModelId(NAME);
  // Say when one of Electron's own processes ends badly: the page then shows nothing.
  app.on("child-process-gone", (_event, d) => console.error(`[app] ${d.type} process gone: ${d.reason} (exit code ${d.exitCode})`));
  app.on("render-process-gone", (_event, _wc, d) => console.error(`[app] page process gone: ${d.reason} (exit code ${d.exitCode})`));
  /** The engine this app started (stopped on Quit), or null when it uses one that was running. */
  let owned = null;
  let origin = "";
  let win = null;
  let tray = null;
  let quitting = false;

  const show = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  app.on("second-instance", show);

  const isWeb = (url) => /^https?:\/\//i.test(url);
  const sameOrigin = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };

  function createWindow() {
    win = new BrowserWindow({
      title: NAME,
      width: 1400,
      height: 900,
      minWidth: 720,
      minHeight: 480,
      show: false,
      autoHideMenuBar: true,
      icon: join(import.meta.dirname, "tray@2x.png"),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true },
    });
    win.setMenuBarVisibility(false);
    const web = win.webContents;
    // Stay on the engine's page: anything else opens in the browser.
    web.on("will-navigate", (event, url) => {
      if (sameOrigin(url)) return;
      event.preventDefault();
      if (isWeb(url)) shell.openExternal(url);
    });
    web.setWindowOpenHandler(({ url }) => {
      if (isWeb(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    win.once("ready-to-show", show);
    web.on("did-fail-load", (_event, code, description, url) => console.error(`[app] couldn't load ${url}: ${description} (${code})`));
    // Closing hides to the tray: the app keeps watching for what's waiting.
    win.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      win.hide();
    });
    win.loadURL(`${origin}/`);
  }

  function updateTray() {
    if (!tray) return;
    const stopped = owned && owned.child.exitCode !== null;
    tray.setToolTip(stopped ? `${NAME}: the engine stopped` : NAME);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Open ${NAME}`, click: show },
        ...(stopped ? [{ label: "Restart engine", click: () => restartEngine() }] : []),
        { type: "separator" },
        { label: "Quit", click: () => app.quit() },
      ]),
    );
  }

  function watch(started) {
    started.exit.then((code) => {
      if (quitting || owned !== started) return;
      console.error(`[app] the engine stopped (exit code ${code})`);
      updateTray();
    });
  }

  /** Uses the running engine, or starts one; shows why if neither works. */
  async function connect() {
    const running = await runningEngine(dataDir);
    if (running) {
      console.log(`[app] using the engine that's running (pid ${running.pid}, port ${running.port})`);
      return running;
    }
    const node = findNode();
    owned = await startEngine({ projectDir, node: node.file });
    watch(owned);
    console.log(`[app] started the engine (pid ${owned.info.pid}, port ${owned.info.port}, ${node.version})`);
    return owned.info;
  }

  async function restartEngine() {
    try {
      const info = await connect();
      origin = `http://127.0.0.1:${info.port}`;
      updateTray();
      win?.loadURL(`${origin}/`);
      show();
    } catch (error) {
      dialog.showErrorBox(NAME, error.message);
    }
  }

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // The page asks for nothing; refuse anything that asks.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    let info;
    try {
      info = await connect();
    } catch (error) {
      dialog.showErrorBox(`${NAME} couldn't start`, error.message);
      app.exit(1);
      return;
    }
    origin = `http://127.0.0.1:${info.port}`;
    tray = new Tray(nativeImage.createFromPath(join(import.meta.dirname, "tray.png")));
    tray.on("click", show);
    updateTray();
    createWindow();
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
